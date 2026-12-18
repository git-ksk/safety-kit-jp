import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  err,
  GENERAL_DISCLAIMER,
  getQuakes,
  getTsunami,
  getTyphoons,
  getWarnings,
  isWarningLocale,
  localizeWarning,
  ok,
  resolveForecastAreaQuery,
  resolveMunicipalityQuery,
  warningLevelForKind,
  type Quake,
  type Result,
  type ShortHeavyRainFeedRead,
  type TsunamiData,
  type TsunamiGrade,
  type TsunamiState,
  type SourceInfo,
  type TornadoBulletin,
  type TornadoFeedRead,
  type TyphoonBulletin,
  type TyphoonsData,
  type TyphoonsState,
  type VolcanoObservations,
  type WarningArea,
  type WarningGranularity,
  type WarningItem,
  type WarningLocale,
  type WarningsData,
} from "@safety-kit-jp/core";
import {
  URGENCY_RANK,
  formatEventMessage,
  isNotificationUrgency,
  isValidSinkDestinationId,
  hasDuplicateSinkIdentity,
  isValidAttribution,
  isWarningMunicipalityReason,
  type NotificationSink,
  type NotificationUrgency,
  type WatchEvent,
} from "./sinks.js";
import {
  CONTROL_CHARS,
  DEFAULT_PLACE_RADIUS_KM,
  normalizePlaces,
  placesFingerprint,
  validatePlaces,
  type RegisteredPlace,
} from "./places.js";
export {
  DEFAULT_PLACE_RADIUS_KM,
  MAX_PLACE_RADIUS_KM,
  parseRegisteredPlace,
} from "./places.js";
export type { RegisteredPlace } from "./places.js";

// Explicit public re-exports from ./sinks.js (no `export *`): the sink
// factories, the event formatter custom-sink authors need, and the types
// in their signatures. SHORT_DISCLAIMER / DISCORD_CONTENT_LIMIT are
// internal and stay unexported. Runtime + type surface locked by
// the repo-root test/public-api.test.mjs.
export {
  URGENCY_RANK,
  createDiscordSink,
  createMacOsSink,
  createNtfySink,
  createSlackSink,
  createStdoutSink,
  formatEventMessage,
  isNotificationUrgency,
  sendTestNotification,
  withMinUrgency,
} from "./sinks.js";
export type {
  CommandRunner,
  HttpSinkOptions,
  NotificationSink,
  NotificationUrgency,
  SinkResult,
  TestNotificationResult,
  WatchEvent,
  WatchEventKind,
} from "./sinks.js";

/**
 * Push-relay watcher: poll JMA warnings + P2P quakes, diff against the
 * previous snapshot, and relay new/cleared events to notification
 * sinks. This complements the pull model (CLI/MCP): it exists to make
 * people notice, not to be queried.
 *
 * Fail-closed rules:
 * - Sources are decoupled: if one fetch fails, the other sources are
 * still diffed, notified, and advanced, and pending-notification
 * retries still run; the failed source's previous snapshot is kept
 * untouched (never diffed against missing data, so no fabricated
 * "cleared" events) and the cycle reports status "partial" with the
 * error. Only when every attempted source fails is the whole cycle
 * skipped with the state untouched (a throttled typhoon check, see
 * below, is not an attempted source). A source that has never been baselined (first
 * run or configuration change coinciding with its fetch failure) is
 * marked in state.baselined so its first successful fetch baselines
 * silently instead of flooding "new" events. A malformed Result or
 * a thrown/timed-out fetcher is that source's failure (partial
 * cycle). A configuration error from the warnings/quakes fetchers
 * (invalid-input / unknown-area, e.g. an unknown --area) suppresses
 * only warnings/quakes -- their snapshots are kept so a typo can
 * never silently baseline the healthy one and swallow the
 * misconfigured one -- while the tsunami and typhoon sources still
 * diff, notify, and advance: a typo must not silence those alerts.
 * - A corrupt/unreadable state file aborts instead of being treated as
 * a first run, which would flood sinks with "new" events.
 * - The state is bound to the filter configuration (area/minScale)
 * it was taken under. If the configuration changed since the previous
 * snapshot, the affected source is silently re-baselined (logged,
 * pending retries still run) instead of diffing across configurations,
 * which would fabricate "cleared" events or flood "new" ones. A
 * state file written before this binding existed has unknown
 * configuration, so both sources re-baseline once. notifyInitial is
 * the explicit opt-in to be told what is active under the new
 * configuration instead.
 * - Quakes are fetched with the widest window the P2P API allows in
 * one request (limit 100; the 10 req/min limit is per request). If a
 * full window contains none of the previously seen quakes, unnotified
 * quakes may have been pushed out of the window between cycles
 * (aftershock burst, long downtime): that possible gap is notified
 * as a quake-gap event and logged, never silently assumed complete.
 * - Registered places (PollOptions.places): when configured, only
 * events related to a registered place are notified, tagged with
 * the place name(s) (never coordinates). Warnings match by the
 * place's explicitly supplied forecast area (never reverse-geocoded
 * from coordinates); quakes match by hypocenter distance within the
 * place's radius. Two fail-closed exceptions notify for all places:
 * a quake whose hypocenter is unknown (distance cannot be judged)
 * and a quake with a tsunami Warning / Watch / Checking assessment
 * (the affected coasts are unknown or still being confirmed, so
 * distance alone must not silence it). The minScale filter is AND:
 * it applies before place matching, so these exceptions bypass the
 * radius only, never minScale. The
 * snapshot itself stays nationwide/full-window, so suppressed
 * events still advance state and never re-notify; the places
 * configuration is bound into state as a hash only, over
 * coordinates rounded to 2 decimal places (~1km) so the unsalted
 * hash cannot be brute-forced back to an exact address (exact
 * coordinates are never persisted), and changing it re-baselines
 * both sources like
 * an area/minScale change. A place area that matches no forecast
 * area in the bulletin is a configuration error (typo), never a
 * silent never-notify. A place may instead name a municipality
 * (RegisteredPlace.municipality): it then matches only
 * municipality-level warnings for that municipality (never the
 * coarser forecast-area warning for the same phenomenon, so no
 * double notification). Municipality matching is scoped by the
 * place's forecast area (its prefecture code prefix), so a
 * same-named municipality in another prefecture （府中市 in Tokyo
 * vs Hiroshima) never matches; the single-municipality mode and
 * core instead surface multi-prefecture / over-broad queries as
 * ambiguity errors listing the matched names with codes. An
 * unknown municipality, or a bulletin without a municipality
 * block, is loud and never a silent fallback to forecast-area
 * matching: on the first run (or after a config change) it halts
 * the cycle as a configuration error, but once a baseline exists
 * it degrades to a partial cycle (quake notifications and pending
 * retries continue, the warnings snapshot is kept) so an upstream
 * anomaly cannot halt the watcher indefinitely. The same
 * applies when a municipality place's forecast area carries no
 * usable prefecture code in the bulletin (missing or
 * unrecognizable): the municipality cannot be scoped to that
 * prefecture, so it is never resolved nationwide instead
 * (area-code-missing, mirroring core getWarnings), and a
 * municipality warning whose own code is missing/unrecognizable
 * while its name equals the resolved municipality is likewise
 * unknown, never silently dropped or matched by name alone.
 * Direct diffState use has no bulletin master to scope by, so a
 * municipality place there must carry its proof in codes (a
 * numeric forecast area, or a numeric municipality code); a
 * name-only area + name-only municipality that could match a
 * same-named municipality in another prefecture is rejected
 * loudly instead of matching by name alone.
 * PollOptions.municipality is the single-area form of the same
 * idea (mutually exclusive with area and places).
 * - Tsunami bulletins (JMA VTSE41/VTSE42 via core getTsunami) are a
 *   third decoupled source, nationwide regardless of area /
 *   municipality / places: the weather forecast area a place carries
 *   is not a tsunami forecast area, and VTSE41 names no municipalities
 *   (VTSE42 city lists still do not say whether a registered place is
 *   on the affected coast), so place/area filtering would be a guess
 *   that could silence a life-safety alert. Tsunami events therefore
 *   notify for every registered place (tagged with all place names
 *   plus an explicit "cannot judge the correspondence" note, like the
 *   P2P tsunami-assessment exception) and are never suppressed by --
 *   nor suppress -- the P2P quake tsunami assessment; both paths
 *   coexist and a disagreement is shown as both notifications. A
 *   tsunami fetch failure (including a malformed injected Result)
 *   degrades to a partial cycle: warnings/quakes still notify and
 *   advance, the previous tsunami snapshot is kept untouched, and the
 *   failure is reported in failedSources/errors -- it is never read
 *   as "no tsunami". Likewise a feed with no bulletin
 *   (no-bulletin-in-feed) never notifies and is never worded as an
 *   all-clear. It also leaves the last accepted bulletin intact:
 *   a gap cannot reset the ordering check. Regressive or ambiguous
 *   bulletin changes are treated as tsunami source failures.
 *   State files written before tsunami support have no
 *   tsunami snapshot: their first successful tsunami fetch baselines
 *   silently (notifyInitial opts in), so upgrading the watcher does
 *   not flood, and later changes diff against that baseline.
 * - Typhoon bulletins (JMA VPTW60-65 via core getTyphoons) are a
 *   fourth decoupled source, nationwide like tsunami (places never
 *   filter typhoon events; the centre distance is shown as
 *   preparation material without an approach verdict). The feed
 *   (extra_l.xml) updates hourly and bulletins are issued every
 *   3 hours, so pollOnce fetches typhoons at most once per
 *   TYPHOON_POLL_INTERVAL_SEC (30 minutes), tracked by
 *   state.typhoonsCheckedAt (the last attempt, success or failure,
 *   on a cycle that advanced state; a fetch-failed cycle leaves the
 *   state untouched and the next cycle retries). A throttled cycle
 *   neither fetches nor reports a failure: PollOutcome.typhoonCheck
 *   says "throttled", which is never worded as "no typhoon". A
 *   typhoon fetch failure degrades to a partial cycle exactly like
 *   tsunami: the previous per-cyclone snapshot is kept, the failure
 *   is reported in failedSources/errors, and it is never read as
 *   "no typhoon / no approach". The diff rules are fail-closed:
 *   only a newly confirmed active cyclone, an intensity-class
 *   escalation / first numbering, and an explicit ended （消滅等）
 *   transition produce events; disappearance from the feed and
 *   "no bulletin in feed" never notify. State files written before
 *   typhoon polling have no typhoon snapshot or checked-at time:
 *   their first typhoon fetch baselines silently (notifyInitial
 *   opts in), so upgrading does not flood.
 * - Tornado bulletins (JMA VPHW50/51 via core getTornadoBulletins)
 *   currently have only the diff layer (diffState/snapshotState
 *   `tornado` options); pollOnce/CLI watch do not fetch them yet.
 *   The diff is fail-closed: only a newly confirmed unexpired
 *   bulletin (advisory or sighting, corrections included as their
 *   own bulletin) produces an event. A bulletin first seen already
 *   expired, disappearance from the feed, "no bulletin in feed",
 *   unchecked entries, and a feed whose inspected entries were all
 *   non-operational never notify and are never worded as "no
 *   tornado / safe", and none of them drops a still-unexpired
 *   snapshot entry (entries are pruned only once their validUntil
 *   has passed). Places never filter tornado events: the issuance
 *   subdivision areas do not line up with a place's forecast area,
 *   so filtering would be a guess that could silence a
 *   short-fused alert; every place is tagged instead. State files
 *   written before tornado support have no tornado snapshot: their
 *   first tornado diff baselines silently (notifyInitial opts in,
 *   unexpired bulletins only).
 * - WX-O: record rain (VPBS50/VPOA50) and volcano (VFVO50)
 *   are not fetched by default. Explicitly injected diagnostic
 *   readers may observe bounded nationwide long-feed results.
 *   pollOnce retains the prior snapshot on omission or failure; a count is not
 *   current coverage or an all-clear. Neither fresh nor pending
 *   notifications are sent, even with notifyInitial. The explicit
 *   diffState API still returns per-URL candidate events without
 *   identifying saved places: a URL is neither a confirmed series
 *   identity nor evidence of validity following a correction.
 * - Sink failures are logged and reported, never thrown (a sink that
 * throws is caught and treated as a failure value), and do not block
 * other sinks. The snapshot still advances after a sink failure so a
 * broken destination cannot cause the healthy sinks to be re-notified
 * every cycle; instead the failed (sink, event) pair is kept in the
 * state's pending outbox and retried on later cycles, oldest first,
 * until it is delivered, exhausts MAX_PENDING_ATTEMPTS, or goes stale
 * (MAX_PENDING_AGE_MS). Giving up is always logged, never silent.
 * Warning transitions in the outbox carry an event key and a
 * generation (B2): once a newer transition for the same warning is
 * observed -- or the current bulletin proves the queued assertion
 * stale (a queued 解除 for a warning that is active again, a queued
 * 発表 for one proven cleared) -- the entry is dropped as superseded
 * instead of being delivered late. A queued 解除 whose current
 * state is unknown (warnings fetch failed, coverage unproven) is
 * held without charging an attempt until the state is known or the
 * staleness bound drops it; a false all-clear is the dangerous
 * direction, so it is never sent on unproven current state.
 * Tsunami transitions carry the same identity (B2 slice 4): the
 * single nationwide stream keys every transition "tsunami", so a
 * newer generation -- or a current bulletin that proves the
 * queued assertion stale -- drops the older entry as superseded,
 * and a queued 解除 / forecast downgrade is held while the
 * current tsunami state is unknown. A mixed tsunami transition
 * (B2 slice 8b) additionally queues two structurally generated
 * parts: while the current state is unknown only the issued /
 * continuing areas are retried (marked delayed, current state
 * unconfirmed, no downgrade wording or headline), and the
 * downgrade remainder is delivered only once the same bulletin
 * is proven still in force; a newer generation or a different
 * fresh bulletin supersedes both parts. Invalid split parts in
 * a state file are dropped fail-soft, keeping the whole entry
 * held, never corrupting the rest of the state. A warning-scope
 * re-baseline
 * (area / municipality / places change, including one recorded
 * during a warnings outage) invalidates a queued warning
 * 解除's generation: it is then held like a legacy entry even
 * after a restart or a return to the original scope, so a
 * clearance queued under one scope is never delivered under
 * another scope. Typhoon transitions carry the same identity
 * per cyclone (B2 slice 7): a queued new / escalated notice is dropped once a
 * newer transition for the same cyclone is observed or the
 * current bulletin proves it ended (or, for an escalation, back
 * below the queued intensity class), and a queued 消滅等 notice
 * is held while the current state is unknown (fetch failed or
 * throttled, cyclone absent from the feed, only a stale bulletin)
 * and dropped if the cyclone is active again -- a stale
 * all-clear for one cyclone is never delivered after a
 * re-activation nobody has confirmed. Absence from the feed
 * proves neither direction, exactly as in the diff.
 * Re-reading the same bulletin (same source and report
 * time, no contradiction, coverage of the warning's area proven)
 * retries only the queued 解除 and creates no new cleared
 * event; no coverage, a different source at the same report
 * time, or contradictory content holds it.
 *
 * Why a separate package instead of a core module: core is fetch
 * clients with no side effects; the watcher owns state files, timers,
 * and outbound notification credentials. Keeping it separate mirrors
 * @safety-kit-jp/mcp (an adapter over core) and lets library users
 * take the clients without the relay machinery.
 */

/** Default polling interval: 5 minutes. */
export const DEFAULT_INTERVAL_SEC = 300;
/**
 * Minimum polling interval. P2P地震情報 allows 10 requests/minute and
 * the JMA feed is a shared public resource. The standard cycle reads
 * the warnings and tsunami feeds and bulletins, quakes, and the
 * typhoon feed/bulletins at most once per TYPHOON_POLL_INTERVAL_SEC.
 * Optional rain and volcano diagnostics are not part of this cycle.
 */
export const MIN_INTERVAL_SEC = 60;
/**
 * Maximum polling interval (24 hours). Without a cap, a huge value
 * overflows setTimeout (2^31-1 ms) and Node fires it after ~1ms,
 * turning the watcher into a full-speed poller against the JMA/P2P
 * APIs. Anything above a day is a configuration error for a
 * disaster watcher, so it is rejected (fail-closed).
 */
export const MAX_INTERVAL_SEC = 86_400;
/**
 * Minimum seconds between typhoon fetch attempts in pollOnce. The
 * extra_l feed updates hourly and VPTW bulletins are issued every
 * 3 hours, so checking more often than every 30 minutes only
 * re-downloads the same feed; 30 minutes bounds the delay after a
 * feed update to at most 30 minutes while cutting typhoon requests
 * 6x at the default 5-minute cycle (30x at the 60-second minimum).
 */
export const TYPHOON_POLL_INTERVAL_SEC = 1800;
/** Seen-quake keys retained in state (newest first). */
export const MAX_SEEN_QUAKES = 200;
/**
 * Pending (undelivered) notifications retained in state. Bounds state
 * growth when a sink stays broken; overflow drops the oldest entries
 * and logs each drop.
 */
export const MAX_PENDING_NOTIFICATIONS = 100;
/**
 * Delivery attempts per pending notification, including the first
 * failed send. At the default 5-minute interval this retries for
 * about an hour (covers e.g. Discord rate limiting) before giving up
 * with a log line.
 */
export const MAX_PENDING_ATTEMPTS = 12;
/**
 * Pending notifications older than this are dropped as stale: a
 * disaster notice delivered a week late is misleading, and this also
 * bounds entries whose sink was removed from the configuration.
 */
export const MAX_PENDING_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Recent quakes fetched per cycle by default. The P2P API serves up
 * to 100 in the same single request (its 10 req/min limit is per
 * request, not per item), so the widest window costs no extra
 * requests and makes it far less likely that an aftershock burst
 * pushes unnotified quakes out of the window between cycles. The
 * previous fixed window of 10 could skip quakes in a burst, and
 * because minScale filtering happens after the limit, a burst of
 * small quakes could also crowd out a larger one.
 */
export const DEFAULT_QUAKE_LIMIT = 100;
/** Maximum quakes per fetch (the P2P API / core client cap). */
export const MAX_QUAKE_LIMIT = 100;

/** Identity of the warnings bulletin a snapshot was taken from. */
export interface WarningsBulletinSnapshot {
  /** Head/ReportDateTime of the aggregate bulletin (ISO 8601). */
  reportDateTime: string;
  /** Bulletin URL the snapshot was fetched from. */
  sourceUrl: string;
}

/** Shape check shared by parseState / snapshotState / diffState. */
function isWarningsBulletinSnapshot(
  value: unknown,
): value is WarningsBulletinSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const b = value as Partial<WarningsBulletinSnapshot>;
  return (
    typeof b.reportDateTime === "string" &&
    Number.isFinite(Date.parse(b.reportDateTime)) &&
    typeof b.sourceUrl === "string" &&
    b.sourceUrl !== ""
  );
}

export interface WarningSnapshotEntry {
  kindName: string;
  kindCode?: string;
  areaName: string;
  areaCode?: string;
  status?: string;
  announcedAt?: string;
  /**
   * Granularity the warning was fetched at. Absent in state files
   * written before municipality support (forecast-area only then);
   * cleared-event place matching treats absent as forecast-area.
   */
  granularity?: WarningGranularity;
}

/**
 * Persisted tsunami state: enough to dedupe notifications and to
 * word transitions, without storing the whole bulletin. `key` is a
 * hash of the meaningful bulletin content (state, info type, event
 * IDs, headline, validity/expiry, and per-area kind/grade/height/
 * first-height wording -- see tsunamiSnapshotKey); the report time
 * and retrieval time are deliberately excluded, so an identical
 * reissue does not re-notify while any grade/area/height/arrival
 * change (including escalation and the expiry flip) does. Absent in
 * state files written before tsunami support: such a state has no
 * tsunami baseline yet and baselines on its first successful fetch.
 * No place names or coordinates are stored here.
 */
export interface TsunamiSnapshotEntry {
  state: TsunamiState;
  /** Dedupe key: sha256 hex of the canonical bulletin content. */
  key: string;
  /** 発表 / 取消, when a bulletin was present (訂正 only in state
   * files written before core rejected it; kept readable). */
  infoType?: string;
  reportDateTime?: string;
  validDateTime?: string;
  /** True when ValidDateTime had passed at fetch time. */
  expired?: boolean;
  /** True when any area's grade was unknown at fetch time. */
  hasUnknownGrade?: boolean;
  /** True when the bulletin was flagged stale at fetch time. */
  stale?: boolean;
  /** Per-area summary of the bulletin (empty for cancelled/no-bulletin). */
  areas: Array<{
    areaName: string;
    areaCode?: string;
    kindName: string;
    grade: TsunamiGrade;
  }>;
}

/**
 * Persisted per-cyclone typhoon state: enough to dedupe
 * notifications and to word transitions, without storing the whole
 * bulletin (no forecast points, no centre coordinates -- the
 * bulletin location text is kept instead). Keyed in WatchState by
 * typhoonKey(). `stale` entries come from core's staleBulletins
 * (last bulletin over 6h old): they keep the cyclone known so a
 * later fresh bulletin diffs against it instead of re-notifying as
 * new, and they never produce events themselves. Absent in state
 * files written before typhoon support: such a state has no
 * typhoon baseline yet and baselines on its first successful
 * fetch. No place names or coordinates are stored here.
 */
export interface TyphoonSnapshotEntry {
  /** Identity of the notification-relevant content at reportDateTime. */
  bulletinProof?: string;
  /** TC number, e.g. TC2610, when the bulletin carried one. */
  eventId?: string;
  /** 台風番号 as printed, e.g. 2610. Absent before naming. */
  number?: string;
  /** 台風の呼名 (Latin), e.g. MORAKOT. */
  name?: string;
  /** 台風の呼名 (kana). */
  nameKana?: string;
  /** True when the latest bulletin reports dissipation （消滅等）. */
  ended: boolean;
  /** True when this entry is core's stale (over-6h-old) summary. */
  stale?: boolean;
  reportDateTime?: string;
  /** 情報番号 (serial within this cyclone's series). */
  serial?: string;
  /** 注意事項・付加事項 verbatim, e.g. 台風消滅（温帯低気圧化）. */
  remark?: string;
  /** 熱帯擾乱種類 verbatim, e.g. 台風(TY) / 熱帯低気圧(TD). */
  cycloneClass?: string;
  /** 大きさ階級 verbatim, e.g. 大型 / 超大型. */
  sizeClass?: string;
  /** 強さ階級 verbatim, e.g. 強い / 非常に強い / 猛烈な. */
  intensityClass?: string;
  /** 存在域 verbatim, e.g. 与論島の西北西約80km. */
  location?: string;
  centralPressureHpa?: number;
  maxWindSpeedMs?: number;
}

/**
 * Persisted per-bulletin tornado state: enough to dedupe
 * notifications without storing the whole bulletin. Keyed in
 * WatchState by the bulletin source URL, which is the bulletin's
 * identity: each JMA bulletin file is immutable, so re-fetching
 * the same URL is the same bulletin and never re-notifies, while
 * a correction （訂正） is issued as a new file/URL and therefore
 * notifies once as a correction (its areas/validity may differ;
 * suppressing it could hide a changed target area). Only
 * bulletins that were unexpired when snapshotted are stored, and
 * entries are pruned once validUntil passes, so an expired
 * bulletin needs no record (it can never notify). Absent in state
 * files written before tornado support: such a state has no
 * tornado baseline yet and baselines on its first tornado diff.
 * No place names or coordinates are stored here.
 */
export interface TornadoSnapshotEntry {
  /** Bulletin code: VPHW50 （竜巻注意） or VPHW51 （目撃情報付き）. */
  code: TornadoBulletin["code"];
  /** Bulletin title verbatim, ending in the variant wording. */
  title: string;
  /** advisory = 竜巻注意, sighting = 竜巻目撃 (from the title). */
  variant: TornadoBulletin["variant"];
  /** published = 発表, correction = 訂正. */
  kind: TornadoBulletin["kind"];
  /** ReportDateTime (ISO 8601 with zone). */
  issuedAt: string;
  /** ValidDateTime (ISO 8601 with zone); prune after this passes. */
  validUntil: string;
  /** 情報番号 (serial), when the bulletin carried one. */
  serial?: string;
  /** 発表細分区域 (issuance subdivision areas), name + 6-digit code. */
  issuanceAreas: Array<{ name: string; code: string }>;
  /** Bulletin file URL; also the record key in WatchState. */
  sourceUrl: string;
}

/**
 * Persisted per-bulletin record short-heavy-rain state: enough to
 * dedupe notifications without storing the whole bulletin (no
 * observations / official headline text). Keyed in WatchState by
 * the bulletin source URL, separately for the modern VPBS50 and
 * the parallel transitional VPOA50 generation: each JMA bulletin
 * file is immutable, so re-fetching the same URL is the same
 * bulletin and never re-notifies, while a correction or
 * cancellation is issued as a new file/URL and therefore notifies
 * once as such. The generations are never paired or merged (core
 * crossGenerationIdentity is display-only and must not suppress
 * notifications), so parallel modern/legacy bulletins are two
 * entries and two events, each labelled by generation. These
 * bulletins have no expiry: entries are retained under the
 * bounded rule in snapshotShortHeavyRain (recent window + cap,
 * fresh-confirmed entries always kept) rather than pruned on a
 * validUntil. Absent in state files written before short-heavy-
 * rain support: such a state has no baseline yet and baselines on
 * its first short-heavy-rain diff. No place names or coordinates
 * are stored here.
 */
export interface ShortHeavyRainSnapshotEntry {
  /** modern = VPBS50 （気象防災速報）, legacy = VPOA50 （旧形式）. */
  generation: "modern" | "legacy";
  /** Bulletin code, matching the source URL: VPBS50 or VPOA50. */
  code: "VPBS50" | "VPOA50";
  /** Bulletin title verbatim. */
  title: string;
  /** published = 発表, correction = 訂正, cancellation = 取消. */
  kind: "published" | "correction" | "cancellation";
  /** EventID verbatim (series identifier within one generation). */
  eventId: string;
  /** 情報番号 (serial within the series). */
  serial: string;
  /** ReportDateTime (ISO 8601 with zone). */
  issuedAt: string;
  /** Control DateTime (ISO 8601, Z). */
  transmittedAt: string;
  /** 編集官署 verbatim. */
  editorialOffice: string;
  /**
   * 発表細分区域 (issuance subdivision areas), name + 6-digit
   * code. Absent for a cancellation, which names no areas.
   */
  issuanceAreas?: Array<{ name: string; code: string }>;
  /** Bulletin file URL; also the record key in WatchState. */
  sourceUrl: string;
}

/**
 * Persisted per-bulletin volcano state: enough to dedupe
 * notifications without storing the whole bulletin (no
 * municipality list, only its count). Keyed in WatchState by
 * the bulletin source URL: each JMA bulletin file is
 * immutable, so re-fetching the same URL is the same bulletin
 * and never re-notifies, while a correction or withdrawal is
 * issued as a new file/URL and therefore notifies once as
 * such. These bulletins have no expiry: entries are retained
 * under the bounded rule in snapshotVolcano (recent window +
 * cap, fresh-confirmed entries always kept) rather than pruned
 * on a validUntil. A withdrawn bulletin is minimal in core, so
 * its entry carries no report time / volcano / kind fields.
 * Absent in state files written before volcano support: such
 * a state has no baseline yet and baselines on its first
 * volcano diff. No place names or coordinates are stored
 * here.
 */
export interface VolcanoSnapshotEntry {
  /** issued = 発表, corrected = 訂正, withdrawn = 取消. */
  status: "issued" | "corrected" | "withdrawn";
  /** EventID verbatim (the volcano code, 3 digits). */
  eventId: string;
  /** Bulletin title verbatim. */
  title: string;
  /** Control DateTime (ISO 8601, Z): transmission time. */
  issuedAt: string;
  /** Feed entry updated time (ISO 8601 with zone). */
  feedUpdatedAt: string;
  /** ReportDateTime (ISO 8601 with zone). Absent if withdrawn. */
  reportDateTime?: string;
  /** 編集官署 verbatim. Absent if withdrawn. */
  editorialOffice?: string;
  /** 対象火山 name. Absent if withdrawn. */
  volcanoName?: string;
  /** 対象火山 code; equals eventId. Absent if withdrawn. */
  volcanoCode?: string;
  /** Volcano kind name verbatim, e.g. レベル３（入山規制）. */
  kindName?: string;
  /** Volcano kind code (2 digits). Absent if withdrawn. */
  kindCode?: string;
  /** Previous kind name verbatim, when the bulletin carried one. */
  lastKindName?: string;
  /** Previous kind code (2 digits), with lastKindName. */
  lastKindCode?: string;
  /** 対象市町村等 count (names are not stored). */
  municipalityCount?: number;
  /** Bulletin file URL; also the record key in WatchState. */
  sourceUrl: string;
}

/**
 * One undelivered notification in the state's outbox: the event plus
 * the name of the sink that failed to receive it and, when the sink
 * declared one, its opaque destinationId. A retry is delivered only
 * to a same-name sink with a proven identical destination, so
 * credentials (webhook/topic URLs) are never stored in state and a
 * destination change under the same sink name cannot redirect old
 * queued notifications. Entries are retried oldest first.
 */
export interface PendingNotification {
  /** Name of the sink that must receive this event, e.g. "discord". */
  sink: string;
  /**
   * Destination identity recorded from the sink when queued (see
   * NotificationSink.destinationId; a hash, never the raw URL).
   * Absent on legacy entries queued before destination identity
   * existed, and for custom sinks that declare none. A legacy entry
   * is held (not delivered) when the same-name sink now declares a
   * destinationId, because its original destination is unproven; it
   * keeps name-only matching only against a sink that also declares
   * none.
   */
  sinkDestinationId?: string;
  /**
   * Transition identity (B2), present on entries queued by
   * pollOnce for warning-new / warning-cleared events (slice 2)
   * and tsunami events (slice 4): the stable event key, the
   * direction, and a monotonic generation (the matching state
   * sequence at emission). A retry is dropped as superseded once
   * a newer generation for the same key is observed or the
   * current bulletin proves the assertion stale, and a cleared
   * entry is held while the current state is unknown. Absent on
   * legacy entries queued before transition identity existed
   * (and on other events): a legacy cleared entry's generation
   * is unproven -- it may predate a re-issue whose newer clear
   * was already delivered -- so it is held until the staleness
   * bound instead of risking a stale 解除, unless the warning /
   * tsunami warning is proven active again, in which case it is
   * dropped as superseded. Legacy issued entries keep the
   * historical retry unconditionally (only the all-clear
   * direction is held on unproven generation). Tsunami is one
   * nationwide stream, so its key is the constant "tsunami" and
   * every newer generation supersedes every older entry;
   * `state`/`prevState` record the bulletin states the direction
   * was judged from (cleared = 解除, or 警報・注意報から津波予報
   * への切り替え; 取消 is issued, never an all-clear), and
   * `snapshotKey` ties the entry to the exact bulletin content.
   */
  transition?:
    | {
        source: "warnings";
        /** Stable event key: warningKey() of the warning. */
        key: string;
        direction: "issued" | "cleared";
        /** Monotonic per-state generation assigned at emission. */
        generation: number;
        kindName: string;
        kindCode?: string;
        areaName: string;
        areaCode?: string;
        granularity?: WarningGranularity;
      }
    | {
        source: "tsunami";
        /** Stable stream key: the constant "tsunami". */
        key: "tsunami";
        direction: "issued" | "cleared";
        /** Monotonic per-state generation assigned at emission. */
        generation: number;
        /** Bulletin state this transition asserted. */
        state: TsunamiState;
        /** Bulletin state before it, when a baseline existed. */
        prevState?: TsunamiState;
        /**
         * True when this bulletin also downgrades / partially
         * clears some areas (or drops a previously active area)
         * while others stay or become active -- a mixed
         * transition whose direction is "issued" overall but
         * whose wording asserts a partial all-clear. Such an
         * entry is held at retry time while the current state
         * is unknown, exactly like a cleared entry: re-sending
         * a stale partial clear could tell a coast it is clear
         * after a re-issuance nobody has confirmed. Absent on
         * entries queued before this flag existed; those are
         * recognised by their downgrade wording instead.
         */
        containsDowngrade?: boolean;
        /** tsunamiSnapshotKey() of the asserted bulletin. */
        snapshotKey: string;
      }
    | {
        source: "typhoon";
        /** Stable cyclone key: typhoonKey() of the bulletin. */
        key: string;
        direction: "issued" | "cleared";
        /** Monotonic per-state generation assigned at emission. */
        generation: number;
        /** Transition this entry asserted; ended is the cleared side. */
        change: "new" | "escalated" | "ended";
        /** Required to retry an ended notice from the very same bulletin. */
        bulletinProof?: string;
        /**
         * Intensity class asserted by an escalated transition, so a
         * later bulletin back below it proves the entry stale.
         */
        intensityClass?: string;
      };
  event: WatchEvent;
  /**
   * B2 slice 8b split delivery for a mixed tsunami transition
   * (containsDowngrade, direction "issued"): the issued /
   * continuing areas only, generated structurally from the
   * bulletin items at queue time (never cut out of the saved
   * body). It may be retried while the current state is unknown
   * because it asserts no downgrade, partial clear, or headline
   * and is titled as a delayed resend with the current state
   * unconfirmed. Split delivery is enabled only when both parts
   * are present and pass validation; a lone part (preview / old
   * state) or an invalid part leaves the whole entry held as
   * before, and invalid parts are dropped fail-soft on load
   * instead of corrupting the whole state.
   */
  issuedPartEvent?: WatchEvent;
  /** True once issuedPartEvent reached this sink; the remainder is still owed. */
  issuedPartDelivered?: true;
  /** Failed issued-part sends, counted separately from attempts. */
  issuedPartAttempts?: number;
  /**
   * The rest of the mixed bulletin: forecast / cleared / none
   * areas, the downgrade and target-shrink lines, and the
   * original headline. Delivered only when the same bulletin is
   * proven still in force (fresh, same snapshot); it is never a
   * whole-bulletin all-clear and says so.
   */
  downgradeRemainderEvent?: WatchEvent;
  /** Actual failed sends so far; zero when first queued during a cooldown. */
  attempts: number;
  /** ISO 8601 time first queued, even if deferred (staleness bound). */
  firstFailedAt: string;
  /** Most recent failure message (never contains the sink URL). */
  lastError: string;
}

/** Great-circle distance in km (haversine, mean Earth radius). */
function haversineKm(
  lat1: number, lon1: number, lat2: number, lon2: number,
): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Warning-area match: name substring or code prefix (as --area). */
function placeMatchesWarningArea(
  place: RegisteredPlace,
  areaName: string,
  areaCode?: string,
): boolean {
  return areaName.includes(place.area) || (areaCode ?? "").startsWith(place.area);
}

/**
 * Prefecture prefix of a bulletin area code, or undefined when the
 * code is missing or its prefix is not a recognizable JIS
 * prefecture (01-47): such a code proves no prefecture scope.
 * Mirrors core's warningPrefecturePrefix (not exported).
 */
function warningPrefecturePrefix(code: string | undefined): string | undefined {
  return typeof code === "string" && /^(?:0[1-9]|[1-3][0-9]|4[0-7])[0-9]+$/.test(code)
    ? code.slice(0, 2)
    : undefined;
}

// Municipality codes in the bulletin are seven digits, unlike
// forecast-area codes. An invalid shape proves no prefecture.
function municipalityWarningPrefix(code: string | undefined): string | undefined {
  return /^[0-9]{7}$/.test(code ?? "") ? warningPrefecturePrefix(code) : undefined;
}

/**
 * Prefecture prefix named by a place's forecast-area query when
 * the query itself is numeric (e.g. "14" or "140000"); a name
 * query ("神奈川") proves no prefecture without the bulletin
 * master, and an unrecognizable numeric prefix ("99") proves
 * nothing either.
 */
function placeAreaPrefecturePrefix(area: string): string | undefined {
  return /^(?:0[1-9]|[1-3][0-9]|4[0-7])[0-9]*$/.test(area)
    ? area.slice(0, 2)
    : undefined;
}

/**
 * Names of places this warning concerns. Granularity is part of
 * the match: a place with a municipality matches only
 * municipality-level warnings for that municipality (the coarser
 * forecast-area warning for the same phenomenon must not also
 * notify it), and a forecast-area place matches only forecast-area
 * warnings (absent granularity = legacy/hand-built forecast-area
 * item), never the municipality-level duplicates.
 */
function warningPlaceNames(
  places: RegisteredPlace[] | undefined,
  w: {
    areaName: string;
    areaCode?: string;
    granularity?: WarningGranularity;
  },
  resolvedMunicipalityCodes?: Map<string, Set<string>>,
): string[] | undefined {
  if (!places) return undefined;
  return places
    .filter((place) => {
      if (place.municipality === undefined) {
        return (
          w.granularity !== "municipality" &&
          placeMatchesWarningArea(place, w.areaName, w.areaCode)
        );
      }
      if (w.granularity !== "municipality") return false;
      // pollOnce resolves the place's municipality against the
      // bulletin master, scoped by the place's forecast-area
      // prefecture: match exactly those codes, so a same-named
      // municipality in another prefecture never notifies this
      // place. Without a resolution (diffState has no master),
      // fall back to query matching, still prefecture-scoped when
      // the place's area is a numeric code.
      const resolved = resolvedMunicipalityCodes?.get(place.name);
      if (resolved) {
        return w.areaCode !== undefined &&
          municipalityWarningPrefix(w.areaCode) !== undefined && resolved.has(w.areaCode);
      }
      // No resolution (direct diffState): match only what the
      // codes in hand prove. A numeric municipality query must be
      // a real municipality code prefix (>= 5 digits, as in core;
      // "13" would match a whole prefecture) and the warning must
      // carry a usable code under it; a numeric forecast area
      // must then agree on the prefecture. A name municipality
      // query needs a numeric forecast area whose prefecture the
      // warning's usable code proves: a codeless or
      // unrecognizable-code warning could be a same-named
      // municipality in another prefecture, and a name-only area
      // scopes nothing (diffState rejects that combination loudly
      // when a matching municipality warning is present).
      const municipality = place.municipality;
      if (/^\d+$/.test(municipality)) {
        if (municipality.length < 5) return false;
        if (w.areaCode === undefined || !w.areaCode.startsWith(municipality)) {
          return false;
        }
        const warningPrefix = municipalityWarningPrefix(w.areaCode);
        if (warningPrefix === undefined) return false;
        if (/^\d+$/.test(place.area)) {
          return placeAreaPrefecturePrefix(place.area) === warningPrefix;
        }
        return true;
      }
      if (!w.areaName.includes(municipality)) return false;
      const areaPrefix = placeAreaPrefecturePrefix(place.area);
      return (
        areaPrefix !== undefined &&
        municipalityWarningPrefix(w.areaCode) === areaPrefix
      );
    })
    .map((place) => place.name);
}

/**
 * Places a quake is related to, or undefined when no places are
 * configured. An empty names list means "related to no place":
 * suppress the notification. Unknown hypocenter coordinates and a
 * tsunami Warning / Watch / Checking assessment match every place
 * with an explanatory note (fail-closed: the affected coasts are
 * unknown or still being confirmed, so distance cannot be judged
 * and the event must not be silenced by a radius it may actually
 * be inside). This bypasses the radius only; the minScale filter
 * (AND) has already been applied by pollOnce before diffing.
 */
function quakePlaceMatch(
  places: RegisteredPlace[] | undefined,
  q: Quake,
): { names: string[]; note?: string } | undefined {
  if (!places) return undefined;
  if (
    q.tsunami === "Warning" ||
    q.tsunami === "Watch" ||
    q.tsunami === "Checking"
  ) {
    const what =
      q.tsunami === "Warning"
        ? "報告時点の国内津波区分に津波予報あり（種類不明）"
        : q.tsunami === "Watch"
          ? "報告時点の国内津波区分が津波注意報"
          : "報告時点の国内津波区分が確認中";
    return {
      names: places.map((place) => place.name),
      note:
        `${what}のため、登録地点からの距離によらず通知しています` +
        "（対象沿岸はこの情報では分かりません）",
    };
  }
  const known =
    typeof q.lat === "number" && Number.isFinite(q.lat) &&
    q.lat >= -90 && q.lat <= 90 &&
    typeof q.lon === "number" && Number.isFinite(q.lon) &&
    q.lon >= -180 && q.lon <= 180;
  if (!known) {
    return {
      names: places.map((place) => place.name),
      note: "震源の位置が不明なため、登録地点との距離を判定できず通知しています",
    };
  }
  return {
    names: places
      .filter(
        (place) =>
          haversineKm(place.lat, place.lon, q.lat!, q.lon!) <=
          (place.radiusKm ?? DEFAULT_PLACE_RADIUS_KM),
      )
      .map((place) => place.name),
  };
}

/**
 * The filter configuration a snapshot was taken under. Stored in the
 * state so a later run with different filters is detected instead of
 * diffing across configurations. Only fields that change what the
 * snapshot contains belong here; lang/interval/sinks do not affect
 * the diff and are deliberately excluded.
 */
export interface WatchConfig {
  /** Warning area filter (substring / code prefix); absent = nationwide. */
  area?: string;
  /**
   * Municipality-level warning filter (name substring / code
   * prefix against the bulletin's municipality block). Mutually
   * exclusive with `area` and `places`: the snapshot then contains
   * municipality-level warnings only.
   */
  municipality?: string;
  /** Minimum P2P scale value for quake notification; absent = all. */
  minScale?: number;
  /**
   * Registered places (input only). normalizeWatchConfig folds this
   * into placesHash and drops the raw places, so a normalized/stored
   * config never contains coordinates. Cannot combine with `area`:
   * places supersede the single-area filter (warnings are fetched
   * nationwide and matched per place).
   */
  places?: RegisteredPlace[];
  /**
   * Hash of the registered-places configuration the snapshot was
   * taken under (see placesFingerprint). Present in stored state
   * instead of the places themselves.
   */
  placesHash?: string;
}

/**
 * Normalize a watch config. A blank area/municipality is rejected,
 * never silently widened to nationwide (omit the field for that).
 * Pure function with no Result channel, so a wrong-typed JS caller
 * gets a TypeError instead of a crash deep inside trim() or -- worse
 * -- a silently nationwide / unfiltered config (area: 123, minScale:
 * NaN) that misreports what is being watched. pollOnce/watchLoop
 * validate first and return the error as a value instead of throwing.
 */
export function normalizeWatchConfig(config: WatchConfig = {}): WatchConfig {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new TypeError("watch config must be an object");
  }
  if (
    config.area !== undefined &&
    (typeof config.area !== "string" || config.area.trim() === "")
  ) {
    throw new TypeError(
      "area must be a non-empty string (omit it to watch nationwide)",
    );
  }
  if (
    config.municipality !== undefined &&
    (typeof config.municipality !== "string" ||
      config.municipality.trim() === "")
  ) {
    throw new TypeError(
      "municipality must be a non-empty string (omit it to watch nationwide)",
    );
  }
  if (
    config.minScale !== undefined &&
    (typeof config.minScale !== "number" || !Number.isFinite(config.minScale))
  ) {
    throw new TypeError(`minScale must be a finite number, got ${config.minScale}`);
  }
  if (
    config.placesHash !== undefined &&
    (typeof config.placesHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(config.placesHash))
  ) {
    throw new TypeError("placesHash must be a 64-character hex string");
  }
  let placesHash = config.placesHash;
  if (config.places !== undefined) {
    const invalid = validatePlaces(config.places);
    if (invalid) throw new TypeError(invalid);
    const fingerprint = placesFingerprint(config.places);
    if (placesHash !== undefined && placesHash !== fingerprint) {
      throw new TypeError("places and placesHash disagree");
    }
    placesHash = fingerprint;
  }
  const normalized: WatchConfig = {};
  const area = config.area?.trim();
  const municipality = config.municipality?.trim();
  if (area && placesHash !== undefined) {
    throw new TypeError(
      "area and places cannot be combined: registered places supersede " +
        "the single-area filter (each place carries its own area)",
    );
  }
  if (municipality && placesHash !== undefined) {
    throw new TypeError(
      "municipality and places cannot be combined: registered places " +
        "carry their own area/municipality per place",
    );
  }
  if (area && municipality) {
    throw new TypeError(
      "area and municipality cannot be combined: choose forecast-area " +
        "or municipality-level warning matching, not both",
    );
  }
  if (area) normalized.area = area;
  if (municipality) normalized.municipality = municipality;
  if (config.minScale !== undefined) normalized.minScale = config.minScale;
  if (placesHash !== undefined) normalized.placesHash = placesHash;
  return normalized;
}

export interface WatchState {
  version: 1;
  /**
   * Filter configuration this snapshot was taken under. Absent in
   * state files written before config binding existed; such a state
   * has unknown configuration and re-baselines both sources once.
   */
  config?: WatchConfig;
  /**
   * Per-source baseline flags. Absent = warnings/quakes baselined
   * (state files written before source decoupling); an absent
   * tsunami flag in such a file means tsunami has no baseline yet
   * (see the tsunami field). A false flag means that
   * source has no trustworthy snapshot yet (its fetch failed on the
   * first run or during a configuration change), so its next
   * successful fetch must baseline instead of diffing.
   */
  baselined?: {
    warnings: boolean;
    quakes: boolean;
    tsunami?: boolean;
    typhoons?: boolean;
    tornado?: boolean;
    shortHeavyRain?: boolean;
    volcano?: boolean;
  };
  /** ISO 8601 time this snapshot was taken. */
  updatedAt: string;
  /** Active warnings by warningKey(). */
  warnings: Record<string, WarningSnapshotEntry>;
  /**
   * Bulletin the warnings snapshot was taken from (B1). Absent in
   * state files written before bulletin tracking: the first cycle
   * that carries a bulletin time re-baselines only the cleared
   * side (no first 解除 from an uncomparable snapshot), while new
   * warnings still notify. Once present, a missing/older bulletin
   * or a same-time bulletin with a different warning set is held
   * as unknown instead of fabricating cleared/new events.
   */
  warningsBulletin?: WarningsBulletinSnapshot;
  /**
   * Last warning-transition generation assigned by pollOnce (B2).
   * Monotonic across restarts so a pending entry's generation can
   * always be ordered against newer transitions for the same
   * warning key. Absent in state files written before transition
   * generations existed (treated as 0; their pending entries are
   * legacy entries without transition identity).
   */
  warningTransitionSeq?: number;
  /**
   * Last tsunami-transition generation assigned by pollOnce
   * (B2 slice 4). Monotonic across restarts; because tsunami is
   * one nationwide stream, a pending entry whose generation is
   * below this sequence was superseded by a newer transition
   * even if that transition was observed in an earlier process.
   * Absent in state files written before tsunami transition
   * generations existed (treated as 0; their pending tsunami
   * entries are legacy entries without transition identity).
   */
  tsunamiTransitionSeq?: number;
  /**
   * Last typhoon-transition generation assigned by pollOnce
   * (B2 slice 7). Monotonic across restarts; generations order
   * transitions of the same cyclone (typhoonKey), so a pending
   * entry superseded by a newer transition for its cyclone
   * expires instead of being delivered late. Absent in state
   * files written before typhoon transition generations existed
   * (treated as 0; their pending typhoon entries are legacy
   * entries without transition identity).
   */
  typhoonTransitionSeq?: number;
  /** Local observation time (not a publication timestamp) of an unread slot tie. */
  typhoonUnknownOrderObservedAt?: string;
  /** Local observation clocks for specifically rejected operational JMA bulletins. */
  warningsUnknownOrderObservedAt?: string;
  tsunamiUnknownOrderObservedAt?: string;
  /** Cancelled/conflicting publication receipts used only to block older claims. */
  typhoonOrderExclusions?: Record<string, {
    reportDateTime: string;
    reason: "cancelled" | "conflict";
    sourceUrls: string[];
  }>;
  /**
   * Seen quake entries: quakeKey() plus the strongest severity seen
   * for that quake ("#rev:<maxScale>,<tsunamiRank>", see
   * seenQuakeEntry), newest first, capped. Entries written before
   * revision tracking are bare quakeKey()s and are read as "seen at
   * unknown severity" (no re-notification flood on upgrade).
   */
  quakes: string[];
  /**
   * Last accepted tsunami bulletin (see TsunamiSnapshotEntry).
   * A successful empty feed only seeds a previously empty baseline;
   * PollOutcome.tsunamiState reports the current observation.
   * Absent in state files written before tsunami support, and after
   * a first cycle whose tsunami fetch failed before any baseline:
   * the next successful fetch baselines instead of diffing.
   */
  tsunami?: TsunamiSnapshotEntry;
  /**
   * Latest per-cyclone typhoon state by typhoonKey() (see
   * TyphoonSnapshotEntry). Absent in state files written before
   * typhoon support, and after a first cycle whose typhoon fetch
   * failed before any baseline: the next successful fetch
   * baselines instead of diffing. An empty record is a real
   * baseline (feed checked, no cyclone bulletin in it) and is
   * never worded as "no typhoon exists".
   */
  typhoons?: Record<string, TyphoonSnapshotEntry>;
  /**
   * ISO 8601 time of the last typhoon fetch attempt on a cycle that
   * advanced state (success or failure); pollOnce throttles the
   * next attempt to TYPHOON_POLL_INTERVAL_SEC after it. Absent in
   * state files written before typhoon polling (the next cycle
   * fetches immediately and baselines). A checked-at time in the
   * future (clock moved backwards) is treated as due, never as a
   * reason to stop checking.
   */
  typhoonsCheckedAt?: string;
  /**
   * Seen unexpired tornado bulletins by source URL (see
   * TornadoSnapshotEntry). Absent in state files written before
   * tornado support: the next tornado diff baselines instead of
   * diffing. An empty record is a real baseline (feed checked, no
   * unexpired bulletin confirmed) and is never worded as "no
   * tornado exists / safe".
   */
  tornado?: Record<string, TornadoSnapshotEntry>;
  /**
   * Seen record short-heavy-rain bulletins by source URL, both
   * generations in one record (see ShortHeavyRainSnapshotEntry).
   * Absent in state files written before short-heavy-rain
   * support: the next short-heavy-rain diff baselines instead of
   * diffing. An empty record is a real baseline (feed checked, no
   * bulletin confirmed) and is never worded as "no rain / safe".
   */
  shortHeavyRain?: Record<string, ShortHeavyRainSnapshotEntry>;
  /**
   * Seen volcano bulletins by source URL (see
   * VolcanoSnapshotEntry). Absent in state files written
   * before volcano support: the next volcano diff baselines
   * instead of diffing. An empty record is a real baseline
   * (feed checked, no bulletin confirmed) and is never worded
   * as "no volcano warning / safe".
   */
  volcano?: Record<string, VolcanoSnapshotEntry>;
  /**
   * Undelivered notifications awaiting retry (see PendingNotification).
   * Omitted when empty; absent in state files written before the
   * outbox existed, which load as an empty outbox.
   */
  pending?: PendingNotification[];
}

/**
 * Identity of an active warning. Status （発表/継続） is deliberately
 * excluded: a warning continuing is not a new event. A kind change
 * (e.g. 注意報 → 警報） is a different key and does notify.
 */
export function warningKey(w: {
  kindName: string;
  kindCode?: string;
  areaName: string;
  areaCode?: string;
  granularity?: WarningGranularity;
}): string {
  // Municipality keys carry a prefix so a municipality item can
  // never collide with a forecast-area item (codes already differ
  // in length, but name-only fallbacks might not). Forecast-area
  // keys are unchanged, so existing state files stay valid.
  const prefix = w.granularity === "municipality" ? "municipality|" : "";
  return `${prefix}${w.areaCode ?? w.areaName}|${w.kindCode ?? w.kindName}`;
}

/**
 * Identity of a quake (same event across revised reports).
 * Magnitude/scale/tsunami are excluded from the identity itself;
 * severity upgrades of a known quake are detected separately via
 * the "#rev:" suffix stored in state (see seenQuakeEntry), so a
 * revision that raises the scale or the tsunami level re-notifies
 * while an unchanged or downgraded revision does not.
 */
export function quakeKey(q: Quake): string {
  return `${q.time}|${q.hypocenterName ?? ""}|${q.lat ?? ""}|${q.lon ?? ""}`;
}

/** Array.every skips holes, which are not valid source elements. */
function isDenseList(value: unknown, predicate: (item: unknown) => boolean): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i) || !predicate(value[i])) return false;
  }
  return true;
}

/**
 * Entry-point shape checks for warning/quake lists, shared by
 * pollOnce (injected fetchers), diffState and snapshotState (direct
 * callers) -- the same fail-closed rule the tsunami/typhoon/tornado/
 * rain/volcano validators already enforce there. Core's parsers
 * guarantee this shape; a hand-built or injected list that does not
 * carry it must not crash the cycle in warningKey/quakeKey, snapshot
 * under a fabricated blank identity ("|" / "undefined|..."), or
 * notify a nameless warning / "地震: undefined". Only the type
 * contract is enforced: unknown status wording, unparsed
 * announcedAt strings, an unrecognized tsunami string (reads as
 * unknown, never "None"), a finite non-standard maxScale (fails
 * upward in urgencyForQuake) and either time format (core emits
 * YYYY/MM/DD HH:MM:SS, hand-built callers may emit ISO-ish strings)
 * all still pass.
 */
function isWarningItemList(value: unknown): value is WarningItem[] {
  return isDenseList(value, (v) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
    const item = v as Partial<WarningItem>;
    return typeof item.kindName === "string" && item.kindName.trim() !== "" &&
      typeof item.areaName === "string" && item.areaName.trim() !== "" &&
      (item.kindCode === undefined || (typeof item.kindCode === "string" && item.kindCode.trim() !== "")) &&
      (item.areaCode === undefined || (typeof item.areaCode === "string" && item.areaCode.trim() !== "")) &&
      (item.status === undefined || typeof item.status === "string") &&
      (item.announcedAt === undefined || typeof item.announcedAt === "string") &&
      (item.granularity === undefined || item.granularity === "forecast-area" ||
        item.granularity === "municipality");
  });
}

function isQuakeList(value: unknown): value is Quake[] {
  // Preserve the prior JS API behavior: missing/NaN intensity uses
  // unknown urgency/severity rather than discarding the whole batch.
  return isDenseList(value, (v) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
    const q = v as Partial<Quake>;
    const optString = (x: unknown): boolean =>
      x === undefined || typeof x === "string";
    const optFinite = (x: unknown): boolean =>
      x === undefined || (typeof x === "number" && Number.isFinite(x));
    return typeof q.time === "string" && q.time.trim() !== "" &&
      (Number.isFinite(q.maxScale) ||
        q.maxScale === undefined || Number.isNaN(q.maxScale)) &&
      typeof q.maxScaleLabel === "string" && q.maxScaleLabel.trim() !== "" &&
      optString(q.hypocenterName) && optString(q.tsunami) &&
      optString(q.foreignTsunami) && optString(q.issueType) &&
      optString(q.issuedAt) && optString(q.correct) &&
      optFinite(q.magnitude) && optFinite(q.depthKm) &&
      optFinite(q.lat) && optFinite(q.lon);
  });
}

/**
 * Tsunami assessment carried by a quake report (P2P地震情報
 * earthquake.domesticTsunami, exposed as Quake.tsunami). Rank orders
 * revisions; floor is the minimum notification urgency the tsunami
 * assessment alone imposes, so a small-shaking quake with a tsunami
 * warning can never be filtered out as "quiet".
 *
 * Known P2P values: "Warning" (津波予報あり・種類不明; this field
 * does not establish a current warning or name the affected coasts), "Watch" （津波注意報）, "NonEffective" （若干の
 * 海面変動）, "Checking" （確認中）, "Unknown" （不明）, "None"
 * （津波の心配なし）. Missing/unrecognized values are unknown —
 * never read as "no tsunami" — and floor at normal.
 */
function tsunamiAssessment(tsunami: string | undefined): {
  rank: number;
  floor: NotificationUrgency;
  label: string;
} {
  switch (tsunami) {
    case "Warning":
      return {
        rank: 4,
        floor: "critical",
        label:
          "報告時点の国内津波区分: 津波予報あり（種類・対象沿岸・到達予想時刻不明。" +
          "現在の状況は気象庁・自治体の津波情報を確認してください）",
      };
    case "Watch":
      return {
        rank: 3,
        floor: "normal",
        label: "報告時点の国内津波区分: 津波注意報（現在の状況は気象庁・自治体の津波情報を確認してください）",
      };
    case "Checking":
      return {
        rank: 2,
        floor: "normal",
        label:
          "報告時点の国内津波区分: 確認中（不明であり、津波なしではありません）",
      };
    case "NonEffective":
      return {
        rank: 1,
        floor: "quiet",
        label:
          "報告時点の国内津波区分: 若干の海面変動の見込み",
      };
    case "None":
      return {
        rank: 0,
        floor: "quiet",
        label: "報告時点の国内津波区分: 津波の心配なしとされた報告（現在の状況ではありません）",
      };
    default:
      return {
        rank: 2,
        floor: "normal",
        label: "報告時点の国内津波区分: 不明（津波なしではありません）",
      };
  }
}

/** Comparable severity of one quake report (scale + tsunami rank). */
function quakeSeverity(q: Quake): { scale: number; tsunamiRank: number } {
  return {
    scale:
      typeof q.maxScale === "number" && Number.isFinite(q.maxScale)
        ? q.maxScale
        : -1,
    tsunamiRank: tsunamiAssessment(q.tsunami).rank,
  };
}

/** True when report `a` is a severity upgrade over seen severity `b`. */
function isSeverityUpgrade(
  a: { scale: number; tsunamiRank: number },
  b: { scale: number; tsunamiRank: number },
): boolean {
  return a.scale > b.scale || a.tsunamiRank > b.tsunamiRank;
}

const SEEN_QUAKE_REV_RE = /#rev:(-?\d+(?:\.\d+)?),(\d+)$/;

/** State entry for a seen quake: identity + strongest severity seen. */
function seenQuakeEntry(q: Quake): string {
  const sev = quakeSeverity(q);
  return `${quakeKey(q)}#rev:${sev.scale},${sev.tsunamiRank}`;
}

/**
 * Parse a state quakes entry. Bare entries (written before revision
 * tracking) parse with severity null = seen at unknown severity:
 * they suppress re-notification (no flood after upgrading the
 * watcher) and are rewritten with a severity on the next snapshot.
 */
function parseSeenQuakeEntry(entry: string): {
  base: string;
  severity: { scale: number; tsunamiRank: number } | null;
} {
  const m = SEEN_QUAKE_REV_RE.exec(entry);
  if (!m) return { base: entry, severity: null };
  return {
    base: entry.slice(0, m.index),
    severity: { scale: Number(m[1]), tsunamiRank: Number(m[2]) },
  };
}

/**
 * Merge seen-quake entries keeping, per quake identity, the
 * strongest severity ever seen (so a downgrade followed by a return
 * to the earlier level does not re-notify). Order: first-seen order
 * of `primary`, then identities only in `secondary`.
 */
function mergeSeenQuakes(primary: string[], secondary: string[]): string[] {
  const order: string[] = [];
  const best = new Map<
    string,
    { scale: number; tsunamiRank: number } | null
  >();
  for (const entry of [...primary, ...secondary]) {
    const { base, severity } = parseSeenQuakeEntry(entry);
    if (!best.has(base)) {
      order.push(base);
      best.set(base, severity);
      continue;
    }
    const current = best.get(base) ?? null;
    if (severity === null) continue;
    if (current === null) {
      best.set(base, severity);
    } else {
      best.set(base, {
        scale: Math.max(current.scale, severity.scale),
        tsunamiRank: Math.max(current.tsunamiRank, severity.tsunamiRank),
      });
    }
  }
  return order.map((base) => {
    const sev = best.get(base);
    return sev ? `${base}#rev:${sev.scale},${sev.tsunamiRank}` : base;
  });
}

export function snapshotState(
  warnings: WarningItem[],
  quakes: Quake[],
  now: Date = new Date(),
  config: WatchConfig = {},
  tsunami?: TsunamiData,
  typhoons?: TyphoonsData,
  tornado?: TornadoFeedRead,
  prevTornado?: Record<string, TornadoSnapshotEntry>,
  shortHeavyRain?: ShortHeavyRainFeedRead,
  prevShortHeavyRain?: Record<string, ShortHeavyRainSnapshotEntry>,
  volcano?: VolcanoObservations,
  prevVolcano?: Record<string, VolcanoSnapshotEntry>,
  warningsBulletin?: WarningsBulletinSnapshot,
): WatchState {
  // Fail-closed on malformed tsunami/typhoon data: snapshotTsunami
  // would otherwise turn a malformed object into a fabricated
  // "none" snapshot (a false all-clear baseline), and
  // snapshotTyphoons would crash deep inside. diffState already
  // refuses both; snapshotState must not advance state on them.
  if (tsunami !== undefined && !isTsunamiData(tsunami)) {
    throw new TypeError("tsunami must carry well-formed TsunamiData");
  }
  if (typhoons !== undefined && !isTyphoonsData(typhoons)) {
    throw new TypeError("typhoons must carry well-formed TyphoonsData");
  }
  let timestamp = NaN;
  try {
    timestamp = Date.prototype.getTime.call(now);
  } catch {
    // Not a Date; the intrinsic also accepts Date instances from another realm.
  }
  if (!Number.isFinite(timestamp)) {
    throw new TypeError("now must be a valid Date");
  }
  return snapshotStateInternal(
    warnings, quakes, now, config, tsunami, typhoons, tornado,
    prevTornado, shortHeavyRain, prevShortHeavyRain, volcano,
    prevVolcano, warningsBulletin,
  );
}

/**
 * snapshotState without the tsunami/typhoon entry validation, for
 * pollOnce only: it validates both at the fetcher entry point and
 * then filters typhoons for ordering holds, so the filtered list
 * intentionally no longer matches the fetched counts/state.
 */
function snapshotStateInternal(
  warnings: WarningItem[],
  quakes: Quake[],
  now: Date = new Date(),
  config: WatchConfig = {},
  tsunami?: TsunamiData,
  typhoons?: TyphoonsData,
  tornado?: TornadoFeedRead,
  prevTornado?: Record<string, TornadoSnapshotEntry>,
  shortHeavyRain?: ShortHeavyRainFeedRead,
  prevShortHeavyRain?: Record<string, ShortHeavyRainSnapshotEntry>,
  volcano?: VolcanoObservations,
  prevVolcano?: Record<string, VolcanoSnapshotEntry>,
  /**
   * Bulletin the warnings list was taken from (B1). Recorded as
   * state.warningsBulletin so a later diffState call can compare
   * bulletin identity before emitting 解除. Omitting it keeps the
   * legacy snapshot shape (no bulletin identity).
   */
  warningsBulletin?: WarningsBulletinSnapshot,
): WatchState {
  if (!isWarningItemList(warnings) || !isQuakeList(quakes)) {
    throw new TypeError(
      "warnings and quakes must be arrays of well-formed WarningItem / Quake entries",
    );
  }
  // No Result channel: malformed tornado data must not advance
  // state (a corrupt snapshot could swallow a real bulletin or
  // re-notify a seen one), so refuse it loudly like diffState.
  if (tornado !== undefined && !isTornadoFeedRead(tornado)) {
    throw new TypeError(
      "tornado must carry well-formed TornadoFeedRead data",
    );
  }
  if (
    prevTornado !== undefined &&
    (typeof prevTornado !== "object" ||
      prevTornado === null ||
      Array.isArray(prevTornado) ||
      !Object.entries(prevTornado).every(([key, entry]) =>
        isTornadoSnapshotEntry(entry, key),
      ))
  ) {
    throw new TypeError("prevTornado snapshot is malformed");
  }
  // Same fail-closed rule for short-heavy-rain data / snapshot.
  if (
    shortHeavyRain !== undefined &&
    !isShortHeavyRainFeedRead(shortHeavyRain)
  ) {
    throw new TypeError(
      "shortHeavyRain must carry well-formed ShortHeavyRainFeedRead data",
    );
  }
  if (
    prevShortHeavyRain !== undefined &&
    (typeof prevShortHeavyRain !== "object" ||
      prevShortHeavyRain === null ||
      Array.isArray(prevShortHeavyRain) ||
      !Object.entries(prevShortHeavyRain).every(([key, entry]) =>
        isShortHeavyRainSnapshotEntry(entry, key),
      ))
  ) {
    throw new TypeError("prevShortHeavyRain snapshot is malformed");
  }
  if (
    warningsBulletin !== undefined &&
    !isWarningsBulletinSnapshot(warningsBulletin)
  ) {
    throw new TypeError(
      "warningsBulletin must carry {reportDateTime, sourceUrl} with a " +
        "parseable report time and a non-empty source URL",
    );
  }
  // Same fail-closed rule for volcano data / snapshot.
  if (volcano !== undefined && !isVolcanoObservations(volcano)) {
    throw new TypeError(
      "volcano must carry well-formed VolcanoObservations data",
    );
  }
  if (
    prevVolcano !== undefined &&
    (typeof prevVolcano !== "object" ||
      prevVolcano === null ||
      Array.isArray(prevVolcano) ||
      !Object.entries(prevVolcano).every(([key, entry]) =>
        isVolcanoSnapshotEntry(entry, key),
      ))
  ) {
    throw new TypeError("prevVolcano snapshot is malformed");
  }
  const warningMap: Record<string, WarningSnapshotEntry> = {};
  for (const w of warnings) {
    const entry: WarningSnapshotEntry = { kindName: w.kindName, areaName: w.areaName };
    if (w.kindCode !== undefined) entry.kindCode = w.kindCode;
    if (w.areaCode !== undefined) entry.areaCode = w.areaCode;
    if (w.status !== undefined) entry.status = w.status;
    if (w.announcedAt !== undefined) entry.announcedAt = w.announcedAt;
    if (w.granularity !== undefined) entry.granularity = w.granularity;
    warningMap[warningKey(w)] = entry;
  }
  return {
    version: 1,
    config: normalizeWatchConfig(config),
    updatedAt: now.toISOString(),
    warnings: warningMap,
    ...(warningsBulletin !== undefined
      ? {
          warningsBulletin: {
            reportDateTime: warningsBulletin.reportDateTime,
            sourceUrl: warningsBulletin.sourceUrl,
          },
        }
      : {}),
    quakes: mergeSeenQuakes(quakes.map(seenQuakeEntry), []).slice(
      0,
      MAX_SEEN_QUAKES,
    ),
    ...(tsunami !== undefined ? { tsunami: snapshotTsunami(tsunami) } : {}),
    ...(typhoons !== undefined
      ? {
          typhoons: snapshotTyphoons(typhoons),
          typhoonsCheckedAt: now.toISOString(),
        }
      : {}),
    // prevTornado is merged in (still-unexpired entries survive an
    // incomplete or empty read); omitting it snapshots fresh-only,
    // which is the baseline case. Callers advancing an existing
    // state must pass prev.tornado so an unexpired bulletin is
    // never dropped by a partial fetch and re-notified later.
    ...(tornado !== undefined
      ? { tornado: snapshotTornado(tornado, prevTornado, now) }
      : {}),
    // prevShortHeavyRain is merged in under the bounded retention
    // rule (seen entries survive an incomplete or empty read);
    // omitting it snapshots fresh-only, which is the baseline
    // case. Callers advancing an existing state must pass
    // prev.shortHeavyRain so a seen bulletin is never dropped by
    // a partial fetch and re-notified later.
    ...(shortHeavyRain !== undefined
      ? {
          shortHeavyRain: snapshotShortHeavyRain(
            shortHeavyRain,
            prevShortHeavyRain,
            now,
          ),
        }
      : {}),
    // prevVolcano is merged in under the bounded retention
    // rule (seen entries survive an incomplete or empty read);
    // omitting it snapshots fresh-only, which is the baseline
    // case. Callers advancing an existing state must pass
    // prev.volcano so a seen bulletin is never dropped by a
    // partial fetch and re-notified later.
    ...(volcano !== undefined
      ? { volcano: snapshotVolcano(volcano, prevVolcano, now) }
      : {}),
  };
}

/**
 * Urgency of a warning event from its level (core warningLevelForKind,
 * which reads the suffix even for phenomena outside the translation
 * dictionary). Defaults, adjustable later: a new 特別警報 is critical,
 * 警報 normal, 注意報 quiet. An unknown level is normal — never quiet
 * (an unrecognized product must not be silenced) and never critical
 * (no basis for the strongest expression). A cleared warning is one
 * step calmer: only a cleared 特別警報 still rings as normal, the
 * rest are quiet.
 */
function urgencyForWarning(
  kindName: string,
  cleared: boolean,
): NotificationUrgency {
  const level = warningLevelForKind(kindName);
  if (cleared) return level === "special-warning" ? "normal" : "quiet";
  switch (level) {
    case "special-warning":
      return "critical";
    case "advisory":
      return "quiet";
    case "warning":
    case "unknown":
      return "normal";
  }
}

/**
 * Urgency of a quake event from its P2P maxScale and tsunami
 * assessment. Defaults, adjustable later: 震度5弱 (45) and above is
 * critical — including non-standard values above 45, which fail
 * upward rather than being read as unknown — 震度4 (40) normal,
 * 震度3 (30) and below (10/20/30) quiet. Other values below 45
 * outside the known scale set (35, NaN, missing) are normal, never
 * quiet, since the intensity is not actually known to be small.
 * The tsunami assessment then floors the result (see
 * tsunamiAssessment): Warning is critical and Watch/Checking/
 * unknown at least normal, whatever the shaking was.
 */
function urgencyForQuake(q: Quake): NotificationUrgency {
  const maxScale = q.maxScale;
  let tier: NotificationUrgency = "normal";
  if (typeof maxScale === "number" && Number.isFinite(maxScale)) {
    if (maxScale >= 45) tier = "critical";
    else if (maxScale === 40) tier = "normal";
    else if (maxScale === 10 || maxScale === 20 || maxScale === 30) {
      tier = "quiet";
    }
  }
  const floor = tsunamiAssessment(q.tsunami).floor;
  return URGENCY_RANK[floor] > URGENCY_RANK[tier] ? floor : tier;
}

function warningEvent(
  kind: "warning-new" | "warning-cleared",
  key: string,
  w: WarningSnapshotEntry,
  source: SourceInfo,
  locale: WarningLocale = "ja",
  places?: string[],
  municipalityUnknown?: string,
): WatchEvent {
  // Place names (never coordinates) prefix the title so the reader
  // knows which registered place the event concerns at a glance;
  // formatEventMessage also lists them as their own line.
  const prefix = places?.length ? `[${places.join("・")}] ` : "";
  const placeField = places?.length ? { places } : {};
  const municipalityField =
    municipalityUnknown !== undefined ? { municipalityUnknown } : {};
  // Municipality names are not unique nationwide （府中市 etc.), so a
  // municipality-level event always carries its code; without it
  // two different municipalities would read identically.
  const areaLabel =
    w.granularity === "municipality" && w.areaCode
      ? `${w.areaName}（コード ${w.areaCode}）`
      : w.areaName;
  const cleared = kind === "warning-cleared";
  if (locale !== "ja") {
    // Dictionary localization (core i18n): unknown kinds keep the
    // original Japanese with an explicit untranslated marker and no
    // fabricated guidance.
    const localized = localizeWarning(w, locale);
    const checkOfficial =
      locale === "en"
        ? "Please check official information."
        : "公式の知らせを確認してください。";
    return {
      kind,
      key,
      ...placeField,
      ...municipalityField,
      title:
        prefix +
        (cleared
          ? locale === "en"
            ? `Lifted: ${localized.headline}`
            : `終わりました: ${localized.headline}`
          : localized.headline) +
        (areaLabel !== w.areaName ? `（コード ${w.areaCode}）` : ""),
      body: cleared
        ? locale === "en"
          ? `The ${localized.kindName} for ${areaLabel} is no longer in effect (it was active at the previous check).`
          : `${areaLabel}の${localized.kindName}は終わりました（前回は出ていました）。`
        : (localized.guidance ?? checkOfficial),
      source,
      occurredAt: w.announcedAt,
      locale,
      urgency: urgencyForWarning(w.kindName, cleared),
    };
  }
  return {
    kind,
    key,
    ...placeField,
    ...municipalityField,
    title:
      prefix +
      (cleared
        ? `解除: ${areaLabel}: ${w.kindName}`
        : `警報・注意報: ${areaLabel}: ${w.kindName}`),
    body: cleared
      ? `${areaLabel}の${w.kindName}は発表が終了しました（前回取得時点では発表中でした）。`
      : `${areaLabel}に${w.kindName}が発表されています${w.status ? `（${w.status}）` : ""}。`,
    source,
    occurredAt: w.announcedAt,
    urgency: urgencyForWarning(w.kindName, cleared),
  };
}

function quakeEvent(
  q: Quake,
  source: SourceInfo,
  revised = false,
  match?: { names: string[]; note?: string },
): WatchEvent {
  const parts = [q.maxScaleLabel];
  // Presentation only: preserve quakeKey and legacy snapshot matching.
  const displayName = q.hypocenterName && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(q.hypocenterName)
    ? q.hypocenterName : undefined;
  if (displayName) parts.push(displayName);
  if (q.magnitude !== undefined) parts.push(`M${q.magnitude}`);
  if (q.depthKm === 0) parts.push("深さ: ごく浅い");
  else if (q.depthKm !== undefined) parts.push(`深さ${q.depthKm}km`);
  // The tsunami assessment is always shown (including 不明/確認中）:
  // omitting it would let a tsunami warning hide behind a quiet
  // shaking report, and "no mention" must not read as "no tsunami".
  parts.push(tsunamiAssessment(q.tsunami).label);
  if (revised) {
    parts.push(
      "（続報: 同じ地震の震度または津波区分が引き上げられたため再通知しています）",
    );
  }
  if (match?.note) parts.push(`（${match.note}）`);
  return {
    kind: "quake-new",
    ...(match?.names.length ? { places: match.names } : {}),
    // Identity + severity, so an upgrade is a distinct event from
    // the original report (pending-queue dedupe included) while an
    // unchanged revision keeps the same key.
    key: seenQuakeEntry(q),
    title:
      (match?.names.length ? `[${match.names.join("・")}] ` : "") +
      `地震${revised ? "（続報・引き上げ）" : ""}: ${q.maxScaleLabel}` +
      `${displayName ? ` ${displayName}` : ""}`,
    body: parts.join(" "),
    source,
    occurredAt: q.time || undefined,
    urgency: urgencyForQuake(q),
  };
}

/**
 * Possible-missed-quakes notice: a full fetched window with no
 * overlap against the previously seen quakes means the window may
 * have slid past quakes that were never notified. We cannot know
 * what was missed, so say exactly that (fail-closed) instead of
 * implying the notification stream is complete.
 */
function quakeGapEvent(
  prev: WatchState,
  fetched: Quake[],
  limit: number,
  source: SourceInfo,
  places?: RegisteredPlace[],
): WatchEvent {
  const oldest = fetched[fetched.length - 1];
  // What was missed is unknown, so it may concern any registered
  // place: tag them all instead of suppressing the notice.
  const names = places?.map((place) => place.name);
  return {
    kind: "quake-gap",
    key: `quake-gap|${prev.updatedAt}|${oldest?.time ?? ""}`,
    ...(names?.length ? { places: names } : {}),
    title:
      (names?.length ? `[${names.join("・")}] ` : "") +
      "地震情報の取りこぼしの可能性",
    body:
      `直近${limit}件の地震情報に前回確認時点（${prev.updatedAt}）の地震が` +
      `含まれていませんでした。取得できた最古の地震は ${oldest?.time ?? "不明"} 発生分です。` +
      "その間に発生した地震の通知が漏れている可能性があります。公式情報を確認してください。",
    source,
    // What was missed is unknown, so neither quiet nor critical.
    urgency: "normal",
  };
}

const TSUNAMI_GRADES: TsunamiGrade[] = [
  "major-warning",
  "warning",
  "advisory",
  "forecast",
  "cleared",
  "none",
  "unknown",
];
const TSUNAMI_STATES: TsunamiState[] = [
  "active",
  "forecast-only",
  "cleared",
  "cancelled",
  "no-bulletin-in-feed",
  "unknown",
];

/** Severity rank per grade, for escalation wording and urgency. */
function tsunamiGradeRank(grade: TsunamiGrade): number {
  switch (grade) {
    case "major-warning": return 5;
    case "warning": return 4;
    case "advisory": return 3;
    case "forecast": return 2;
    case "cleared": return 1;
    case "none": return 0;
    case "unknown": return 3;
  }
}

/**
 * Display/truncation order: unknown sits above advisory/forecast/
 * cleared so a length-limited sink (Discord) or a capped item list
 * drops cleared/forecast areas before unknown-grade ones, which
 * might be hiding a warning. Major/warning still come first.
 */
function tsunamiDisplayRank(grade: TsunamiGrade): number {
  return grade === "unknown" ? 3.5 : tsunamiGradeRank(grade);
}

function sortTsunamiItems<T extends { grade: TsunamiGrade; areaName: string }>(
  items: T[],
): T[] {
  return [...items].sort(
    (a, b) =>
      tsunamiDisplayRank(b.grade) - tsunamiDisplayRank(a.grade) ||
      a.areaName.localeCompare(b.areaName),
  );
}

function tsunamiGradeLabel(grade: TsunamiGrade): string {
  switch (grade) {
    case "major-warning": return "大津波警報";
    case "warning": return "津波警報";
    case "advisory": return "津波注意報";
    case "forecast": return "津波予報（若干の海面変動）";
    case "cleared": return "解除";
    case "none": return "津波なし";
    case "unknown": return "状態不明";
  }
}

/**
 * Urgency of a tsunami event. 大津波警報/津波警報 are critical and
 * 津波注意報 at least normal, whatever the shaking was. Forecast-only,
 * cleared, cancelled and unknown-grade transitions are normal, never
 * quiet: users who were told to evacuate must reliably learn that it
 * ended or was withdrawn (a quiet tier could be filtered out by a
 * normal-and-above sink), a 取消 leaves the prior state in doubt, and
 * an unrecognized grade must not be silenced. An expired bulletin
 * keeps its grade urgency but is titled/body-marked 期限切れ so it is
 * never presented as current.
 */
function urgencyForTsunami(data: TsunamiData): NotificationUrgency {
  const grades = data.bulletin?.items.map((i) => i.grade) ?? [];
  if (grades.includes("major-warning") || grades.includes("warning")) {
    return "critical";
  }
  return "normal";
}

/**
 * Dedupe key over the meaningful bulletin content (see
 * TsunamiSnapshotEntry). Height/arrival wording is included verbatim
 * so an update from 巨大 to a numeric band, or a revised arrival,
 * re-notifies; report/retrieval times are excluded so polling the
 * same bulletin (or an identical reissue) never does.
 */
function tsunamiSnapshotKey(data: TsunamiData): string {
  const b = data.bulletin;
  const items = [...(b?.items ?? [])]
    .sort((x, y) =>
      `${x.areaCode ?? ""}|${x.areaName}`.localeCompare(
        `${y.areaCode ?? ""}|${y.areaName}`,
      ),
    )
    .map((i) => [
      i.areaCode ?? "",
      i.areaName,
      i.kindCode ?? "",
      i.kindName,
      i.grade,
      i.lastKindCode ?? "",
      i.firstHeight?.arrivalTime ?? "",
      i.firstHeight?.condition ?? "",
      i.maxHeight?.description ?? "",
      i.maxHeight?.condition ?? "",
      i.maxHeight?.valueMeters ?? "",
    ]);
  const canonical = JSON.stringify([
    data.state,
    b?.infoType ?? "",
    [...(b?.eventIds ?? [])].sort(),
    b?.headlineText ?? "",
    // validDateTime is deliberately excluded: an extension-only
    // reissue (same grades/areas/heights, later expiry) is not a
    // change users need re-notified about. The expiry flip itself
    // (expired false -> true) still re-notifies via the next field.
    data.expired === true,
    // Old cleared/cancelled reads expose freshness, but ageing a
    // known resolution is not a new event and must not re-notify.
    data.state !== "cleared" && data.state !== "cancelled" && data.stale === true,
    items,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/** Snapshot entry for freshly fetched tsunami data. */
function snapshotTsunami(data: TsunamiData): TsunamiSnapshotEntry {
  const b = data.bulletin;
  const entry: TsunamiSnapshotEntry = {
    state: data.state,
    key: tsunamiSnapshotKey(data),
    areas: (b?.items ?? []).map((i) => ({
      areaName: i.areaName,
      ...(i.areaCode !== undefined ? { areaCode: i.areaCode } : {}),
      kindName: i.kindName,
      grade: i.grade,
    })),
  };
  if (b?.infoType !== undefined) entry.infoType = b.infoType;
  if (b?.reportDateTime !== undefined) entry.reportDateTime = b.reportDateTime;
  if (b?.validDateTime !== undefined) entry.validDateTime = b.validDateTime;
  if (data.expired !== undefined) entry.expired = data.expired;
  // Derived from the stored areas (not data.hasUnknownGrade, which
  // may describe areas outside an area-filtered subset) so the
  // snapshot always passes parseState's consistency check.
  const hasUnknown = b?.items.some((i) => i.grade === "unknown") || undefined;
  if (hasUnknown !== undefined) entry.hasUnknownGrade = hasUnknown;
  if (data.stale !== undefined) entry.stale = data.stale;
  return entry;
}

/**
 * Shape + consistency check for an injected fetchTsunami Result's
 * data. Core getTsunami guarantees this; a hand-built fetcher that
 * does not is treated as a tsunami source failure (partial cycle),
 * never as "no tsunami" and never as a reason to drop
 * warnings/quakes. A non-通常 (training/test) bulletin is likewise
 * refused here: it must never reach a notification as a real
 * warning. Beyond field types, state must agree with infoType and
 * the item grades (取消 has no items, cleared lists only
 * cleared/none, forecast-only has a forecast and no active/unknown,
 * active has an active grade, unknown has an unknown grade and no
 * active one): a contradictory payload is malformed, because
 * presenting it would either hide a warning or fabricate an
 * all-clear. With an areaFilter the items are a subset, so the
 * global state is checked against globalState/filteredState
 * instead of being re-derived from the subset.
 */
function isTsunamiData(d: unknown): d is TsunamiData {
  if (typeof d !== "object" || d === null || Array.isArray(d)) return false;
  const data = d as Partial<TsunamiData>;
  const isDate = (v: unknown): boolean =>
    typeof v === "string" && Number.isFinite(Date.parse(v));
  const isOptString = (v: unknown): boolean =>
    v === undefined || typeof v === "string";
  const isOptBool = (v: unknown): boolean =>
    v === undefined || typeof v === "boolean";
  if (!TSUNAMI_STATES.includes(data.state as TsunamiState)) return false;
  if (
    !Number.isInteger(data.skippedNonOperational) ||
    (data.skippedNonOperational as number) < 0 ||
    typeof data.feedCoverage !== "object" ||
    data.feedCoverage === null ||
    !Number.isInteger(data.feedCoverage.entriesChecked) ||
    data.feedCoverage.entriesChecked < 0 ||
    (data.feedCoverage.oldestEntryUpdated !== undefined &&
      !isDate(data.feedCoverage.oldestEntryUpdated)) ||
    (data.feedCoverage.newestEntryUpdated !== undefined &&
      !isDate(data.feedCoverage.newestEntryUpdated)) ||
    (data.feedCoverage.oldestEntryUpdated !== undefined &&
      data.feedCoverage.newestEntryUpdated !== undefined &&
      Date.parse(data.feedCoverage.oldestEntryUpdated) >
        Date.parse(data.feedCoverage.newestEntryUpdated)) ||
    !isOptBool(data.expired) ||
    !isOptBool(data.stale) ||
    !isOptBool(data.hasUnknownGrade)
  ) {
    return false;
  }
  if (
    data.globalState !== undefined &&
    data.globalState !== data.state
  ) {
    return false;
  }
  if (
    data.filteredState !== undefined &&
    data.filteredState !== "unknown" &&
    !TSUNAMI_STATES.includes(data.filteredState)
  ) {
    return false;
  }
  const countsOk = (
    counts: Partial<Record<TsunamiGrade, number>> | undefined,
  ): boolean =>
    counts === undefined ||
    (typeof counts === "object" &&
      counts !== null &&
      Object.entries(counts).every(
        ([g, n]) =>
          TSUNAMI_GRADES.includes(g as TsunamiGrade) &&
          Number.isInteger(n) &&
          (n as number) >= 0,
      ));
  if (!countsOk(data.gradeCounts)) return false;
  if (data.areaFilter !== undefined) {
    const af = data.areaFilter;
    if (
      typeof af !== "object" || af === null ||
      typeof af.query !== "string" || af.query === "" ||
      !Array.isArray(af.matchedAreas) ||
      !af.matchedAreas.every(
        (a) =>
          typeof a?.name === "string" && a.name !== "" &&
          isOptString(a?.code),
      ) ||
      (af.state !== undefined &&
        af.state !== "unknown" &&
        !TSUNAMI_STATES.includes(af.state)) ||
      !countsOk(af.gradeCounts) ||
      !isOptBool(af.unresolved) ||
      (af.unresolved === true && af.matchedAreas.length > 0)
    ) {
      return false;
    }
  }
  if (data.state === "no-bulletin-in-feed") {
    return (
      data.bulletin === undefined &&
      data.hasUnknownGrade !== true &&
      (data.areaFilter === undefined ||
        data.areaFilter.unresolved === true)
    );
  }
  const b = data.bulletin;
  if (
    !b ||
    typeof b.title !== "string" || b.title === "" ||
    b.status !== "通常" ||
    !["発表", "取消"].includes(b.infoType) ||
    (b.infoKindVersion !== undefined &&
      b.infoKindVersion !== "1.0_1" &&
      b.infoKindVersion !== "1.1_0") ||
    !Array.isArray(b.eventIds) ||
    b.eventIds.length === 0 ||
    !Array.from(b.eventIds).every(
      (e) => typeof e === "string" && /^\d{14}$/.test(e),
    ) ||
    ("serial" in b && b.serial !== undefined && b.serial !== "") ||
    new Set(b.eventIds).size !== b.eventIds.length ||
    (b.reportDateTime !== undefined && !isDate(b.reportDateTime)) ||
    (b.validDateTime !== undefined && !isDate(b.validDateTime)) ||
    !isOptString(b.headlineText) ||
    !Array.isArray(b.items)
  ) {
    return false;
  }
  const seenAreas = new Set<string>();
  for (const i of b.items) {
    if (
      typeof i?.areaName !== "string" || i.areaName === "" ||
      typeof i?.kindName !== "string" || i.kindName === "" ||
      !isOptString(i?.areaCode) ||
      !isOptString(i?.kindCode) ||
      !isOptString(i?.lastKindName) ||
      !isOptString(i?.lastKindCode) ||
      !TSUNAMI_GRADES.includes(i?.grade)
    ) {
      return false;
    }
    const key = (i.areaCode ?? "") + "\0" + i.areaName;
    if (seenAreas.has(key)) return false;
    seenAreas.add(key);
    if (
      i.cities !== undefined &&
      (!Array.isArray(i.cities) ||
        !i.cities.every(
          (c) =>
            typeof c?.name === "string" && c.name !== "" &&
            isOptString(c?.code),
        ))
    ) {
      return false;
    }
    const fh = i.firstHeight;
    if (
      fh !== undefined &&
      (typeof fh !== "object" || fh === null ||
        (fh.arrivalTime !== undefined && !isDate(fh.arrivalTime)) ||
        !isOptString(fh.condition) ||
        !isOptString(fh.revise))
    ) {
      return false;
    }
    const mh = i.maxHeight;
    if (
      mh !== undefined &&
      (typeof mh !== "object" || mh === null ||
        (mh.valueMeters !== undefined &&
          (typeof mh.valueMeters !== "number" ||
            !Number.isFinite(mh.valueMeters) ||
            mh.valueMeters < 0)) ||
        !isOptString(mh.description) ||
        !isOptString(mh.condition) ||
        !isOptString(mh.revise) ||
        // Qualitative heights must not carry a numeric value.
        (mh.valueMeters !== undefined &&
          (mh.condition === "不明" ||
            mh.description === "巨大" ||
            mh.description === "高い")))
    ) {
      return false;
    }
  }
  const grades = b.items.map((i) => i.grade);
  const has = (g: TsunamiGrade): boolean => grades.includes(g);
  const hasActive = has("major-warning") || has("warning") || has("advisory");
  const hasUnknown = has("unknown");
  if (data.areaFilter === undefined) {
    if (
      data.hasUnknownGrade !== undefined &&
      data.hasUnknownGrade !== hasUnknown
    ) {
      return false;
    }
    if (data.gradeCounts !== undefined) {
      const sum = Object.values(data.gradeCounts).reduce(
        (a, n) => a + (n ?? 0),
        0,
      );
      if (sum !== b.items.length) return false;
      for (const g of TSUNAMI_GRADES) {
        if ((data.gradeCounts[g] ?? 0) !== grades.filter((x) => x === g).length) {
          return false;
        }
      }
    }
    switch (data.state) {
      case "cancelled":
        return b.infoType === "取消" && b.items.length === 0;
      case "active":
        return b.infoType !== "取消" && hasActive;
      case "forecast-only":
        return (
          b.infoType !== "取消" && has("forecast") && !hasActive && !hasUnknown
        );
      case "cleared":
        return (
          b.infoType !== "取消" &&
          b.items.length > 0 &&
          grades.every((g) => g === "cleared" || g === "none")
        );
      case "unknown":
        return b.infoType !== "取消" && hasUnknown && !hasActive;
      default:
        return false;
    }
  }
  // Area-filtered: items are a subset of the bulletin. The subset
  // state must agree with the subset grades; the global state is
  // trusted only as far as globalState === state (checked above).
  if (data.state === "cancelled") {
    return (
      b.infoType === "取消" &&
      b.items.length === 0 &&
      data.areaFilter.unresolved === true
    );
  }
  if (b.infoType === "取消" || b.items.length === 0) return false;
  if (data.filteredState !== undefined && data.filteredState !== "unknown") {
    const subset = hasActive
      ? "active"
      : hasUnknown
        ? "unknown"
        : has("forecast")
          ? "forecast-only"
          : "cleared";
    if (data.filteredState !== subset) return false;
  }
  return true;
}

function tsunamiEvent(
data: TsunamiData,
source: SourceInfo,
prevState: TsunamiState | undefined,
places?: RegisteredPlace[],
prevAreas?: TsunamiSnapshotEntry["areas"],
unorderedPrevious = false,
clearanceUnconfirmed = false,
): WatchEvent {
const b = data.bulletin;
const allItems = b?.items ?? [];
// A timed warning can re-establish the baseline, but an untimed
// predecessor does not establish that any lowering is current.
const items = sortTsunamiItems(unorderedPrevious
  ? allItems.filter((i) => i.grade !== "cleared" && i.grade !== "none" && i.grade !== "forecast")
  : allItems);
const names = places?.map((place) => place.name);
const prefix = names?.length? `[${names.join("・")}] `: "";
const expiredPrefix = data.expired ? "【期限切れ】" : "";
const unknownItems = items.filter((i) => i.grade === "unknown");
const hasUnknown = data.hasUnknownGrade?? unknownItems.length > 0;
const maxRank = Math.max(
0,
...items
.filter((i) => i.grade!== "unknown")
.map((i) => tsunamiGradeRank(i.grade)),
);
const topItems = items.filter(
(i) => i.grade!== "unknown" && tsunamiGradeRank(i.grade) === maxRank,
);
const topGrade = topItems[0]?.grade;
// Titles stay bounded (Discord): list a few areas, summarize rest.
const areaList = (list: typeof items): string => {
const shown = list.slice(0, 5).map((i) => i.areaName).join("、");
return list.length > 5? shown + "、他" + (list.length - 5) + "件": shown;
};

let title: string;
const lead: string[] = [];
if (data.state === "cancelled") {
// 取消 withdraws the prior bulletin; it is NOT a 解除 (all-clear)
// and must never be worded as one.
title = "取消: 津波警報・注意報・予報の発表が取り消されました";
lead.push(
"気象庁が津波警報・注意報・予報の発表を取り消しました（取消）。" +
"これは解除（警報・注意報の終了）ではありません。取り消し前の" +
"状態がどうなるかはこの電文では分からないため、気象庁・自治体の" +
"公式情報を確認してください。",
);
} else if (data.state === "cleared") {
title = "解除: 津波警報・注意報（" + areaList(items) + "）";
lead.push(
"津波警報・注意報が解除されました（解除電文を確認）。" +
"対象予報区ごとの区分は下記のとおりです。",
);
} else if (data.state === "forecast-only") {
title =
prevState === "active"
? "津波警報・注意報から津波予報に切り替え: " + areaList(items)
: "津波予報（若干の海面変動）: " + areaList(items);
lead.push(
prevState === "active"
? "津波警報・注意報は解除され、津波予報（若干の海面変動）に" +
"切り替えられました。若干の海面変動が予想されるため、" +
"海の中や海岸付近では注意してください。"
: "津波予報（若干の海面変動）が発表されています。海の中や" +
"海岸付近では注意してください。",
);
} else if (data.state === "unknown" || topGrade === undefined) {
title = "津波情報（状態不明）: " + (areaList(items) || "対象予報区不明");
lead.push(
"津波警報・注意報・予報の電文を取得しましたが、一部または全部の" +
"予報区の区分を判定できませんでした。不明であり、津波なし・" +
"安全・解除という意味ではありません。判定できた予報区が" +
"解除・津波予報でも、全体を解除とは断定しません。" +
"気象庁・自治体の公式情報を確認してください。",
);
} else {
title =
tsunamiGradeLabel(topGrade) + ": " + areaList(topItems) +
(hasUnknown? "（区分不明の予報区あり）": "");
lead.push(
topGrade === "major-warning" || topGrade === "warning"
? tsunamiGradeLabel(topGrade) + "が発表されています。" +
"沿岸部や川沿いにいる人は、ただちに高台や避難ビルなど" +
"安全な場所へ避難してください。"
: tsunamiGradeLabel(topGrade) + "が発表されています。" +
"海の中にいる人はただちに海から上がって、海岸から" +
"離れてください。",
);
}
if (hasUnknown && data.state === "active") {
lead.push(
"区分不明の予報区があります（" +
(unknownItems.length > 0
? unknownItems
.map((i) => i.areaName + "（公式区分: " + i.kindName + "）")
.join("、")
: "対象予報区は電文で確認してください") +
"）。不明な予報区については津波なし・安全とは言えません。" +
"公式情報を確認してください。",
);
}
// Per-area transitions against the previous snapshot, so a
// downgrade / partial release / shrinking target area is visible
// in the wording instead of reading as a fresh issuance.
if (prevAreas && prevAreas.length > 0 && data.state!== "cancelled") {
const prevByKey = new Map(
prevAreas.map((a) => [(a.areaCode?? "") + "\0" + a.areaName, a]),
);
const nowKeys = new Set(
items.map((i) => (i.areaCode?? "") + "\0" + i.areaName),
);
const escalated: string[] = [];
const downgraded: string[] = [];
for (const i of items) {
const prev = prevByKey.get((i.areaCode?? "") + "\0" + i.areaName);
if (!prev || prev.grade === "unknown" || i.grade === "unknown") continue;
const label =
i.areaName + "（" + tsunamiGradeLabel(prev.grade) + "→" +
tsunamiGradeLabel(i.grade) + "）";
if (tsunamiGradeRank(i.grade) > tsunamiGradeRank(prev.grade)) {
escalated.push(label);
} else if (tsunamiGradeRank(i.grade) < tsunamiGradeRank(prev.grade)) {
downgraded.push(label);
}
}
const removed = prevAreas.filter(
(a) =>!nowKeys.has((a.areaCode?? "") + "\0" + a.areaName),
);
const summarize = (list: string[]): string =>
list.length > 8
? list.slice(0, 8).join("、") + "、他" + (list.length - 8) + "件"
: list.join("、");
if (escalated.length > 0) {
lead.push("引き上げ: " + summarize(escalated) + "。");
}
if (downgraded.length > 0) {
lead.push(
"引き下げ・一部解除: " + summarize(downgraded) +
"。引き下げられた予報区以外では、発表中の区分に従って" +
"ください。",
);
}
if (removed.length > 0) {
lead.push(
"対象縮小: 前回対象だった " +
summarize(
removed.map(
(a) => a.areaName + "（前回: " + tsunamiGradeLabel(a.grade) + "）",
),
) +
" は今回の電文に載っていません。載っていないことは解除の" +
"証明ではないため、公式情報を確認してください。",
);
}
}
if (data.expired) {
lead.push(
"この電文の有効期限（" + (b?.validDateTime?? "不明") +
"）は過ぎています。現在の状態とは限らないため、最新の公式情報を" +
"確認してください。",
);
}
if (data.stale) {
lead.push(
"この電文の発表時刻は24時間以上前です。配信の遅延・" +
"停止の可能性があるため、現在の状態とは限らないものとして" +
"最新の公式情報を確認してください。",
);
}
if (unorderedPrevious && (items.length < allItems.length || b?.headlineText)) {
lead.push(
"前回の発表時刻が不明なため、解除・津波なし・予報の区分や見出しを表示していません。" +
(items.length < allItems.length
  ? (allItems.length - items.length) + "件を省略。省略した予報区の状況は不明です。"
  : "") +
"最新の公式情報を確認してください。",
);
} else if (b?.headlineText && !clearanceUnconfirmed) {
lead.push("見出し: " + b.headlineText);
}
if (clearanceUnconfirmed) {
lead.push("確認できない新しい電文があったため、解除と見出しは確認できません。最新の公式情報を確認してください。");
}

const MAX_ITEM_LINES = 25;
const shownItems = items.slice(0, MAX_ITEM_LINES);
const omittedItems = items.slice(MAX_ITEM_LINES);
if (omittedItems.length > 0) {
const omittedByGrade = new Map<string, number>();
for (const i of omittedItems) {
const label = tsunamiGradeLabel(i.grade);
omittedByGrade.set(label, (omittedByGrade.get(label)?? 0) + 1);
}
lead.push(
(unorderedPrevious ? "表示対象の予報区は全" : "対象予報区は全") +
items.length + "件です。本文には深刻度順に" +
shownItems.length + "件を表示し、他" + omittedItems.length +
"件を省略しています（省略区分: " +
[...omittedByGrade.entries()]
.map(([label, n]) => label + " " + n + "件")
.join("、") +
"）。省略された予報区も含め、公式情報を確認してください。",
);
}

const itemLines = shownItems.map((i) => {
const parts = ["- " + i.areaName + ": " + i.kindName];
if (i.grade === "unknown") {
parts.push("区分不明（公式区分を判定できません。不明は安全ではありません）");
}
const mh = i.maxHeight;
if (mh?.description) {
// Official wording verbatim: 10 alone cannot distinguish １０ｍ from １０ｍ超.
parts.push("予想高さ: " + mh.description + "（公式表現）");
} else if (mh?.valueMeters !== undefined) {
parts.push("予想高さ: 不明（公式表現の記載なし）");
} else if (data.state === "active" || data.state === "forecast-only") {
parts.push("予想高さ: 電文に記載なし（不明）");
}
const fh = i.firstHeight;
if (fh?.arrivalTime) {
parts.push(
"第一波到達予想: " + fh.arrivalTime +
"（予報区内で最も早い第一波の到達予想時刻。場所により" +
"遅れる場合があります）",
);
} else if (fh?.condition) {
// Qualitative arrival wording verbatim, never converted to a time.
parts.push(
"第一波到達予想: " + fh.condition + "（公式表現。予報区内最速の" +
"目安であり、場所により遅れる場合があります）",
);
}
return parts.join(" / ");
});

const body = [
...lead,
...itemLines,
...(omittedItems.length > 0
? ["他" + omittedItems.length + "件の予報区を省略しています（上記の省略区分参照）"]
: []),
...(names?.length
? [
"（対象沿岸と登録地点の対応はこの情報では判定できないため、" +
"登録地点で絞り込まず通知しています）",
]
: []),
"発表時刻: " + (b?.reportDateTime?? "不明") + " / 取得時刻: " + source.retrievedAt,
].join("\n");
return {
kind: "tsunami",
key: "tsunami|" + tsunamiSnapshotKey(data),
...(names?.length? { places: names}: {}),
title: prefix + expiredPrefix + title,
body,
source,
occurredAt: b?.reportDateTime,
urgency: urgencyForTsunami(data),
};
}

type TsunamiBulletinItem = NonNullable<TsunamiData["bulletin"]>["items"][number];

/** One per-area row, shared by the whole event and its split parts. */
function tsunamiItemLine(i: TsunamiBulletinItem, state: TsunamiState): string {
  const parts = ["- " + i.areaName + ": " + i.kindName];
  if (i.grade === "unknown") {
    parts.push("区分不明（公式区分を判定できません。不明は安全ではありません）");
  }
  const mh = i.maxHeight;
  if (mh?.description) {
    parts.push("予想高さ: " + mh.description + "（公式表現）");
  } else if (mh?.valueMeters !== undefined) {
    parts.push("予想高さ: 不明（公式表現の記載なし）");
  } else if (state === "active" || state === "forecast-only") {
    parts.push("予想高さ: 電文に記載なし（不明）");
  }
  const fh = i.firstHeight;
  if (fh?.arrivalTime) {
    parts.push(
      "第一波到達予想: " + fh.arrivalTime +
      "（予報区内で最も早い第一波の到達予想時刻。場所により" +
      "遅れる場合があります）",
    );
  } else if (fh?.condition) {
    parts.push(
      "第一波到達予想: " + fh.condition + "（公式表現。予報区内最速の" +
      "目安であり、場所により遅れる場合があります）",
    );
  }
  return parts.join(" / ");
}

const MAX_SPLIT_TITLE_LENGTH = 1000;
const MAX_SPLIT_BODY_LENGTH = 20000;

/**
 * B2 slice 8b: split a mixed tsunami bulletin into an issued part
 * (major-warning / warning / advisory / unknown areas at their
 * current grade, escalation lines, no headline, no downgrade
 * wording) and a downgrade remainder (forecast / cleared / none
 * areas, downgrade and target-shrink lines, the original
 * headline). Generated structurally from the bulletin items at
 * queue time; the saved whole body is never cut apart. Returns
 * undefined -- whole-entry hold as before -- for forecast-only /
 * cleared / cancelled bulletins, when either side would be
 * empty, or when a generated part fails self-validation.
 * Both parts carry the whole event's key, urgency, occurredAt,
 * places, and source.
 */
function tsunamiSplitEvents(
  data: TsunamiData,
  source: SourceInfo,
  places: RegisteredPlace[] | undefined,
  prevAreas: TsunamiSnapshotEntry["areas"] | undefined,
  fullEvent: WatchEvent,
): { issuedPartEvent: WatchEvent; downgradeRemainderEvent: WatchEvent } | undefined {
  if (data.state !== "active" && data.state !== "unknown") return undefined;
  const b = data.bulletin;
  if (!b || fullEvent.kind !== "tsunami") return undefined;
  if (fullEvent.key !== "tsunami|" + tsunamiSnapshotKey(data)) return undefined;
  const names = places?.map((place) => place.name);
  const fullNames = fullEvent.places;
  if (JSON.stringify(names ?? null) !== JSON.stringify(fullNames ?? null)) {
    return undefined;
  }
  if (
    source.name !== fullEvent.source.name ||
    source.url !== fullEvent.source.url ||
    source.retrievedAt !== fullEvent.source.retrievedAt ||
    source.publishedAt !== fullEvent.source.publishedAt
  ) {
    return undefined;
  }
  const items = sortTsunamiItems(b.items);
  const issuedItems = items.filter((i) =>
    i.grade === "major-warning" || i.grade === "warning" ||
    i.grade === "advisory" || i.grade === "unknown");
  const remainderItems = items.filter((i) =>
    i.grade === "forecast" || i.grade === "cleared" || i.grade === "none");
  if (issuedItems.length === 0) return undefined;
  const prevByKey = new Map(
    (prevAreas ?? []).map((a) => [(a.areaCode ?? "") + "\0" + a.areaName, a]),
  );
  const nowKeys = new Set(
    items.map((i) => (i.areaCode ?? "") + "\0" + i.areaName),
  );
  const escalated: string[] = [];
  const downgraded: string[] = [];
  for (const i of items) {
    const prev = prevByKey.get((i.areaCode ?? "") + "\0" + i.areaName);
    if (!prev || prev.grade === "unknown" || i.grade === "unknown") continue;
    const label =
      i.areaName + "（" + tsunamiGradeLabel(prev.grade) + "→" +
      tsunamiGradeLabel(i.grade) + "）";
    if (tsunamiGradeRank(i.grade) > tsunamiGradeRank(prev.grade)) {
      if (issuedItems.includes(i)) escalated.push(label);
    } else if (tsunamiGradeRank(i.grade) < tsunamiGradeRank(prev.grade)) {
      downgraded.push(label);
    }
  }
  const removed = (prevAreas ?? []).filter(
    (a) => !nowKeys.has((a.areaCode ?? "") + "\0" + a.areaName),
  );
  if (remainderItems.length === 0 && downgraded.length === 0 &&
      removed.length === 0) {
    return undefined;
  }
  const prefix = fullNames?.length ? `[${fullNames.join("・")}] ` : "";
  const expiredPrefix = data.expired ? "【期限切れ】" : "";
  const areaList = (list: TsunamiBulletinItem[]): string => {
    const shown = list.slice(0, 5).map((i) => i.areaName).join("、");
    return list.length > 5 ? shown + "、他" + (list.length - 5) + "件" : shown;
  };
  const summarize = (list: string[]): string =>
    list.length > 8
      ? list.slice(0, 8).join("、") + "、他" + (list.length - 8) + "件"
      : list.join("、");
  const itemBlock = (list: TsunamiBulletinItem[]): string[] => {
    const omitted = list.slice(25);
    const byGrade = new Map<string, number>();
    for (const i of omitted) {
      const label = tsunamiGradeLabel(i.grade);
      byGrade.set(label, (byGrade.get(label) ?? 0) + 1);
    }
    return [
      ...(omitted.length > 0
        ? ["対象予報区は全" + list.length + "件です。本文には深刻度順に25件を" +
           "表示し、他" + omitted.length + "件を省略しています（省略区分: " +
           [...byGrade.entries()]
             .map(([label, n]) => label + " " + n + "件").join("、") +
           "）。省略された予報区も含め、公式情報を確認してください。"]
        : []),
      ...list.slice(0, 25).map((i) => tsunamiItemLine(i, data.state)),
      ...(omitted.length > 0
        ? ["他" + omitted.length + "件の予報区を省略しています（上記の省略区分参照）"]
        : []),
    ];
  };
  const placesNote = fullNames?.length
    ? ["（対象沿岸と登録地点の対応はこの情報では判定できないため、" +
       "登録地点で絞り込まず通知しています）"]
    : [];
  const timesLine =
    "発表時刻: " + (b.reportDateTime ?? "不明") + " / 取得時刻: " + source.retrievedAt;
  const freshness: string[] = [];
  if (data.expired) {
    freshness.push(
      "この電文の有効期限（" + (b.validDateTime ?? "不明") +
      "）は過ぎています。現在の状態とは限らないため、最新の公式情報を" +
      "確認してください。",
    );
  }
  if (data.stale) {
    freshness.push(
      "この電文の発表時刻は24時間以上前です。配信の遅延・" +
      "停止の可能性があるため、現在の状態とは限らないものとして" +
      "最新の公式情報を確認してください。",
    );
  }
  const partBase = {
    kind: "tsunami" as const,
    key: fullEvent.key,
    ...(fullNames?.length ? { places: fullNames } : {}),
    source: fullEvent.source,
    ...(fullEvent.occurredAt !== undefined
      ? { occurredAt: fullEvent.occurredAt } : {}),
    ...(fullEvent.locale !== undefined ? { locale: fullEvent.locale } : {}),
    ...(fullEvent.urgency !== undefined ? { urgency: fullEvent.urgency } : {}),
  };

  const unknownItems = issuedItems.filter((i) => i.grade === "unknown");
  const maxRank = Math.max(
    0,
    ...issuedItems.filter((i) => i.grade !== "unknown")
      .map((i) => tsunamiGradeRank(i.grade)),
  );
  const topItems = issuedItems.filter(
    (i) => i.grade !== "unknown" && tsunamiGradeRank(i.grade) === maxRank,
  );
  const topGrade = topItems[0]?.grade;
  const issuedLead: string[] = [
    "これは遅延再送です。元の津波電文のうち、発表・継続中の" +
    "予報区のみを先に送っています。現在の状態は未確認です。",
  ];
  if (topGrade === "major-warning" || topGrade === "warning") {
    issuedLead.push(
      tsunamiGradeLabel(topGrade) + "が発表されています。" +
      "沿岸部や川沿いにいる人は、ただちに高台や避難ビルなど" +
      "安全な場所へ避難してください。",
    );
  } else if (topGrade === "advisory") {
    issuedLead.push(
      tsunamiGradeLabel(topGrade) + "が発表されています。" +
      "海の中にいる人はただちに海から上がって、海岸から" +
      "離れてください。",
    );
  } else {
    issuedLead.push(
      "予報区の区分を判定できませんでした。不明であり、津波なし・" +
      "安全という意味ではありません。気象庁・自治体の公式情報を" +
      "確認してください。",
    );
  }
  if (unknownItems.length > 0 && topGrade !== undefined) {
    issuedLead.push(
      "区分不明の予報区があります（" +
      unknownItems
        .map((i) => i.areaName + "（公式区分: " + i.kindName + "）").join("、") +
      "）。不明な予報区については津波なし・安全とは言えません。" +
      "公式情報を確認してください。",
    );
  }
  if (escalated.length > 0) {
    issuedLead.push("引き上げ: " + summarize(escalated) + "。");
  }
  const issuedPartEvent: WatchEvent = {
    ...partBase,
    title:
      prefix + "【遅延再送・現在不明】" + expiredPrefix +
      (topGrade === undefined
        ? "津波情報（状態不明）: " + areaList(issuedItems)
        : tsunamiGradeLabel(topGrade) + ": " + areaList(topItems) +
          (unknownItems.length > 0 ? "（区分不明の予報区あり）" : "")) +
      "（発表・継続中の予報区のみ）",
    body: [
      ...issuedLead,
      ...freshness,
      ...itemBlock(issuedItems),
      ...placesNote,
      timesLine,
      "引き下げ・一部解除があるかどうかは含めていないため、" +
      "現在の状態は未確認です。公式情報を確認してください。",
    ].join("\n"),
  };

  const remainderNames = [
    ...new Set([
      ...remainderItems.map((i) => i.areaName),
      ...downgraded.map((label) => label.slice(0, label.indexOf("（"))),
      ...removed.map((a) => a.areaName),
    ]),
  ];
  const remainderLead: string[] = [
    "これは遅延再送の残りです。元の津波電文にあった" +
    "引き下げ・一部解除・対象縮小と、津波予報・解除・津波なしの" +
    "予報区を送っています。全体の解除ではありません。" +
    "発表・継続中の予報区が残っている場合があるため、" +
    "公式情報を確認してください。",
  ];
  if (downgraded.length > 0) {
    remainderLead.push(
      "引き下げ・一部解除: " + summarize(downgraded) +
      "。引き下げられた予報区以外では、発表中の区分に従って" +
      "ください。",
    );
  }
  if (removed.length > 0) {
    remainderLead.push(
      "対象縮小: 前回対象だった " +
      summarize(removed.map(
        (a) => a.areaName + "（前回: " + tsunamiGradeLabel(a.grade) + "）",
      )) +
      " は今回の電文に載っていません。載っていないことは解除の" +
      "証明ではないため、公式情報を確認してください。",
    );
  }
  if (b.headlineText) {
    remainderLead.push("元電文の見出し: " + b.headlineText);
  }
  const downgradeRemainderEvent: WatchEvent = {
    ...partBase,
    title:
      prefix + "【遅延再送】" + expiredPrefix +
      "引き下げ・一部解除の残り（全体の解除ではない）: " +
      remainderNames.slice(0, 5).join("、") +
      (remainderNames.length > 5
        ? "、他" + (remainderNames.length - 5) + "件" : ""),
    body: [
      ...remainderLead,
      ...freshness,
      ...itemBlock(remainderItems),
      ...placesNote,
      timesLine,
    ].join("\n"),
  };
  // Self-validation: a part that would not pass load-time
  // validation is never queued; the whole entry stays held.
  if (
    !isValidSplitPart(issuedPartEvent, fullEvent, "issued") ||
    !isValidSplitPart(downgradeRemainderEvent, fullEvent, "remainder")
  ) {
    return undefined;
  }
  return { issuedPartEvent, downgradeRemainderEvent };
}

/**
 * This is one nationwide stream, not a sequence per earthquake:
 * EventIDs may change or overlap. Compare JMA ReportDateTime by
 * instant, never retrieval order, URLs or event ID lexicography.
 * A tied report cannot establish correction order. Compare it with
 * the previous poll's clock-derived flags so that ageing or expiry
 * alone remains observable without treating it as a contradiction.
 */
function tsunamiOrderError(
  prev: WatchState | null,
  data: TsunamiData,
): string | undefined {
  const last = prev?.tsunami;
  if (!last || last.state === "no-bulletin-in-feed" ||
      data.state === "no-bulletin-in-feed") return;
  const before = Date.parse(last.reportDateTime ?? "");
  const after = Date.parse(data.bulletin?.reportDateTime ?? "");
  if (!Number.isFinite(after)) {
    return "missing or invalid tsunami ReportDateTime; cannot establish order";
  }
  // Legacy snapshots may lack a report time. A new, unexpired and
  // non-stale warning or explicit unknown bulletin may establish a
  // timed baseline, but a release, downgrade to forecast or
  // cancellation cannot supersede an unorderable previous bulletin.
  if (!Number.isFinite(before)) {
    if ((data.state === "active" || data.state === "unknown") &&
        !data.expired && !data.stale) return;
    return "previous tsunami ReportDateTime missing or invalid; cannot establish order";
  }
  if (after < before) return "tsunami ReportDateTime predates the last accepted bulletin";
  if (after === before && tsunamiSnapshotKey({
    ...data, expired: last.expired, stale: last.stale,
  }) !== last.key) {
    return "conflicting tsunami bulletins at the same ReportDateTime";
  }
}

/**
 * Tsunami-only diff. Baseline (first run, legacy state without a
 * tsunami snapshot, or an unbaselined flag) is silent unless
 * notifyInitial, and then only for a bulletin that says something
 * is in force / withdrawn / unknown -- a cleared or absent bulletin
 * at startup is not an event. After a baseline, any meaningful
 * content change notifies once (new bulletin, escalation,
 * downgrade, forecast-only switch, cleared, cancelled, expiry),
 * except no-bulletin-in-feed, which never notifies: absence from
 * the feed window is not an all-clear.
 */
function diffTsunami(
  prev: WatchState | null,
  data: TsunamiData,
  source: SourceInfo,
  options: {
    notifyInitial?: boolean;
    baseline?: boolean;
    places?: RegisteredPlace[];
    clearanceUnconfirmed?: boolean;
  } = {},
): WatchEvent[] {
  // Direct diffState callers do not go through pollOnce's source checks.
  if (tsunamiOrderError(prev, data)) return [];
  const last = prev?.tsunami;
  if (options.clearanceUnconfirmed && tsunamiMayAssertClear(last?.areas, data)) return [];
  const unorderedPrevious = last !== undefined && last.state !== "no-bulletin-in-feed" &&
    !Number.isFinite(Date.parse(last.reportDateTime ?? ""));
  const baseline =
    prev === null ||
    options.baseline === true ||
    prev.tsunami === undefined ||
    prev.baselined?.tsunami === false;
  if (baseline) {
    if (!options.notifyInitial) return [];
    if (data.state === "no-bulletin-in-feed" || data.state === "cleared") {
      return [];
    }
    return [tsunamiEvent(data, source, undefined, options.places, undefined,
      unorderedPrevious, options.clearanceUnconfirmed)];
  }
  if (last!.key === tsunamiSnapshotKey(data)) return [];
  if (data.state === "no-bulletin-in-feed") return [];
  return [
    tsunamiEvent(data, source, unorderedPrevious ? undefined : last!.state, options.places,
      unorderedPrevious ? undefined : last!.areas, unorderedPrevious,
      options.clearanceUnconfirmed),
  ];
}

const TYPHOONS_STATES: TyphoonsState[] = [
  "bulletins-in-feed",
  "cancelled",
  "unverified",
  "no-bulletin-in-feed",
];

/**
 * Identity of one tropical cyclone across bulletins: the TC number
 * (eventId) when present, else the printed typhoon number, else the
 * name. A bulletin carrying none of these cannot be deduped
 * reliably; it keys by report time + serial so it is stored, but
 * diffTyphoons never notifies it as "new" (a fresh key every
 * issuance would flood) -- see isIdentifiableTyphoon.
 */
function typhoonKey(t: {
  eventId?: string;
  number?: string;
  name?: string;
  nameKana?: string;
  reportDateTime?: string;
  serial?: string;
}): string {
  if (t.eventId) return `tc:${t.eventId}`;
  if (t.number) return `number:${t.number}`;
  if (t.name) return `name:${t.name}`;
  if (t.nameKana) return `name-kana:${t.nameKana}`;
  return `unidentified:${t.reportDateTime ?? ""}:${t.serial ?? ""}`;
}

function isIdentifiableTyphoon(t: {
  eventId?: string;
  number?: string;
  name?: string;
  nameKana?: string;
}): boolean {
  return Boolean(t.eventId || t.number || t.name || t.nameKana);
}

const TYPHOON_ORDER_WINDOW_MS = 6 * 60 * 60 * 1000;

function typhoonPublishedAt(value: string | undefined): number | undefined {
  if (value === undefined || !ISO_DATETIME_RE.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Stable notification facts, excluding retrieval time and configured places. */
function typhoonBulletinProof(b: TyphoonBulletin): string {
  const a = b.analysis;
  return createHash("sha256").update(JSON.stringify([
    typhoonKey(b), b.serial, b.infoType, b.ended, b.name, b.nameKana, b.number, b.remark,
    a?.cycloneClass, a?.sizeClass, a?.intensityClass, a?.location,
    a?.center?.lat, a?.center?.lon, a?.movementDirection, a?.movementDirectionCondition,
    a?.movementSpeedKmh, a?.movementSpeedCondition,
    a?.centralPressureHpa, a?.maxWindSpeedMs, a?.maxGustSpeedMs,
  ])).digest("hex");
}

function typhoonNotRegressed(
  b: TyphoonBulletin,
  before: TyphoonSnapshotEntry | undefined,
): boolean {
  const nowAt = typhoonPublishedAt(b.reportDateTime);
  if (nowAt === undefined || b.stale) return false;
  const previousAt = typhoonPublishedAt(before?.reportDateTime);
  return previousAt === undefined || nowAt > previousAt ||
    (nowAt === previousAt && before?.bulletinProof === typhoonBulletinProof(b));
}

/** Snapshot record for freshly fetched typhoon data. */
function snapshotTyphoons(
  data: TyphoonsData,
): Record<string, TyphoonSnapshotEntry> {
  const record: Record<string, TyphoonSnapshotEntry> = {};
  for (const b of data.typhoons) {
    const a = b.analysis;
    const entry: TyphoonSnapshotEntry = {
      ended: b.ended,
      bulletinProof: typhoonBulletinProof(b),
    };
    if (b.eventId !== undefined) entry.eventId = b.eventId;
    if (b.number !== undefined) entry.number = b.number;
    if (b.name !== undefined) entry.name = b.name;
    if (b.nameKana !== undefined) entry.nameKana = b.nameKana;
    if (b.stale !== undefined) entry.stale = b.stale;
    if (b.reportDateTime !== undefined) {
      entry.reportDateTime = b.reportDateTime;
    }
    if (b.serial !== undefined) entry.serial = b.serial;
    if (b.remark !== undefined) entry.remark = b.remark;
    if (a?.cycloneClass !== undefined) entry.cycloneClass = a.cycloneClass;
    if (a?.sizeClass !== undefined) entry.sizeClass = a.sizeClass;
    if (a?.intensityClass !== undefined) {
      entry.intensityClass = a.intensityClass;
    }
    if (a?.location !== undefined) entry.location = a.location;
    if (a?.centralPressureHpa !== undefined) {
      entry.centralPressureHpa = a.centralPressureHpa;
    }
    if (a?.maxWindSpeedMs !== undefined) {
      entry.maxWindSpeedMs = a.maxWindSpeedMs;
    }
    record[typhoonKey(entry)] = entry;
  }
  // Stale summaries keep a cyclone known across a feed gap so its
  // next fresh bulletin diffs instead of re-notifying as new. They
  // never overwrite a fresh entry for the same cyclone.
  for (const s of data.staleBulletins) {
    const entry: TyphoonSnapshotEntry = { ended: s.ended, stale: true };
    if (s.eventId !== undefined) entry.eventId = s.eventId;
    if (s.number !== undefined) entry.number = s.number;
    if (s.reportDateTime !== undefined) {
      entry.reportDateTime = s.reportDateTime;
    }
    const key = typhoonKey(entry);
    if (!(key in record)) record[key] = entry;
  }
  return record;
}

/**
 * Shape + consistency check for typhoon data handed to diffState.
 * Core getTyphoons guarantees this; a hand-built payload that does
 * not is refused loudly (diffState has no Result channel), never
 * read as "no typhoon". A non-通常 (training/test) bulletin is
 * refused: it must never reach a notification as a real typhoon.
 * Counts must agree with the bulletin list, and the feed state
 * must agree with what is actually in the list.
 */
function validTyphoonOrderExclusion(value: unknown, persisted = false): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const x = value as Record<string, unknown>;
  return (x.reason === "cancelled" || x.reason === "conflict") &&
    typeof x.reportDateTime === "string" && typhoonPublishedAt(x.reportDateTime) !== undefined &&
    (x.eventId === undefined ||
      (typeof x.eventId === "string" && (persisted
        ? x.eventId.length > 0 && !CONTROL_CHARS.test(x.eventId)
        : /^TC\d{4}$/u.test(x.eventId)))) &&
    Array.isArray(x.sourceUrls) && x.sourceUrls.length > 0 && x.sourceUrls.every((value) => {
      if (typeof value !== "string") return false;
      try {
        const u = new URL(value);
        return u.protocol === "https:" && !u.username && !u.password;
      } catch { return false; }
    });
}

function isTyphoonsData(d: unknown): d is TyphoonsData {
  if (typeof d !== "object" || d === null || Array.isArray(d)) return false;
  const data = d as Partial<TyphoonsData>;
  const isDate = (v: unknown): boolean =>
    typeof v === "string" && Number.isFinite(Date.parse(v));
  const isOptString = (v: unknown): boolean =>
    v === undefined || typeof v === "string";
  const isOptBool = (v: unknown): boolean =>
    v === undefined || typeof v === "boolean";
  const isCount = (v: unknown): boolean =>
    Number.isInteger(v) && (v as number) >= 0;
  if (
    !TYPHOONS_STATES.includes(data.state as TyphoonsState) ||
    !Array.isArray(data.typhoons) ||
    !Array.isArray(data.staleBulletins) ||
    !isCount(data.activeCount) ||
    !isCount(data.endedCount) ||
    !isCount(data.cancelledCount) ||
    (data.orderExclusions !== undefined &&
      (!Array.isArray(data.orderExclusions) || !data.orderExclusions.every((entry) => validTyphoonOrderExclusion(entry)))) ||
    !isCount(data.skippedNonOperational) ||
    !isOptBool(data.stale) ||
    typeof data.feedCoverage !== "object" ||
    data.feedCoverage === null ||
    !isCount(data.feedCoverage.entriesChecked) ||
    !isCount(data.feedCoverage.bulletinsFetched) ||
    !Array.isArray(data.feedCoverage.uncheckedSlots) ||
    !data.feedCoverage.uncheckedSlots.every(
      (s) => typeof s === "string",
    ) ||
    (data.feedCoverage.orderingGapSlots !== undefined &&
      (!Array.isArray(data.feedCoverage.orderingGapSlots) ||
        !data.feedCoverage.orderingGapSlots.every((s) =>
          /^VPTW6[0-5]$/.test(s) && data.feedCoverage!.uncheckedSlots.includes(s))))
  ) {
    return false;
  }
  const ended = data.typhoons.filter(
    (t) => (t as Partial<TyphoonBulletin>)?.ended === true,
  ).length;
  if (
    data.endedCount !== ended ||
    data.activeCount !== data.typhoons.length - ended
  ) {
    return false;
  }
  if (data.state === "no-bulletin-in-feed") {
    return (
      data.typhoons.length === 0 &&
      data.staleBulletins.length === 0 &&
      data.cancelledCount === 0
    );
  }
  if (data.state === "cancelled") {
    return (
      data.typhoons.length === 0 &&
      data.staleBulletins.length === 0 &&
      (data.cancelledCount as number) > 0
    );
  }
  if (data.state === "unverified") {
    return data.typhoons.length === 0 && data.staleBulletins.length === 0 &&
      data.cancelledCount === 0 && data.feedCoverage.uncheckedSlots.length > 0 &&
      (data.orderExclusions?.some((x) => x.reason === "conflict") === true ||
        (data.feedCoverage.orderingGapSlots?.length ?? 0) > 0);
  }
  if (data.typhoons.length + data.staleBulletins.length === 0) return false;
  const seen = new Set<string>();
  for (const b of data.typhoons) {
    if (
      !b ||
      typeof b !== "object" ||
      typeof b.title !== "string" ||
      b.title === "" ||
      b.status !== "通常" ||
      !["発表", "訂正"].includes(b.infoType) ||
      typeof b.ended !== "boolean" ||
      !isOptBool(b.stale) ||
      typeof b.eventId !== "string" ||
      !/^TC\d{4}$/u.test(b.eventId) ||
      !isOptString(b.number) ||
      !isOptString(b.name) ||
      !isOptString(b.nameKana) ||
      typeof b.serial !== "string" ||
      !/^[1-9]\d*$/u.test(b.serial) ||
      !isOptString(b.remark) ||
      (b.reportDateTime !== undefined && !isDate(b.reportDateTime)) ||
      (b.targetDateTime !== undefined && !isDate(b.targetDateTime)) ||
      !Array.isArray(b.forecasts)
    ) {
      return false;
    }
    const key = typhoonKey(b);
    if (seen.has(key)) return false;
    seen.add(key);
    const a = b.analysis;
    if (a !== undefined) {
      if (
        typeof a !== "object" ||
        a === null ||
        !isDate(a.validTime) ||
        !Array.isArray(a.windAreas) ||
        (a.center !== undefined &&
          (typeof a.center !== "object" ||
            a.center === null ||
            !Number.isFinite(a.center.lat) ||
            a.center.lat < -90 ||
            a.center.lat > 90 ||
            !Number.isFinite(a.center.lon) ||
            a.center.lon < -180 ||
            a.center.lon > 180)) ||
        (a.centralPressureHpa !== undefined &&
          !Number.isFinite(a.centralPressureHpa)) ||
        (a.maxWindSpeedMs !== undefined &&
          !Number.isFinite(a.maxWindSpeedMs))
      ) {
        return false;
      }
    }
  }
  for (const s of data.staleBulletins) {
    if (
      !s ||
      typeof s !== "object" ||
      typeof s.ended !== "boolean" ||
      typeof s.eventId !== "string" ||
      !/^TC\d{4}$/u.test(s.eventId) ||
      !isOptString(s.number) ||
      (s.reportDateTime !== undefined && !isDate(s.reportDateTime))
    ) {
      return false;
    }
  }
  return true;
}

/** Display label for one cyclone, e.g. 台風第10号（MORAKOT／モラコット）. */
function typhoonLabel(t: {
  number?: string;
  name?: string;
  nameKana?: string;
  cycloneClass?: string;
}): string {
  const names = [t.name, t.nameKana].filter(Boolean).join("／");
  if (t.number) {
    // The printed number is YYNN (e.g. 2610); present the NN part
    // as 第N号 only when it parses that way, else verbatim.
    const m = /^\d{2}(\d{2})$/.exec(t.number);
    const label = m ? `台風第${Number(m[1])}号` : `台風（番号 ${t.number}）`;
    return names ? `${label}（${names}）` : label;
  }
  if (names) return `${t.cycloneClass ?? "熱帯低気圧"}（${names}）`;
  return t.cycloneClass ?? "熱帯低気圧";
}

/**
 * Intensity-class rank for escalation detection. Only the official
 * 強さ階級 wording ranks; an absent or unrecognized class ranks 0,
 * so an unknown wording never fabricates an escalation (and a
 * downgrade never re-notifies).
 */
function typhoonIntensityRank(intensityClass: string | undefined): number {
  switch (intensityClass) {
    case "猛烈な":
      return 3;
    case "非常に強い":
      return 2;
    case "強い":
      return 1;
    default:
      return 0;
  }
}

function typhoonEvent(
  change: "new" | "escalated" | "ended",
  b: TyphoonBulletin,
  source: SourceInfo,
  places?: RegisteredPlace[],
): WatchEvent {
  const a = b.analysis;
  const label = typhoonLabel({
    number: b.number,
    name: b.name,
    nameKana: b.nameKana,
    cycloneClass: a?.cycloneClass,
  });
  const names = places?.map((place) => place.name);
  const prefix = names?.length ? `[${names.join("・")}] ` : "";
  const lines: string[] = [];
  if (change === "new") {
    lines.push(`${label}の台風解析・予報情報（５日予報）を確認しました。`);
  } else if (change === "escalated") {
    lines.push(
      `${label}の勢力区分が引き上げられました` +
        `${a?.intensityClass ? `（${a.intensityClass}）` : ""}。`,
    );
  } else {
    lines.push(
      `${label}について、消滅等を示す電文を確認しました` +
        `${b.remark ? `（${b.remark}）` : ""}。` +
        "これはこの台風の終了を示すもので、他の台風や大雨等の" +
        "危険がないことを意味しません。",
    );
  }
  const facts: string[] = [];
  if (a?.cycloneClass) facts.push(a.cycloneClass);
  if (a?.sizeClass) facts.push(`大きさ: ${a.sizeClass}`);
  if (a?.intensityClass) facts.push(`強さ: ${a.intensityClass}`);
  if (a?.location) facts.push(`存在域: ${a.location}`);
  if (a?.movementDirection || a?.movementDirectionCondition) {
    facts.push(
      `移動: ${a.movementDirection ?? a.movementDirectionCondition}` +
        `${a.movementSpeedKmh !== undefined ? ` ${a.movementSpeedKmh}km/h` : ""}` +
        `${a.movementSpeedCondition ? `（${a.movementSpeedCondition}）` : ""}`,
    );
  }
  if (a?.centralPressureHpa !== undefined) {
    facts.push(`中心気圧: ${a.centralPressureHpa}hPa`);
  }
  if (a?.maxWindSpeedMs !== undefined) {
    facts.push(`最大風速: ${a.maxWindSpeedMs}m/s`);
  }
  if (a?.maxGustSpeedMs !== undefined) {
    facts.push(`最大瞬間風速: ${a.maxGustSpeedMs}m/s`);
  }
  if (facts.length > 0) lines.push(facts.join(" / "));
  if (b.reportDateTime) lines.push(`発表時刻: ${b.reportDateTime}`);
  if (b.stale) {
    lines.push(
      "※この電文は発表から6時間以上経過しています。最新の公式情報を確認してください。",
    );
  }
  // Registered places: the centre distance is preparation material
  // only. It is never turned into an approach / storm-area verdict,
  // and places are never filtered out (a missing centre must not
  // silence the notice).
  if (places?.length) {
    if (a?.center) {
      for (const place of places) {
        const km = Math.round(
          haversineKm(place.lat, place.lon, a.center.lat, a.center.lon),
        );
        lines.push(
          `- ${place.name}: 実況の中心まで直線で約${km}km` +
            "（暴風域に入るかどうかは判定していません）",
        );
      }
    } else {
      lines.push(
        "登録地点との距離は、電文に中心位置の記載がないため判定できません。",
      );
    }
  }
  lines.push(
    "予報円は中心が入る確率70%の円であり、台風の大きさではありません。" +
      "暴風域等の記載がないことは、危険がないことを意味しません。",
  );
  const isTyphoonClass = (a?.cycloneClass ?? "").includes("台風");
  return {
    kind: "typhoon",
    // Identity + change + bulletin serial/time, so each distinct
    // transition is a distinct event (pending-queue dedupe
    // included) while re-diffing the same bulletin is not.
    key:
      `${typhoonKey(b)}|${change}|` +
      `${b.serial ?? b.reportDateTime ?? ""}`,
    ...(names?.length ? { places: names } : {}),
    title:
      prefix +
      (change === "ended"
        ? `台風情報: ${label}は消滅等`
        : change === "escalated"
          ? `台風情報: ${label}の勢力が強まりました`
          : `台風情報: ${label}を確認`),
    body: lines.join("\n"),
    source,
    occurredAt: b.reportDateTime,
    // A named typhoon is preparation-relevant (normal); an unnamed
    // tropical depression and an ended transition are quiet. Never
    // critical: approach to a specific place is not judged here,
    // and warnings carry the critical tier.
    urgency:
      change === "ended" || !isTyphoonClass ? "quiet" : "normal",
  };
}

/**
 * Diff typhoon bulletins against the previous snapshot.
 *
 * Events: a newly confirmed active cyclone, an intensity-class
 * escalation (or first numbering) of a known active cyclone, and
 * an active -> ended （消滅等） transition. Deliberately no event
 * for: a routine 3-hourly reissue, a downgrade, a cyclone first
 * seen already ended or stale, and -- fail-closed -- a cyclone
 * disappearing from the feed (feed window, cancellation, or a
 * stale gap cannot prove it ended; core reports cancellations
 * only as a count, without identity). "No bulletin in feed"
 * likewise never notifies and is never worded as "no typhoon".
 * Places never filter these events (like tsunami): approach to a
 * place is not judged from the bulletin alone, so suppressing by
 * distance could silence a preparation-relevant notice; the
 * centre distance is shown instead.
 */
function diffTyphoons(
  prev: WatchState | null,
  data: TyphoonsData,
  source: SourceInfo,
  options: {
    notifyInitial?: boolean;
    baseline?: boolean;
    endUnconfirmed?: boolean;
    places?: RegisteredPlace[];
  } = {},
): WatchEvent[] {
  const baseline =
    prev === null ||
    options.baseline === true ||
    prev.typhoons === undefined ||
    prev.baselined?.typhoons === false;
  const events: WatchEvent[] = [];
  for (const b of data.typhoons) {
    const before = prev?.typhoons?.[typhoonKey(b)];
    if (!typhoonNotRegressed(b, before)) continue;
    const beforeAt = typhoonPublishedAt(before?.reportDateTime);
    const currentAt = typhoonPublishedAt(b.reportDateTime);
    // Only strictly newer reports may assert a transition relative
    // to a prior observation. An untimed prior establishes no order.
    if (before && (beforeAt === undefined || currentAt === beforeAt)) continue;
    if (b.ended || b.stale) {
      // An ended transition notifies only against a known active
      // snapshot; first-seen-ended and stale bulletins never do.
      if (!baseline && !options.endUnconfirmed && b.ended && !b.stale && isIdentifiableTyphoon(b)) {
        if (before && !before.ended && !before.stale &&
          data.feedCoverage.uncheckedSlots.length === 0) {
          events.push(typhoonEvent("ended", b, source, options.places));
        }
      }
      continue;
    }
    if (!isIdentifiableTyphoon(b)) continue;
    if (baseline) {
      if (options.notifyInitial) {
        events.push(typhoonEvent("new", b, source, options.places));
      }
      continue;
    }
    if (!before || before.stale) {
      // A cyclone known only from a stale summary that is fresh
      // again is not "new" if it was already active then; it is
      // new only when never seen at all.
      if (!before) {
        events.push(typhoonEvent("new", b, source, options.places));
      }
      continue;
    }
    if (before.ended) {
      // Ended -> active again under the same identity is a
      // contradiction the bulletin itself resolves: surface it as
      // a fresh confirmation rather than staying silent.
      events.push(typhoonEvent("new", b, source, options.places));
      continue;
    }
    const escalated =
      typhoonIntensityRank(b.analysis?.intensityClass) >
        typhoonIntensityRank(before.intensityClass) ||
      (before.number === undefined && b.number !== undefined);
    if (escalated) {
      events.push(typhoonEvent("escalated", b, source, options.places));
    }
  }
  return events;
}

const TORNADO_STATES: TornadoFeedRead["state"][] = [
  "bulletins-in-feed",
  "no-bulletin-in-feed",
  "no-operational-bulletin-inspected",
];

/**
 * Bulletin file URL shape core getTornadoBulletins accepts. The
 * URL is the bulletin's identity (see TornadoSnapshotEntry), so a
 * bulletin whose source URL is not a JMA VPHW50/51 file -- or whose
 * code disagrees with the URL -- cannot be deduped reliably and
 * is refused rather than notified under a guessed identity.
 */
const TORNADO_URL_RE =
  /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_(VPHW5[01])_\d{6}\.xml$/u;

/** ISO 8601 date-time with an explicit zone (JMA bulletin times). */
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;

function isIsoDateTime(v: unknown): v is string {
  return (
    typeof v === "string" &&
    ISO_DATETIME_RE.test(v) &&
    Number.isFinite(Date.parse(v))
  );
}

/**
 * Slack between a bulletin's source.retrievedAt and the moment
 * core judged its disposition (the fetch itself). Only used to
 * avoid refusing a bulletin that expired during its own fetch;
 * an "expired" claim for a bulletin valid far beyond retrieval,
 * or an "unexpired" claim already past validUntil at retrieval,
 * is contradictory and refused.
 */
const TORNADO_DISPOSITION_SLACK_MS = 60_000;

function isTornadoAreas(v: unknown): v is TornadoBulletin["issuanceAreas"] {
  if (!Array.isArray(v) || v.length === 0) return false;
  const seen = new Set<string>();
  for (const a of v) {
    if (
      typeof a?.name !== "string" ||
      a.name.trim() === "" ||
      typeof a?.code !== "string" ||
      !/^\d{6}$/u.test(a.code) ||
      seen.has(a.code)
    ) {
      return false;
    }
    seen.add(a.code);
  }
  return true;
}

/**
 * Shared field consistency for a tornado bulletin / snapshot
 * entry: code, variant, kind, title wording, and the
 * issuedAt < validUntil ordering must all agree. The variant is
 * read from the title suffix exactly as core does; a title that
 * does not end in the claimed variant's wording is refused, so a
 * sighting can never be fabricated (or downgraded) by relabeling.
 */
function isTornadoBulletinFields(
  b: {
    code?: unknown;
    title?: unknown;
    variant?: unknown;
    kind?: unknown;
    issuedAt?: unknown;
    validUntil?: unknown;
    serial?: unknown;
    issuanceAreas?: unknown;
  },
  // Incoming bulletins must carry the official Serial n(1..)
  // (operation table 通番19; core now requires it). Snapshot entries
  // written before that keep read compatibility: serial may be
  // absent, and a stored "0" is not retroactively corrupt.
  requireSerial = false,
): boolean {
  if (b.code !== "VPHW50" && b.code !== "VPHW51") return false;
  if (b.variant !== "advisory" && b.variant !== "sighting") return false;
  if (b.kind !== "published" && b.kind !== "correction") return false;
  const suffix =
    b.variant === "sighting"
      ? "気象防災速報（竜巻目撃）"
      : "気象防災速報（竜巻注意）";
  if (typeof b.title !== "string" || !b.title.endsWith(suffix)) return false;
  if (!isIsoDateTime(b.issuedAt) || !isIsoDateTime(b.validUntil)) {
    return false;
  }
  if (Date.parse(b.validUntil) <= Date.parse(b.issuedAt)) return false;
  if (requireSerial) {
    if (typeof b.serial !== "string" || !/^[1-9]\d*$/u.test(b.serial)) {
      return false;
    }
  } else if (
    b.serial !== undefined &&
    (typeof b.serial !== "string" || !/^\d+$/u.test(b.serial))
  ) {
    return false;
  }
  return isTornadoAreas(b.issuanceAreas);
}

/** State-file / prev-snapshot entry check, key included. */
function isTornadoSnapshotEntry(
  entry: unknown,
  key: string,
): entry is TornadoSnapshotEntry {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return false;
  }
  const t = entry as Partial<TornadoSnapshotEntry>;
  return (
    typeof t.sourceUrl === "string" &&
    // The record key must be the identity the entry itself
    // carries; a mismatched key would corrupt the next diff (a
    // seen bulletin re-notified, or a new one swallowed).
    t.sourceUrl === key &&
    TORNADO_URL_RE.exec(t.sourceUrl)?.[1] === t.code &&
    isTornadoBulletinFields(t)
  );
}

/**
 * Shape + consistency check for tornado data handed to
 * diffState/snapshotState. Core getTornadoBulletins guarantees
 * this; a hand-built payload that does not is refused loudly
 * (neither function has a Result channel), never read as "no
 * tornado" and never allowed to advance state. Counts must agree
 * with the bulletin list (bulletins + skippedNonOperational =
 * fetched, fetched + uncheckedEntries = matchingEntries), the
 * feed state must agree with what was actually inspected, and
 * each bulletin's disposition must agree with its validUntil at
 * retrieval time. A non-通常 (training/test) bulletin is refused:
 * core excludes them, so one appearing here must never reach a
 * notification as a real tornado bulletin.
 */
function isTornadoFeedRead(d: unknown): d is TornadoFeedRead {
  if (typeof d !== "object" || d === null || Array.isArray(d)) return false;
  const data = d as Partial<TornadoFeedRead>;
  const isCount = (v: unknown): v is number =>
    Number.isInteger(v) && (v as number) >= 0;
  if (
    !TORNADO_STATES.includes(data.state as TornadoFeedRead["state"]) ||
    !Array.isArray(data.bulletins) ||
    !isCount(data.matchingEntries) ||
    !isCount(data.fetched) ||
    !isCount(data.uncheckedEntries) ||
    !isCount(data.skippedNonOperational) ||
    typeof data.interpretation !== "string" ||
    data.interpretation.trim() === ""
  ) {
    return false;
  }
  if (
    data.fetched > data.matchingEntries ||
    data.uncheckedEntries !== data.matchingEntries - data.fetched ||
    data.skippedNonOperational > data.fetched ||
    data.bulletins.length !== data.fetched - data.skippedNonOperational
  ) {
    return false;
  }
  // State must agree with the inspected entries: bulletins present
  // is the only "bulletins-in-feed"; no matching entries at all is
  // the only "no-bulletin-in-feed"; matching entries that were all
  // non-operational (or unchecked) is neither of those.
  const expectedState =
    data.bulletins.length > 0
      ? "bulletins-in-feed"
      : data.matchingEntries === 0
        ? "no-bulletin-in-feed"
        : "no-operational-bulletin-inspected";
  if (data.state !== expectedState) return false;
  const seen = new Set<string>();
  for (const b of data.bulletins) {
    if (typeof b !== "object" || b === null || Array.isArray(b)) {
      return false;
    }
    const bulletin = b as Partial<TornadoBulletin> & { status?: unknown };
    if (
      !isTornadoBulletinFields(bulletin, true) ||
      (bulletin.disposition !== "unexpired" &&
        bulletin.disposition !== "expired") ||
      // Core drops 訓練/試験 bulletins before they can appear
      // here; a status field claiming otherwise is refused.
      (bulletin.status !== undefined && bulletin.status !== "通常") ||
      !isValidAttribution(bulletin.source) ||
      // Core stamps the bulletin source with its ReportDateTime.
      bulletin.source.publishedAt !== bulletin.issuedAt ||
      TORNADO_URL_RE.exec(bulletin.source.url)?.[1] !== bulletin.code ||
      seen.has(bulletin.source.url)
    ) {
      return false;
    }
    seen.add(bulletin.source.url);
    const retrievedMs = Date.parse(bulletin.source.retrievedAt);
    const issuedMs = Date.parse(bulletin.issuedAt as string);
    const validMs = Date.parse(bulletin.validUntil as string);
    if (issuedMs > retrievedMs + TORNADO_DISPOSITION_SLACK_MS) {
      return false;
    }
    if (bulletin.disposition === "unexpired" && validMs <= retrievedMs) {
      return false;
    }
    if (
      bulletin.disposition === "expired" &&
      validMs > retrievedMs + TORNADO_DISPOSITION_SLACK_MS
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Snapshot record for freshly fetched tornado data, merged over
 * the previous record. Fail-closed retention: a previous entry
 * whose validUntil has not passed at `now` is kept even when this
 * read did not confirm it again -- disappearance from the feed,
 * an empty feed, unchecked entries, and an all-non-operational
 * read prove nothing about a still-valid bulletin, and dropping
 * it would re-notify it if it reappears. Entries are pruned only
 * once validUntil has passed (or this read confirms the same
 * bulletin expired). Fresh expired bulletins are not stored:
 * they never notify, so they need no dedupe record.
 */
function snapshotTornado(
  data: TornadoFeedRead,
  prev: Record<string, TornadoSnapshotEntry> | undefined,
  now: Date,
): Record<string, TornadoSnapshotEntry> {
  const nowMs = now.getTime();
  const record: Record<string, TornadoSnapshotEntry> = {};
  for (const [key, entry] of Object.entries(prev ?? {})) {
    if (Date.parse(entry.validUntil) > nowMs) {
      record[key] = {
        ...entry,
        issuanceAreas: entry.issuanceAreas.map((a) => ({ ...a })),
      };
    }
  }
  for (const b of data.bulletins) {
    const key = b.source.url;
    if (b.disposition === "expired" || Date.parse(b.validUntil) <= nowMs) {
      delete record[key];
      continue;
    }
    const entry: TornadoSnapshotEntry = {
      code: b.code,
      title: b.title,
      variant: b.variant,
      kind: b.kind,
      issuedAt: b.issuedAt,
      validUntil: b.validUntil,
      issuanceAreas: b.issuanceAreas.map((a) => ({ ...a })),
      sourceUrl: b.source.url,
    };
    if (b.serial !== undefined) entry.serial = b.serial;
    record[key] = entry;
  }
  return record;
}

function tornadoEvent(
  b: TornadoBulletin,
  data: TornadoFeedRead,
  places?: RegisteredPlace[],
): WatchEvent {
  const names = places?.map((place) => place.name);
  const prefix = names?.length ? `[${names.join("・")}] ` : "";
  const sighting = b.variant === "sighting";
  const label = sighting
    ? "気象防災速報（竜巻目撃）"
    : "気象防災速報（竜巻注意）";
  // Titles stay bounded (Discord): list a few areas, summarize rest.
  const areaNames = b.issuanceAreas.map((a) => a.name);
  const areaList =
    areaNames.length > 5
      ? `${areaNames.slice(0, 5).join("、")}、他${areaNames.length - 5}件`
      : areaNames.join("、");
  const lines: string[] = [];
  if (b.kind === "correction") {
    lines.push(
      `${label}の訂正電文を確認しました。訂正前の内容とは対象区域や` +
        "有効期限が変わっている場合があるため、この電文と最新の" +
        "公式情報を確認してください。",
    );
  }
  lines.push(
    sighting
      ? "発表細分区域内で竜巻が目撃されたとの情報です。頑丈な建物の中など" +
          "安全な場所へ避難し、窓から離れてください。"
      : "竜巻が発生しやすい気象状況になっています。空の様子に注意し、" +
          "頑丈な建物の中など安全な場所へ避難できるよう備えてください。",
  );
  lines.push(
    `発表細分区域: ${b.issuanceAreas
      .map((a) => `${a.name}（${a.code}）`)
      .join("、")}`,
  );
  lines.push(
    "発表細分区域は竜巻の発生地点そのものではありません。区域内の" +
      "どこで発生するか（目撃の場合はどこで目撃されたか）はこの" +
      "情報では特定できません。",
  );
  lines.push(`発表時刻: ${b.issuedAt} / 有効期限: ${b.validUntil}`);
  lines.push(
    "有効期限を過ぎるとこの電文は失効します。継続する場合は" +
      "再発表されます。期限切れ・未掲載・未取得は危険がないことを" +
      "意味しません。",
  );
  if (data.uncheckedEntries > 0) {
    lines.push(
      `※フィード内の竜巻電文のうち${data.uncheckedEntries}件は` +
        "未確認です。他の区域で発表がないとは言えません。",
    );
  }
  if (names?.length) {
    lines.push(
      "（発表細分区域と登録地点の対応はこの情報では判定できないため、" +
        "登録地点で絞り込まず通知しています）",
    );
  }
  lines.push(`取得時刻: ${b.source.retrievedAt}`);
  return {
    kind: "tornado",
    // Bulletin URL identity: re-diffing the same bulletin is the
    // same event (pending-queue dedupe included); a correction
    // arrives under a new URL and is a distinct event.
    key: `tornado|${b.source.url}`,
    ...(names?.length ? { places: names } : {}),
    title:
      prefix +
      (b.kind === "correction" ? `訂正: ${label}: ${areaList}` : `${label}: ${areaList}`),
    body: lines.join("\n"),
    source: b.source,
    occurredAt: b.issuedAt,
    // Urgency follows the existing tiers: a sighting is a
    // confirmed occurrence, like a 津波警報 / 特別警報 (critical);
    // an advisory says conditions favour formation, short-fused
    // (~1h validity) unlike a routine 注意報 (quiet), so it sits
    // with 警報 / 津波注意報 (normal). Nationwide and unfiltered
    // like tsunami, so distance to a place never lowers it.
    urgency: sighting ? "critical" : "normal",
  };
}

/**
 * Diff tornado bulletins against the previous snapshot.
 *
 * Events: only a newly confirmed unexpired bulletin (its source
 * URL not in the previous snapshot). A correction is a new URL,
 * so it notifies once as a correction. Deliberately no event
 * for: a bulletin first seen already expired, a bulletin
 * disappearing from the feed, "no bulletin in feed", unchecked
 * entries, and a read whose inspected entries were all
 * non-operational -- none of those proves there is no tornado,
 * and none is worded as safe. Baseline (first run, legacy state
 * without a tornado snapshot, or an unbaselined flag) is silent
 * unless notifyInitial, and then only for unexpired bulletins.
 * Places never filter these events: the issuance subdivision
 * areas do not correspond to a place's forecast area, so
 * suppressing by place could silence a short-fused alert; every
 * place is tagged with that caveat instead.
 */
function diffTornado(
  prev: WatchState | null,
  data: TornadoFeedRead,
  options: {
    notifyInitial?: boolean;
    baseline?: boolean;
    places?: RegisteredPlace[];
  } = {},
): WatchEvent[] {
  const baseline =
    prev === null ||
    options.baseline === true ||
    prev.tornado === undefined ||
    prev.baselined?.tornado === false;
  const events: WatchEvent[] = [];
  for (const b of data.bulletins) {
    if (b.disposition !== "unexpired") continue;
    if (baseline) {
      if (options.notifyInitial) {
        events.push(tornadoEvent(b, data, options.places));
      }
      continue;
    }
    if (!(b.source.url in prev!.tornado!)) {
      events.push(tornadoEvent(b, data, options.places));
    }
  }
  return events;
}

type ModernRainBulletin = ShortHeavyRainFeedRead["bulletins"][number];
type LegacyRainBulletin = ShortHeavyRainFeedRead["legacyBulletins"][number];
type AnyRainBulletin = ModernRainBulletin | LegacyRainBulletin;
type RainGeneration = ShortHeavyRainSnapshotEntry["generation"];

const SHORT_HEAVY_RAIN_STATES: ShortHeavyRainFeedRead["state"][] = [
  "bulletins-in-feed",
  "no-record-rain-in-inspected-documents",
  "no-supported-bulletin-in-feed",
];

/**
 * Bulletin file URL shapes core getShortHeavyRainBulletins
 * accepts. The URL is the bulletin's identity (see
 * ShortHeavyRainSnapshotEntry), separately per generation, so a
 * bulletin whose source URL is not a JMA VPBS50/VPOA50 file of
 * the claimed generation cannot be deduped reliably and is
 * refused rather than notified under a guessed identity.
 */
const SHORT_HEAVY_RAIN_URL_RE: Record<RainGeneration, RegExp> = {
  modern:
    /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_VPBS50_\d{6}\.xml$/u,
  legacy:
    /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_VPOA50_\d{6}\.xml$/u,
};

const SHORT_HEAVY_RAIN_TITLE_SUFFIX: Record<RainGeneration, string> = {
  modern: "気象防災速報（記録的短時間大雨）",
  legacy: "記録的短時間大雨情報",
};

/**
 * Slack between a bulletin's source.retrievedAt and its issued /
 * transmitted times. Core refuses bulletins stamped in the future
 * at parse time; a small slack avoids refusing a bulletin whose
 * retrieval stamp was taken just before its own fetch finished,
 * while a bulletin issued long after retrieval is contradictory
 * and refused.
 */
const SHORT_HEAVY_RAIN_TIME_SLACK_MS = 60_000;

/**
 * Retention for seen short-heavy-rain bulletins. Unlike tornado
 * bulletins these carry no expiry, so the snapshot cannot prune
 * on validUntil; instead an entry is kept while it is confirmed
 * by the current read, or was issued within this window before
 * `now`, and the record is capped at the most recent
 * MAX_SEEN_SHORT_HEAVY_RAIN entries (fresh-confirmed entries are
 * always kept, so a bulletin still being fetched can never be
 * pruned and re-notified in a loop). The window is far longer
 * than the extra_l feed's residence time and the cap is far
 * above core's per-cycle fetch budget (8 documents across both
 * generations), so a pruned entry is one that has long left the
 * feed: pruning cannot cause a re-notification flood, and the
 * worst case for a bulletin that somehow reappears after pruning
 * is a single repeat notification, after which it is recorded
 * again. A bulletin first seen issued longer ago than this
 * window before its retrieval is feed residue and never
 * notifies (see diffShortHeavyRain).
 */
const SHORT_HEAVY_RAIN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SEEN_SHORT_HEAVY_RAIN = 500;

/** Bounded display text as core guarantees it (no control chars). */
function isRainDisplayText(v: unknown, maxLength = 240): v is string {
  return (
    typeof v === "string" &&
    v.trim().length > 0 &&
    v.length <= maxLength &&
    !CONTROL_CHARS.test(v)
  );
}

function isRainAreas(v: unknown): v is Array<{ name: string; code: string }> {
  if (!Array.isArray(v) || v.length === 0) return false;
  const seen = new Set<string>();
  for (const a of v) {
    if (
      !isRainDisplayText(a?.name) ||
      typeof a?.code !== "string" ||
      !/^\d{6}$/u.test(a.code) ||
      seen.has(a.code)
    ) {
      return false;
    }
    seen.add(a.code);
  }
  return true;
}

/**
 * Shared field consistency for a short-heavy-rain bulletin /
 * snapshot entry: generation, code, kind, title wording, serial,
 * and timestamps must all agree. The title must end in the
 * claimed generation's product wording exactly as core requires,
 * so a bulletin of another VPBS50 product (e.g. 線状降水帯） or
 * the other generation can never be relabelled as record rain.
 * A cancellation names no issuance areas; a published/correction
 * bulletin must name them.
 */
function isOfficialRainEventId(generation: unknown, v: unknown, issuedAt: string): boolean {
  if (typeof v !== "string" || /\s/u.test(v)) return false;
  if (generation === "modern") return isRainDisplayText(v);
  // Legacy VPOA50 (operation table 通番18): office abbreviation plus
  // the series' first and this bulletin's report times (JST).
  const m = /^[A-Z]+(\d{12})_(\d{12})$/u.exec(v);
  if (!m || m[1] > m[2]) return false;
  // Date.parse accepts some impossible calendar days by rolling forward.
  // Apply the core check to new legacy bulletin input, not old snapshots.
  const reportDay = issuedAt.slice(0, 10);
  const localDay = new Date(reportDay + "T00:00:00Z");
  if (!Number.isFinite(localDay.getTime()) || localDay.toISOString().slice(0, 10) !== reportDay) return false;
  const reportJst = new Date(Date.parse(issuedAt) + 9 * 60 * 60_000);
  if (reportJst.toISOString().slice(0, 16).replace(/[-T:]/gu, "") !== m[2]) return false;
  return [m[1], m[2]].every((stamp) => {
    const day = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
    const parsed = new Date(`${day}T00:00:00Z`);
    return (
      Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === day &&
      /^(?:[01]\d|2[0-3])[0-5]\d$/u.test(stamp.slice(8))
    );
  });
}

function isShortHeavyRainFields(
  b: {
    generation?: unknown;
    code?: unknown;
    title?: unknown;
    kind?: unknown;
    eventId?: unknown;
    serial?: unknown;
    issuedAt?: unknown;
    transmittedAt?: unknown;
    editorialOffice?: unknown;
    issuanceAreas?: unknown;
  },
  // Incoming bulletins must carry the official EventID form core now
  // requires; snapshot entries written before that keep read
  // compatibility under the previous display-text check.
  requireOfficialEventId = false,
): boolean {
  if (b.generation !== "modern" && b.generation !== "legacy") return false;
  if (b.code !== (b.generation === "modern" ? "VPBS50" : "VPOA50")) {
    return false;
  }
  if (
    b.kind !== "published" &&
    b.kind !== "correction" &&
    b.kind !== "cancellation"
  ) {
    return false;
  }
  if (
    typeof b.title !== "string" ||
    !b.title.endsWith(SHORT_HEAVY_RAIN_TITLE_SUFFIX[b.generation]) ||
    !isRainDisplayText(b.title)
  ) {
    return false;
  }
  if (!isRainDisplayText(b.editorialOffice) || !isIsoDateTime(b.issuedAt) || !isIsoDateTime(b.transmittedAt)) {
    return false;
  }
  if (
    requireOfficialEventId
      ? !isOfficialRainEventId(b.generation, b.eventId, b.issuedAt)
      : !isRainDisplayText(b.eventId)
  ) {
    return false;
  }
  if (typeof b.serial !== "string" || !/^[1-9]\d*$/u.test(b.serial)) {
    return false;
  }
  // Core stamps transmission in UTC for both generations. Report
  // time can be off by a few minutes (operations table note 1)
  // and the legacy sample reports after transmission, so no
  // order between the clocks is required for either generation.
  if (!(b.transmittedAt as string).endsWith("Z")) return false;
  return b.kind === "cancellation"
    ? b.issuanceAreas === undefined
    : isRainAreas(b.issuanceAreas);
}

/** State-file / prev-snapshot entry check, key included. */
function isShortHeavyRainSnapshotEntry(
  entry: unknown,
  key: string,
): entry is ShortHeavyRainSnapshotEntry {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return false;
  }
  const t = entry as Partial<ShortHeavyRainSnapshotEntry>;
  return (
    typeof t.sourceUrl === "string" &&
    // The record key must be the identity the entry itself
    // carries; a mismatched key would corrupt the next diff (a
    // seen bulletin re-notified, or a new one swallowed).
    t.sourceUrl === key &&
    (t.generation === "modern" || t.generation === "legacy") &&
    SHORT_HEAVY_RAIN_URL_RE[t.generation].test(t.sourceUrl) &&
    isShortHeavyRainFields(t)
  );
}

/** One modern observation as core guarantees it (see core types). */
function isRainObservation(v: unknown, issuedAt: string): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (
    !isIsoDateTime(o.endedAt) ||
    Date.parse(o.endedAt) > Date.parse(issuedAt) ||
    typeof o.millimeters !== "number" ||
    !Number.isFinite(o.millimeters) ||
    o.millimeters < 0 ||
    o.millimeters > 10_000 ||
    !isRainDisplayText(o.description)
  ) {
    return false;
  }
  const location = o.location as Record<string, unknown> | null;
  if (typeof location !== "object" || location === null) return false;
  if (o.kind === "analyzed") {
    // Analyzed rainfall is never exact and names a municipality
    // (7-digit code), optionally as its vicinity （付近）.
    return (
      (o.qualifier === "about" || o.qualifier === "at-least") &&
      isRainDisplayText(location.name) &&
      typeof location.code === "string" &&
      /^\d{7}$/u.test(location.code) &&
      typeof location.vicinity === "boolean"
    );
  }
  if (o.kind === "measured") {
    // A station measurement is exact and names an AMeDAS station
    // (5-digit number) with its prefecture.
    return (
      o.qualifier === "exact" &&
      isRainDisplayText(location.name) &&
      typeof location.code === "string" &&
      /^\d{5}$/u.test(location.code) &&
      isRainDisplayText(location.prefecture)
    );
  }
  return false;
}

function isShortHeavyRainBulletin(
  b: unknown,
  generation: RainGeneration,
  seen: Set<string>,
): b is AnyRainBulletin {
  if (typeof b !== "object" || b === null || Array.isArray(b)) return false;
  const bulletin = b as Partial<AnyRainBulletin> & {
    status?: unknown;
    dataStatus?: unknown;
    observations?: unknown;
    officialHeadline?: unknown;
  };
  if (
    !isShortHeavyRainFields({ ...bulletin, generation, code: generation === "modern" ? "VPBS50" : "VPOA50" }, true) ||
    // Core drops 訓練/試験 bulletins before they can appear here;
    // a status claim otherwise must never reach a notification as
    // a real record-rain bulletin.
    (bulletin.status !== undefined && bulletin.status !== "通常") ||
    bulletin.dataStatus !== undefined ||
    !isValidAttribution(bulletin.source) ||
    // Core stamps the bulletin source with its ReportDateTime.
    bulletin.source.publishedAt !== bulletin.issuedAt ||
    !SHORT_HEAVY_RAIN_URL_RE[generation].test(bulletin.source.url) ||
    seen.has(bulletin.source.url)
  ) {
    return false;
  }
  const retrievedMs = Date.parse(bulletin.source.retrievedAt);
  if (
    Date.parse(bulletin.issuedAt as string) >
      retrievedMs + SHORT_HEAVY_RAIN_TIME_SLACK_MS ||
    Date.parse(bulletin.transmittedAt as string) >
      retrievedMs + SHORT_HEAVY_RAIN_TIME_SLACK_MS
  ) {
    return false;
  }
  if (bulletin.kind === "cancellation") {
    // A cancellation carries no areas, observations, or headline.
    if (
      bulletin.observations !== undefined ||
      bulletin.officialHeadline !== undefined
    ) {
      return false;
    }
  } else if (generation === "modern") {
    if (
      bulletin.officialHeadline !== undefined ||
      !Array.isArray(bulletin.observations) ||
      bulletin.observations.length === 0 ||
      !bulletin.observations.every((o) =>
        isRainObservation(o, bulletin.issuedAt as string),
      )
    ) {
      return false;
    }
  } else if (
    bulletin.observations !== undefined ||
    typeof bulletin.officialHeadline !== "string" ||
    bulletin.officialHeadline.trim() === "" ||
    bulletin.officialHeadline.length > 6000 ||
    /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(bulletin.officialHeadline)
  ) {
    return false;
  }
  seen.add(bulletin.source.url);
  return true;
}

/**
 * Shape + consistency check for short-heavy-rain data handed to
 * diffState/snapshotState. Core getShortHeavyRainBulletins
 * guarantees this; a hand-built payload that does not is refused
 * loudly (neither function has a Result channel), never read as
 * "no rain" and never allowed to advance state. Counts must agree
 * per generation (fetched + unchecked = matching, bulletins are a
 * subset of fetched documents -- the rest were other VPBS50
 * products or non-operational), the shared 8-document fetch
 * budget must hold, the feed state must agree with what was
 * actually inspected, the deprecated unsupportedLegacyEntries
 * alias must equal uncheckedLegacyEntries, and
 * crossGenerationIdentity must agree with which generations were
 * observed (its pairs, when present, must reference bulletins in
 * this read; they are display-only and never suppress events).
 * A non-通常 (training/test) bulletin is refused.
 */
function isShortHeavyRainFeedRead(d: unknown): d is ShortHeavyRainFeedRead {
  if (typeof d !== "object" || d === null || Array.isArray(d)) return false;
  const data = d as Partial<ShortHeavyRainFeedRead>;
  const isCount = (v: unknown): v is number =>
    Number.isInteger(v) && (v as number) >= 0;
  if (
    !SHORT_HEAVY_RAIN_STATES.includes(
      data.state as ShortHeavyRainFeedRead["state"],
    ) ||
    !Array.isArray(data.bulletins) ||
    !Array.isArray(data.legacyBulletins) ||
    !isCount(data.matchingEntries) ||
    !isCount(data.fetched) ||
    !isCount(data.uncheckedEntries) ||
    !isCount(data.legacyMatchingEntries) ||
    !isCount(data.legacyFetched) ||
    !isCount(data.uncheckedLegacyEntries) ||
    !isCount(data.unsupportedLegacyEntries) ||
    typeof data.interpretation !== "string" ||
    data.interpretation.trim() === ""
  ) {
    return false;
  }
  if (
    data.fetched > data.matchingEntries ||
    data.uncheckedEntries !== data.matchingEntries - data.fetched ||
    data.legacyFetched > data.legacyMatchingEntries ||
    data.uncheckedLegacyEntries !==
      data.legacyMatchingEntries - data.legacyFetched ||
    data.unsupportedLegacyEntries !== data.uncheckedLegacyEntries ||
    // Core inspects at most 8 documents across both generations.
    data.fetched + data.legacyFetched > 8 ||
    data.bulletins.length > data.fetched ||
    data.legacyBulletins.length > data.legacyFetched
  ) {
    return false;
  }
  // State must agree with the inspected documents: any bulletin
  // is the only "bulletins-in-feed"; inspected documents with no
  // record-rain bulletin is "no-record-rain-in-inspected-
  // documents" (never "no rain"); nothing inspected at all is
  // "no-supported-bulletin-in-feed".
  const expectedState =
    data.bulletins.length + data.legacyBulletins.length > 0
      ? "bulletins-in-feed"
      : data.fetched + data.legacyFetched > 0
        ? "no-record-rain-in-inspected-documents"
        : "no-supported-bulletin-in-feed";
  if (data.state !== expectedState) return false;
  const seen = new Set<string>();
  for (const b of data.bulletins) {
    if (!isShortHeavyRainBulletin(b, "modern", seen)) return false;
  }
  for (const b of data.legacyBulletins) {
    if (!isShortHeavyRainBulletin(b, "legacy", seen)) return false;
  }
  const identity = data.crossGenerationIdentity as
    | ShortHeavyRainFeedRead["crossGenerationIdentity"]
    | undefined;
  if (typeof identity !== "object" || identity === null) return false;
  if (data.bulletins.length === 0 || data.legacyBulletins.length === 0) {
    return identity.state === "one-or-both-formats-unobserved";
  }
  if (identity.state !== "unresolved" || !Array.isArray(identity.sharedMetadata)) {
    return false;
  }
  const modernUrls = new Set(data.bulletins.map((b) => b.source.url));
  const legacyUrls = new Set(data.legacyBulletins.map((b) => b.source.url));
  const pairs = new Set<string>();
  for (const pair of identity.sharedMetadata) {
    if (
      typeof pair?.modernUrl !== "string" ||
      typeof pair?.legacyUrl !== "string" ||
      !modernUrls.has(pair.modernUrl) ||
      !legacyUrls.has(pair.legacyUrl) ||
      pairs.has(pair.modernUrl + "\0" + pair.legacyUrl)
    ) {
      return false;
    }
    pairs.add(pair.modernUrl + "\0" + pair.legacyUrl);
  }
  return true;
}

/**
 * Snapshot record for freshly fetched short-heavy-rain data,
 * merged over the previous record under the bounded retention
 * rule (see SHORT_HEAVY_RAIN_RETENTION_MS). Fail-closed
 * retention: a previous entry inside the window is kept even
 * when this read did not confirm it again -- disappearance from
 * the feed, an empty feed, unchecked entries, and a
 * no-record/no-supported read prove nothing about a seen
 * bulletin, and dropping it would re-notify it if it reappears.
 * Entries confirmed by this read are always kept, whatever their
 * age, so pruning can never make a still-fetched bulletin
 * re-notify.
 */
function snapshotShortHeavyRain(
  data: ShortHeavyRainFeedRead,
  prev: Record<string, ShortHeavyRainSnapshotEntry> | undefined,
  now: Date,
): Record<string, ShortHeavyRainSnapshotEntry> {
  const nowMs = now.getTime();
  const fresh = new Set<string>();
  const record: Record<string, ShortHeavyRainSnapshotEntry> = {};
  const add = (
    b: AnyRainBulletin,
    generation: RainGeneration,
  ): void => {
    const entry: ShortHeavyRainSnapshotEntry = {
      generation,
      code: generation === "modern" ? "VPBS50" : "VPOA50",
      title: b.title,
      kind: b.kind,
      eventId: b.eventId,
      serial: b.serial,
      issuedAt: b.issuedAt,
      transmittedAt: b.transmittedAt,
      editorialOffice: b.editorialOffice,
      sourceUrl: b.source.url,
    };
    if (b.kind !== "cancellation") {
      entry.issuanceAreas = b.issuanceAreas.map((a) => ({ ...a }));
    }
    record[b.source.url] = entry;
    fresh.add(b.source.url);
  };
  for (const b of data.bulletins) add(b, "modern");
  for (const b of data.legacyBulletins) add(b, "legacy");
  for (const [key, entry] of Object.entries(prev ?? {})) {
    if (key in record) continue;
    if (nowMs - Date.parse(entry.issuedAt) <= SHORT_HEAVY_RAIN_RETENTION_MS) {
      record[key] = {
        ...entry,
        ...(entry.issuanceAreas
          ? { issuanceAreas: entry.issuanceAreas.map((a) => ({ ...a })) }
          : {}),
      };
    }
  }
  const keys = Object.keys(record);
  if (keys.length > MAX_SEEN_SHORT_HEAVY_RAIN) {
    // Keep every fresh-confirmed entry plus the most recently
    // issued others, up to the cap. Fresh entries number at most
    // core's 8-document budget, so the cap always has room.
    const others = keys
      .filter((key) => !fresh.has(key))
      .sort(
        (a, b) =>
          Date.parse(record[b].issuedAt) - Date.parse(record[a].issuedAt) ||
          a.localeCompare(b),
      );
    const keep = new Set([
      ...fresh,
      ...others.slice(0, MAX_SEEN_SHORT_HEAVY_RAIN - fresh.size),
    ]);
    for (const key of keys) {
      if (!keep.has(key)) delete record[key];
    }
  }
  return record;
}

const NATIONWIDE_SCOPE_LABEL = "【全国取得・地点該当未判定】";

function shortHeavyRainEvent(
  b: AnyRainBulletin,
  generation: RainGeneration,
  data: ShortHeavyRainFeedRead,
): WatchEvent {
  const label =
    generation === "modern"
      ? "気象防災速報（記録的短時間大雨）"
      : "記録的短時間大雨情報（旧形式VPOA50）";
  const areas = b.kind === "cancellation" ? [] : b.issuanceAreas;
  // Titles stay bounded (Discord): list a few areas, summarize rest.
  const areaNames = areas.map((a) => a.name);
  const areaList =
    areaNames.length > 5
      ? `${areaNames.slice(0, 5).join("、")}、他${areaNames.length - 5}件`
      : areaNames.join("、");
  const lines: string[] = [];
  if (b.kind === "correction") {
    lines.push(
      `${label}の訂正電文を確認しました。訂正前の内容とは対象区域や` +
        "観測内容が変わっている場合があるため、この電文と最新の" +
        "公式情報を確認してください。",
    );
  }
  if (b.kind === "cancellation") {
    lines.push(
      `${label}の取消電文を確認しました。取消は安全・降雨の終了・` +
        "警報の解除を意味しません。最新の公式情報を確認してください。",
    );
  } else {
    lines.push(
      "記録的な短時間の大雨が観測されたとの速報です。浸水・洪水・" +
        "土砂災害に警戒し、自治体・気象庁の公式情報を確認してください。",
    );
    lines.push(
      `発表細分区域: ${areas.map((a) => `${a.name}（${a.code}）`).join("、")}`,
    );
    if (generation === "modern") {
      for (const o of (b as ModernRainBulletin & { kind: "published" | "correction" })
        .observations) {
        const amount =
          o.qualifier === "about"
            ? `約${o.millimeters}mm`
            : o.qualifier === "at-least"
              ? `${o.millimeters}mm以上`
              : `${o.millimeters}mm`;
        lines.push(
          o.kind === "analyzed"
            ? `解析雨量: ${o.location.name}${o.location.vicinity ? "付近" : ""}で` +
                `${o.endedAt}までの1時間に${amount}（${o.description}）`
            : `観測値: ${o.location.prefecture} ${o.location.name}` +
                `（アメダス${o.location.code}）で${o.endedAt}までの1時間に` +
                `${amount}（${o.description}）`,
        );
      }
    } else {
      lines.push(
        `公式発表文: ${(b as LegacyRainBulletin & { kind: "published" | "correction" }).officialHeadline}`,
      );
    }
    lines.push(
      "発表細分区域は観測地点そのものではなく、区域内のどこが" +
        "危険か・現在の降雨状況はこの情報では特定できません。",
    );
  }
  lines.push(`発表時刻: ${b.issuedAt}（${b.editorialOffice}）`);
  lines.push(
    "この電文に有効期限はありません。未掲載・取消・未取得は安全や" +
      "降雨の終了を意味しません。",
  );
  lines.push(
    "新形式（VPBS50）と旧形式（VPOA50）は並行配信されており、" +
      "同一事象かどうかは照合せず別電文として通知しています。",
  );
  const unchecked = data.uncheckedEntries + data.uncheckedLegacyEntries;
  if (unchecked > 0) {
    lines.push(
      `※フィード内の記録的短時間大雨関連電文のうち${unchecked}件は` +
        "未確認です。他の区域で発表がないとは言えません。",
    );
  }
  lines.push(
    "（発表細分区域と登録地点の対応はこの情報では判定できないため、" +
      "登録地点で絞り込まず通知しています）",
  );
  lines.push(`取得時刻: ${b.source.retrievedAt}`);
  return {
    kind: "short-heavy-rain",
    // Bulletin URL identity, per generation: re-diffing the same
    // bulletin is the same event (pending-queue dedupe included);
    // a correction/cancellation, and the parallel other-generation
    // bulletin, arrive under new URLs and are distinct events.
    key: `short-heavy-rain|${b.source.url}`,
    title:
      NATIONWIDE_SCOPE_LABEL +
      (b.kind === "correction"
        ? `訂正: ${label}: ${areaList}`
        : b.kind === "cancellation"
          ? `取消: ${label}`
          : `${label}: ${areaList}`),
    body: lines.join("\n"),
    source: b.source,
    occurredAt: b.issuedAt,
    // Urgency follows the existing tiers: a published/correction
    // bulletin reports observed extreme rain (~100mm/h class),
    // like a 大雨警報 / 竜巻注意 (normal). It is not critical like
    // a 竜巻目撃 / 特別警報: it is an observation report for a
    // subdivision area, nationwide and unfiltered, with the
    // parallel generation notifying separately, so the strongest
    // tier would double-ring for every bulletin while the
    // accompanying warnings carry their own tiers. A cancellation
    // is one step calmer (quiet, like a cleared warning) and is
    // never worded as an all-clear.
    urgency: b.kind === "cancellation" ? "quiet" : "normal",
  };
}

/**
 * Diff record short-heavy-rain bulletins against the previous
 * snapshot.
 *
 * Events: only a newly confirmed bulletin (its source URL not in
 * the previous snapshot), per generation -- a correction and a
 * cancellation are new URLs and notify once as such, and the
 * parallel modern/legacy bulletins each notify once labelled by
 * generation (crossGenerationIdentity never suppresses either).
 * Deliberately no event for: a bulletin first seen issued longer
 * than the retention window before its retrieval (feed residue;
 * these bulletins have no expiry, so without this an old bulletin
 * surfacing in the feed would notify as if current), a bulletin
 * disappearing from the feed, "no supported bulletin in feed",
 * "no record rain in inspected documents", and unchecked
 * entries -- none of those proves there is no rain, and none is
 * worded as safe. Baseline (first run, legacy state without a
 * shortHeavyRain snapshot, or an unbaselined flag) is silent
 * unless notifyInitial; notifyInitial notifies the bulletins
 * present at baseline that are still recent (same residue rule),
 * because the opt-in asks what is happening now and a recent
 * observed extreme-rain report is still relevant, while the
 * per-cycle fetch budget (8 documents) bounds any flood. Places
 * never filter these events: the issuance subdivision areas do
 * not correspond to a place's forecast area or municipality, so
 * suppressing by place could silence an observed extreme-rain
 * report. Notifications explicitly mark applicability as unknown
 * without naming registered places.
 */
function diffShortHeavyRain(
  prev: WatchState | null,
  data: ShortHeavyRainFeedRead,
  options: {
    notifyInitial?: boolean;
    baseline?: boolean;
  } = {},
): WatchEvent[] {
  const baseline =
    prev === null ||
    options.baseline === true ||
    prev.shortHeavyRain === undefined ||
    prev.baselined?.shortHeavyRain === false;
  const events: WatchEvent[] = [];
  const consider = (b: AnyRainBulletin, generation: RainGeneration): void => {
    const ageMs =
      Date.parse(b.source.retrievedAt) - Date.parse(b.issuedAt);
    if (ageMs > SHORT_HEAVY_RAIN_RETENTION_MS) return;
    if (baseline) {
      if (options.notifyInitial) {
        events.push(shortHeavyRainEvent(b, generation, data));
      }
      return;
    }
    if (!(b.source.url in prev!.shortHeavyRain!)) {
      events.push(shortHeavyRainEvent(b, generation, data));
    }
  };
  for (const b of data.bulletins) consider(b, "modern");
  for (const b of data.legacyBulletins) consider(b, "legacy");
  return events;
}


type VolcanoBulletinEntry = VolcanoObservations["bulletins"][number];
type VolcanoBulletin = VolcanoBulletinEntry["bulletin"];

const VOLCANO_STATES: VolcanoObservations["state"][] = [
  "bulletins-observed",
  "no-bulletin-in-feed",
  "no-operational-bulletin-in-sample",
];

/**
 * Bulletin file URL shape core getVolcanoObservations accepts.
 * The URL is the bulletin's identity (see VolcanoSnapshotEntry),
 * so a bulletin whose source URL is not a JMA VFVO50 file cannot
 * be deduped reliably and is refused rather than notified under
 * a guessed identity.
 */
const VOLCANO_URL_RE =
  /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_VFVO50_\d{6}\.xml$/u;

/**
 * Slack between a bulletin's source.retrievedAt and its report /
 * transmission / feed-update times. Core refuses bulletins
 * stamped in the future at parse time; a small slack avoids
 * refusing a bulletin whose retrieval stamp was taken just
 * before its own fetch finished, while a bulletin stamped long
 * after retrieval is contradictory and refused.
 */
const VOLCANO_TIME_SLACK_MS = 60_000;

/**
 * Retention for seen volcano bulletins. VFVO50 bulletins carry
 * no expiry (a warning state is superseded by later bulletins,
 * and this layer observes issuances only -- it never reconstructs
 * the current warning state), so the snapshot cannot prune on a
 * validUntil; instead an entry is kept while it is confirmed by
 * the current read, or was transmitted within this window
 * before `now`, and the record is capped at the most recent
 * MAX_SEEN_VOLCANO entries (fresh-confirmed entries are always
 * kept, so a bulletin still being fetched can never be pruned
 * and re-notified in a loop). The window is far longer than the
 * eqvol_l feed's residence time and the cap is far above core's
 * per-cycle fetch budget (8 documents), so a pruned entry is
 * one that has long left the feed: pruning cannot cause a
 * re-notification flood, and the worst case for a bulletin that
 * somehow reappears after pruning is a single repeat
 * notification, after which it is recorded again. A bulletin
 * first seen transmitted longer ago than this window before its
 * retrieval is feed residue and never notifies (see
 * diffVolcano).
 */
const VOLCANO_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SEEN_VOLCANO = 500;

/** Bounded display text as core guarantees it (no control chars). */
function isVolcanoDisplayText(v: unknown, maxLength = 240): v is string {
  return (
    typeof v === "string" &&
    v.trim().length > 0 &&
    v.length <= maxLength &&
    !CONTROL_CHARS.test(v)
  );
}

/**
 * ISO 8601 date-time whose calendar date actually exists.
 * isIsoDateTime alone accepts e.g. 2026-02-31 (Date.parse rolls
 * it over), which core refuses; a hand-built payload carrying
 * one is refused here too.
 */
function isVolcanoDateTime(v: unknown): v is string {
  if (!isIsoDateTime(v)) return false;
  const year = Number(v.slice(0, 4));
  const month = Number(v.slice(5, 7));
  const day = Number(v.slice(8, 10));
  const hour = Number(v.slice(11, 13));
  const minute = Number(v.slice(14, 16));
  const second = v[16] === ":" ? Number(v.slice(17, 19)) : 0;
  if (hour > 23 || minute > 59 || second > 60) return false;
  const epoch = Date.UTC(year, month - 1, day);
  const d = new Date(epoch);
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/** One Kind / LastKind pair as core guarantees it (2-digit code). */
function isVolcanoKind(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const k = v as { name?: unknown; code?: unknown };
  return (
    isVolcanoDisplayText(k.name) &&
    typeof k.code === "string" &&
    /^\d{2}$/u.test(k.code)
  );
}

/**
 * One area notice (対象火山 / 対象市町村等） as core guarantees
 * it: area name + code of the expected shape, a kind, and an
 * optional lastKind.
 */
function isVolcanoNotice(v: unknown, codeRe: RegExp): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const n = v as {
    area?: { name?: unknown; code?: unknown };
    kind?: unknown;
    lastKind?: unknown;
  };
  return (
    typeof n.area === "object" &&
    n.area !== null &&
    isVolcanoDisplayText(n.area.name) &&
    typeof n.area.code === "string" &&
    codeRe.test(n.area.code) &&
    isVolcanoKind(n.kind) &&
    (n.lastKind === undefined || isVolcanoKind(n.lastKind))
  );
}

/**
 * Shared field consistency for a volcano snapshot entry. A
 * withdrawn bulletin is minimal in core (no report time,
 * editorial office, volcano, or municipalities), so its entry
 * must carry none of those fields; an issued/corrected entry
 * must carry all of them, with the volcano code equal to the
 * event ID exactly as core requires. Anything else would let a
 * tampered state file fabricate (or swallow) a bulletin.
 */
function isVolcanoSnapshotFields(t: Partial<VolcanoSnapshotEntry>): boolean {
  if (
    t.status !== "issued" &&
    t.status !== "corrected" &&
    t.status !== "withdrawn"
  ) {
    return false;
  }
  if (typeof t.eventId !== "string" || !/^\d{3}$/u.test(t.eventId)) {
    return false;
  }
  if (!isVolcanoDisplayText(t.title)) return false;
  // issuedAt is Control.DateTime: transmission time, UTC, whole
  // seconds, exactly as core stamps it.
  if (
    typeof t.issuedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(t.issuedAt) ||
    !isVolcanoDateTime(t.issuedAt)
  ) {
    return false;
  }
  if (!isVolcanoDateTime(t.feedUpdatedAt)) return false;
  if (t.status === "withdrawn") {
    return (
      t.reportDateTime === undefined &&
      t.editorialOffice === undefined &&
      t.volcanoName === undefined &&
      t.volcanoCode === undefined &&
      t.kindName === undefined &&
      t.kindCode === undefined &&
      t.lastKindName === undefined &&
      t.lastKindCode === undefined &&
      t.municipalityCount === undefined
    );
  }
  return (
    isVolcanoDateTime(t.reportDateTime) &&
    // Transmission is a separate system clock (core accepts a
    // report time after it); no order is required here either,
    // or a core-accepted bulletin would fail direct-input checks.
    isVolcanoDisplayText(t.editorialOffice) &&
    isVolcanoDisplayText(t.volcanoName) &&
    t.volcanoCode === t.eventId &&
    isVolcanoDisplayText(t.kindName) &&
    typeof t.kindCode === "string" &&
    /^\d{2}$/u.test(t.kindCode) &&
    (t.lastKindName === undefined) === (t.lastKindCode === undefined) &&
    (t.lastKindName === undefined ||
      (isVolcanoDisplayText(t.lastKindName) &&
        typeof t.lastKindCode === "string" &&
        /^\d{2}$/u.test(t.lastKindCode))) &&
    Number.isInteger(t.municipalityCount) &&
    (t.municipalityCount as number) >= 0
  );
}

/** State-file / prev-snapshot entry check, key included. */
function isVolcanoSnapshotEntry(
  entry: unknown,
  key: string,
): entry is VolcanoSnapshotEntry {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return false;
  }
  const t = entry as Partial<VolcanoSnapshotEntry>;
  return (
    typeof t.sourceUrl === "string" &&
    // The record key must be the identity the entry itself
    // carries; a mismatched key would corrupt the next diff (a
    // seen bulletin re-notified, or a new one swallowed).
    t.sourceUrl === key &&
    VOLCANO_URL_RE.test(t.sourceUrl) &&
    isVolcanoSnapshotFields(t)
  );
}

/**
 * Shape + consistency check for volcano data handed to
 * diffState/snapshotState. Core getVolcanoObservations
 * guarantees this; a hand-built payload that does not is
 * refused loudly (neither function has a Result channel), never
 * read as "no volcano warning" and never allowed to advance
 * state. Counts must agree (bulletins + nonOperationalSkipped
 * = documentsFetched, truncated exactly when matchingDocuments
 * exceeds documentsFetched, core's 8-document fetch budget),
 * the feed state must agree with what was actually inspected,
 * bulletins must be in core's feed-update order, and each
 * bulletin must be internally consistent (event ID = volcano
 * code, municipality codes unique, report / transmission /
 * feed-update / retrieval times in order). An exercise
 * （訓練/試験） bulletin is refused: core excludes them, so one
 * appearing here must never reach a notification as a real
 * volcano bulletin.
 */
function isVolcanoObservations(d: unknown): d is VolcanoObservations {
  if (typeof d !== "object" || d === null || Array.isArray(d)) return false;
  const data = d as Partial<VolcanoObservations>;
  const isCount = (v: unknown): v is number =>
    Number.isInteger(v) && (v as number) >= 0;
  if (
    !VOLCANO_STATES.includes(data.state as VolcanoObservations["state"]) ||
    !Array.isArray(data.bulletins) ||
    !isCount(data.feedEntriesChecked) ||
    !isCount(data.matchingDocuments) ||
    !isCount(data.documentsFetched) ||
    !isCount(data.nonOperationalSkipped) ||
    typeof data.truncated !== "boolean" ||
    typeof data.interpretation !== "string" ||
    data.interpretation.trim() === "" ||
    CONTROL_CHARS.test(data.interpretation)
  ) {
    return false;
  }
  if (
    // Core inspects at most 8 documents per read.
    data.documentsFetched > 8 ||
    data.documentsFetched > data.matchingDocuments ||
    data.matchingDocuments > data.feedEntriesChecked ||
    data.truncated !== data.matchingDocuments > data.documentsFetched ||
    data.nonOperationalSkipped > data.documentsFetched ||
    data.bulletins.length !==
      data.documentsFetched - data.nonOperationalSkipped ||
    // A matching document is always fetched at least once
    // (core's limit is at least 1).
    (data.matchingDocuments > 0 && data.documentsFetched === 0)
  ) {
    return false;
  }
  // State must agree with the inspected documents: bulletins
  // present is the only "bulletins-observed"; no matching
  // document at all is the only "no-bulletin-in-feed"; matching
  // documents that were all non-operational is neither, and is
  // never read as "no warning / safe".
  const expectedState =
    data.bulletins.length > 0
      ? "bulletins-observed"
      : data.matchingDocuments === 0
        ? "no-bulletin-in-feed"
        : "no-operational-bulletin-in-sample";
  if (data.state !== expectedState) return false;
  const seen = new Set<string>();
  let prevFeedUpdatedMs = Number.POSITIVE_INFINITY;
  for (const entry of data.bulletins) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return false;
    }
    const e = entry as Partial<VolcanoBulletinEntry>;
    const b = e.bulletin as Partial<VolcanoBulletin> | undefined;
    if (
      typeof b !== "object" ||
      b === null ||
      Array.isArray(b) ||
      !isVolcanoDateTime(e.feedUpdatedAt) ||
      !isValidAttribution(e.source) ||
      // Core stamps every bulletin source as 気象庁.
      e.source.name !== "気象庁" ||
      !VOLCANO_URL_RE.test(e.source.url) ||
      seen.has(e.source.url)
    ) {
      return false;
    }
    seen.add(e.source.url);
    // Core returns bulletins in feed-update order (newest
    // first); a reordered payload is not core output.
    const feedUpdatedMs = Date.parse(e.feedUpdatedAt);
    if (feedUpdatedMs > prevFeedUpdatedMs) return false;
    prevFeedUpdatedMs = feedUpdatedMs;
    const retrievedMs = Date.parse(e.source.retrievedAt);
    if (
      feedUpdatedMs > retrievedMs + VOLCANO_TIME_SLACK_MS ||
      // Flatten to the snapshot shape and reuse its consistency
      // rules (status, event ID, title, transmission format,
      // and withdrawn minimality).
      !isVolcanoSnapshotFields({
        status: b.status,
        eventId: b.eventId,
        title: b.title,
        issuedAt: b.issuedAt,
        feedUpdatedAt: e.feedUpdatedAt,
        ...(b.status === "withdrawn"
          ? {}
          : {
              reportDateTime: (b as { reportDateTime?: string })
                .reportDateTime,
              editorialOffice: (b as { editorialOffice?: string })
                .editorialOffice,
              volcanoName: (b as { volcano?: { area?: { name?: string } } })
                .volcano?.area?.name,
              volcanoCode: (b as { volcano?: { area?: { code?: string } } })
                .volcano?.area?.code,
              kindName: (b as { volcano?: { kind?: { name?: string } } })
                .volcano?.kind?.name,
              kindCode: (b as { volcano?: { kind?: { code?: string } } })
                .volcano?.kind?.code,
              lastKindName: (
                b as { volcano?: { lastKind?: { name?: string } } }
              ).volcano?.lastKind?.name,
              lastKindCode: (
                b as { volcano?: { lastKind?: { code?: string } } }
              ).volcano?.lastKind?.code,
              municipalityCount: Array.isArray(
                (b as { municipalities?: unknown }).municipalities,
              )
                ? ((b as { municipalities: unknown[] }).municipalities
                    .length as number)
                : undefined,
            }),
      } as Partial<VolcanoSnapshotEntry>) ||
      Date.parse(b.issuedAt as string) >
        retrievedMs + VOLCANO_TIME_SLACK_MS ||
      // The feed entry cannot predate the bulletin it carries
      // (beyond clock slack).
      feedUpdatedMs <
        Date.parse(b.issuedAt as string) - VOLCANO_TIME_SLACK_MS
    ) {
      return false;
    }
    if (b.status === "withdrawn") {
      // Core's withdrawn bulletin is minimal and its source
      // carries no publishedAt; extra fields would let a
      // withdrawal masquerade as a full bulletin.
      const w = b as Record<string, unknown>;
      if (
        w.reportDateTime !== undefined ||
        w.editorialOffice !== undefined ||
        w.volcano !== undefined ||
        w.municipalities !== undefined ||
        e.source.publishedAt !== undefined
      ) {
        return false;
      }
      continue;
    }
    const full = b as Exclude<VolcanoBulletin, { status: "withdrawn" }>;
    if (
      // Core stamps the bulletin source with its ReportDateTime.
      e.source.publishedAt !== full.reportDateTime ||
      Date.parse(full.reportDateTime) > retrievedMs + VOLCANO_TIME_SLACK_MS ||
      !isVolcanoNotice(full.volcano, /^\d{3}$/u) ||
      !Array.isArray(full.municipalities)
    ) {
      return false;
    }
    const municipalityCodes = new Set<string>();
    for (const m of full.municipalities) {
      if (!isVolcanoNotice(m, /^\d{7}$/u)) return false;
      if (municipalityCodes.has(m.area.code)) return false;
      municipalityCodes.add(m.area.code);
    }
  }
  return true;
}

/**
 * Snapshot record for freshly fetched volcano data, merged
 * over the previous record under the bounded retention rule
 * (see VOLCANO_RETENTION_MS). Fail-closed retention: a previous
 * entry inside the window is kept even when this read did not
 * confirm it again -- disappearance from the feed, an empty
 * feed, a truncated read, and an all-non-operational read
 * prove nothing about a seen bulletin, and dropping it would
 * re-notify it if it reappears. Entries confirmed by this read
 * are always kept, whatever their age, so pruning can never
 * make a still-fetched bulletin re-notify.
 */
function snapshotVolcano(
  data: VolcanoObservations,
  prev: Record<string, VolcanoSnapshotEntry> | undefined,
  now: Date,
): Record<string, VolcanoSnapshotEntry> {
  const nowMs = now.getTime();
  const fresh = new Set<string>();
  const record: Record<string, VolcanoSnapshotEntry> = {};
  for (const { bulletin: b, feedUpdatedAt, source } of data.bulletins) {
    const entry: VolcanoSnapshotEntry = {
      status: b.status,
      eventId: b.eventId,
      title: b.title,
      issuedAt: b.issuedAt,
      feedUpdatedAt,
      sourceUrl: source.url,
    };
    if (b.status !== "withdrawn") {
      entry.reportDateTime = b.reportDateTime;
      entry.editorialOffice = b.editorialOffice;
      entry.volcanoName = b.volcano.area.name;
      entry.volcanoCode = b.volcano.area.code;
      entry.kindName = b.volcano.kind.name;
      entry.kindCode = b.volcano.kind.code;
      if (b.volcano.lastKind !== undefined) {
        entry.lastKindName = b.volcano.lastKind.name;
        entry.lastKindCode = b.volcano.lastKind.code;
      }
      entry.municipalityCount = b.municipalities.length;
    }
    record[source.url] = entry;
    fresh.add(source.url);
  }
  for (const [key, entry] of Object.entries(prev ?? {})) {
    if (key in record) continue;
    if (nowMs - Date.parse(entry.issuedAt) <= VOLCANO_RETENTION_MS) {
      record[key] = { ...entry };
    }
  }
  const keys = Object.keys(record);
  if (keys.length > MAX_SEEN_VOLCANO) {
    // Keep every fresh-confirmed entry plus the most recently
    // transmitted others, up to the cap. Fresh entries number
    // at most core's 8-document budget, so the cap always has
    // room.
    const others = keys
      .filter((key) => !fresh.has(key))
      .sort(
        (a, b) =>
          Date.parse(record[b].issuedAt) - Date.parse(record[a].issuedAt) ||
          a.localeCompare(b),
      );
    const keep = new Set([
      ...fresh,
      ...others.slice(0, MAX_SEEN_VOLCANO - fresh.size),
    ]);
    for (const key of keys) {
      if (!keep.has(key)) delete record[key];
    }
  }
  return record;
}

function volcanoEvent(
  entry: VolcanoBulletinEntry,
  data: VolcanoObservations,
): WatchEvent {
  const b = entry.bulletin;
  const lines: string[] = [];
  let title: string;
  let urgency: NotificationUrgency;
  if (b.status === "withdrawn") {
    // A withdrawal is worded only as a withdrawn bulletin
    // confirmed: never as a warning lifted, an all-clear, or
    // an end of activity, none of which this observation can
    // assert. (The words for those claims are kept out of the
    // whole event text, not merely negated.)
    title = `噴火警報・予報電文の取消確認: イベント${b.eventId}`;
    lines.push(
      "噴火警報・予報電文の取消電文を確認しました。" +
        `対象イベントID: ${b.eventId} / 電文タイトル: ${b.title}`,
    );
    lines.push(`電文送信時刻: ${b.issuedAt}`);
    urgency = "quiet";
  } else {
    const label = "噴火警報・予報";
    title =
      (b.status === "corrected" ? `訂正: ${label}: ` : `${label}: `) +
      `${b.volcano.area.name} ${b.volcano.kind.name}`;
    if (b.status === "corrected") {
      lines.push(
        `${label}の訂正電文を確認しました。訂正前の内容とは対象火山や` +
          "区分・対象市町村等が変わっている場合があるため、この電文と" +
          "最新の公式情報を確認してください。",
      );
    }
    lines.push(
      `対象火山: ${b.volcano.area.name}（${b.volcano.area.code}） / ` +
        `区分: ${b.volcano.kind.name}（コード${b.volcano.kind.code}）` +
        (b.volcano.lastKind !== undefined
          ? ` / 前回区分: ${b.volcano.lastKind.name}` +
            `（コード${b.volcano.lastKind.code}）`
          : ""),
    );
    if (b.municipalities.length === 0) {
      lines.push(
        "対象市町村等の記載はありません。記載がないことは現在の" +
          "警戒状態を示すものではありません。",
      );
    } else {
      // Bounded list: name the first few municipalities with
      // their kind, summarize the rest by count.
      const shown = b.municipalities.slice(0, 10);
      const rest = b.municipalities.length - shown.length;
      lines.push(
        `対象市町村等（${b.municipalities.length}件）: ` +
          shown
            .map((m) => `${m.area.name}（${m.kind.name}）`)
            .join("、") +
          (rest > 0 ? `、他${rest}件` : ""),
      );
      lines.push(
        "対象市町村等として記載された区域であり、市町村全域が" +
          "警戒範囲とは限りません。",
      );
    }
    lines.push(
      `発表時刻: ${b.reportDateTime}（${b.editorialOffice}） / ` +
        `電文送信時刻: ${b.issuedAt}`,
    );
    // Urgency follows the existing tiers, read only from what
    // the volcano kind name explicitly says: レベル5/レベル５
    // or （避難） is the evacuation tier, like a 特別警報 /
    // 大津波警報 (critical). Everything else -- including an
    // unknown kind name -- is normal, never quiet: an
    // unrecognized volcano product must not be silenced, and
    // no lower tier is guessed from the kind code.
    urgency = /レベル[\s　]*[5５]|（避難）/u.test(b.volcano.kind.name)
      ? "critical"
      : "normal";
  }
  if (data.truncated) {
    lines.push(
      `※フィード内の噴火警報・予報電文のうち一部のみ確認しています` +
        `（対象${data.matchingDocuments}件中${data.documentsFetched}件取得）。` +
        "他の火山で発表がないとは言えません。",
    );
  }
  if (data.nonOperationalSkipped > 0) {
    lines.push(
      `※確認した電文のうち訓練・試験等の${data.nonOperationalSkipped}件は` +
        "対象外として除いています。",
    );
  }
  lines.push(
    "（対象市町村等と登録地点の対応はこの情報では判定できないため、" +
      "登録地点で絞り込まず通知しています）",
  );
  lines.push(
    b.status === "withdrawn"
      ? "これは取消電文の確認であり、現在の警戒状態を示すものでは" +
          "ありません。最新の公式情報を確認してください。"
      : "これは電文の発表を確認したもので、現在の警戒状態や安全を" +
          "示すものではありません。最新の公式情報を確認してください。",
  );
  lines.push(`フィード更新時刻: ${entry.feedUpdatedAt}`);
  lines.push(`取得時刻: ${entry.source.retrievedAt}`);
  lines.push(`出典: 気象庁 ${entry.source.url}`);
  return {
    kind: "volcano",
    // Bulletin URL identity: re-diffing the same bulletin is
    // the same event (pending-queue dedupe included); a
    // correction/withdrawal arrives under a new URL and is a
    // distinct event.
    key: `volcano|${entry.source.url}`,
    title: NATIONWIDE_SCOPE_LABEL + title,
    body: lines.join("\n"),
    source: entry.source,
    occurredAt: b.status === "withdrawn" ? b.issuedAt : b.reportDateTime,
    urgency,
  };
}

/**
 * Diff volcano bulletins against the previous snapshot.
 *
 * Events: only a newly confirmed bulletin (its source URL not
 * in the previous snapshot) -- an issued bulletin, a correction
 * (a new URL, marked 訂正）, and a withdrawal (quiet, never
 * worded as a warning lifted / all-clear / end of activity).
 * Deliberately no event for: a bulletin first seen transmitted
 * longer than the retention window before its retrieval (feed
 * residue; these bulletins have no expiry, so without this an
 * old bulletin surfacing in the feed would notify as if
 * current), a bulletin disappearing from the feed, "no
 * bulletin in feed", an all-non-operational sample, and a
 * truncated read -- none of those proves anything about the
 * current warning state, and none is worded as safe. Baseline
 * (first run, legacy state without a volcano snapshot, or an
 * unbaselined flag) is silent unless notifyInitial;
 * notifyInitial notifies the bulletins present at baseline
 * that are still recent (same residue rule), because the
 * opt-in asks what was just issued and core's per-cycle fetch
 * budget (8 documents) bounds any flood. Places never filter
 * these events: the bulletin names municipalities, but whether
 * a registered place is inside the warned scope cannot be
 * judged from that granularity, so suppressing by place could
 * silence a volcano alert. Notifications explicitly mark
 * applicability as unknown without naming registered places.
 */
function diffVolcano(
  prev: WatchState | null,
  data: VolcanoObservations,
  options: {
    notifyInitial?: boolean;
    baseline?: boolean;
  } = {},
): WatchEvent[] {
  const baseline =
    prev === null ||
    options.baseline === true ||
    prev.volcano === undefined ||
    prev.baselined?.volcano === false;
  const events: WatchEvent[] = [];
  for (const entry of data.bulletins) {
    const ageMs =
      Date.parse(entry.source.retrievedAt) -
      Date.parse(entry.bulletin.issuedAt);
    if (ageMs > VOLCANO_RETENTION_MS) continue;
    if (baseline) {
      if (options.notifyInitial) {
        events.push(volcanoEvent(entry, data));
      }
      continue;
    }
    if (!(entry.source.url in prev!.volcano!)) {
      events.push(volcanoEvent(entry, data));
    }
  }
  return events;
}

/**
 * Diff a previous snapshot against freshly fetched data.
 * `prev === null` means first run (baseline): no events unless
 * `notifyInitial` is set, so starting the watcher does not flood.
 *
 * Warnings bulletin identity (B1): pass the current bulletin as
 * `options.warningsBulletin` and record it with
 * `snapshotState(..., warningsBulletin)` so the next diff can
 * compare. When the previous snapshot carries an identity, a
 * missing current identity, an older bulletin, or a same-time
 * bulletin whose warning set differs is held as unknown: no
 * warning-new / warning-cleared events at all (other sources
 * still diff), never an all-clear. A legacy snapshot without an
 * identity re-baselines only the cleared side against the first
 * identified bulletin (new warnings still notify). Passing no
 * identity on either side keeps the historical diff for backward
 * compatibility. The `warnings` array must be the complete set
 * for the same selection scope as the previous snapshot;
 * identity proves comparability in time, not area coverage
 * (pollOnce additionally proves coverage from the area master).
 */
export function diffState(
  prev: WatchState | null,
  warnings: WarningItem[],
  quakes: Quake[],
  sources: { warnings: SourceInfo; quakes: SourceInfo ;},
  options: {
    notifyInitial?: boolean;
    lang?: WarningLocale;
    /**
     * Treat warnings as a first run (configuration changed): no
     * new/cleared diff, only notifyInitial events if requested.
     */
    warningsBaseline?: boolean;
    /** Same as warningsBaseline, for quakes. */
    quakesBaseline?: boolean;
    /**
     * Identity of the bulletin the `warnings` list was taken from
     * (B1, see the diffState doc). Optional for backward
     * compatibility; required to clear warnings recorded under a
     * bulletin identity.
     */
    warningsBulletin?: WarningsBulletinSnapshot;
    /**
     * Why municipality-level status is unknown for the bulletin
     * the `warnings` list was taken from (no usable 市町村等
     * block), when it is: warning events then carry it as
     * WatchEvent.municipalityUnknown so a forecast-area notice is
     * never read as a municipality-level all-clear. Omit when
     * municipality data was present (absence asserts nothing).
     */
    warningsMunicipalityUnknown?: string;
    /**
     * Registered places: only events related to a place are
     * returned, tagged with the matched place name(s) as one event
     * (see RegisteredPlace). Absent = current nationwide behavior.
     */
    places?: RegisteredPlace[];
    /**
     * Freshly fetched tsunami state + its attribution. Optional for
     * backward compatibility: omitting it diffs warnings/quakes
     * only (pollOnce always fetches it). Tsunami events are never
     * filtered by places/area (see module comment).
     */
    tsunami?: { data: TsunamiData; source: SourceInfo };
    /** Treat tsunami as a first run (no trustworthy baseline yet). */
    tsunamiBaseline?: boolean;
    /**
     * Freshly fetched typhoon state + its attribution. Optional
     * for backward compatibility: omitting it diffs
     * warnings/quakes/tsunami only (pollOnce fetches it, throttled
     * to TYPHOON_POLL_INTERVAL_SEC). Typhoon
     * events are never filtered by places/area (see diffTyphoons);
     * registered places are tagged with the centre distance when
     * the bulletin gives a centre.
     */
    typhoons?: { data: TyphoonsData; source: SourceInfo };
    /** Treat typhoons as a first run (no trustworthy baseline yet). */
    typhoonsBaseline?: boolean;
    /**
     * Freshly fetched tornado feed read + its attribution.
     * Optional for backward compatibility: omitting it diffs the
     * other sources only (pollOnce does not fetch tornadoes yet).
     * Tornado events are never filtered by places/area (see
     * diffTornado); each event carries its bulletin's own source.
     */
    tornado?: { data: TornadoFeedRead; source: SourceInfo };
    /** Treat tornado as a first run (no trustworthy baseline yet). */
    tornadoBaseline?: boolean;
    /**
     * Freshly fetched record short-heavy-rain feed read + its
     * attribution. Optional for backward compatibility: omitting
     * it diffs the other sources only (pollOnce fetches it every
     * cycle; direct diffState callers may omit it). Events are
     * never filtered by places/area (see
     * diffShortHeavyRain); each event carries its bulletin's own
     * source.
     */
    shortHeavyRain?: { data: ShortHeavyRainFeedRead; source: SourceInfo };
    /** Treat short-heavy-rain as a first run (no baseline yet). */
    shortHeavyRainBaseline?: boolean;
    /**
     * Freshly fetched volcano observations + their attribution.
     * Optional for backward compatibility: omitting it diffs
     * the other sources only (pollOnce fetches it every cycle;
     * direct diffState callers may omit it). Events are never
     * filtered by places/area (see diffVolcano); each event
     * carries its bulletin's own
     * source.
     */
    volcano?: { data: VolcanoObservations; source: SourceInfo };
    /** Treat volcano as a first run (no baseline yet). */
    volcanoBaseline?: boolean;
  } = {},
): WatchEvent[] {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("options must be an object");
  }
  // Boolean options must be booleans: a truthy string like "false"
  // would otherwise silently baseline a source (suppressing its
  // new/cleared events) or flood the first run with notifyInitial.
  for (const key of [
    "notifyInitial",
    "warningsBaseline",
    "quakesBaseline",
    "tsunamiBaseline",
    "typhoonsBaseline",
    "tornadoBaseline",
    "shortHeavyRainBaseline",
    "volcanoBaseline",
  ] as const) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") {
      throw new TypeError(
        `${key} must be a boolean, got ${typeof options[key]}`,
      );
    }
  }
  // No Result channel: an unknown lang would crash inside the i18n
  // dictionary lookup (or mislabel the message), so reject it loudly.
  if (options.lang !== undefined && !isWarningLocale(options.lang)) {
    throw new TypeError(`lang must be one of ja | easy | en, got ${String(options.lang)}`);
  }
  if (!isWarningItemList(warnings) || !isQuakeList(quakes)) {
    throw new TypeError(
      "warnings and quakes must be arrays of well-formed WarningItem / Quake entries",
    );
  }
  if (
    options.tsunami !== undefined &&
    (!isTsunamiData(options.tsunami.data) ||
      !isValidAttribution(options.tsunami.source))
  ) {
    throw new TypeError(
      "options.tsunami must carry well-formed TsunamiData and " +
        "attribution {name, url, retrievedAt}",
    );
  }
  if (
    options.typhoons !== undefined &&
    (!isTyphoonsData(options.typhoons.data) ||
      !isValidAttribution(options.typhoons.source))
  ) {
    throw new TypeError(
      "options.typhoons must carry well-formed TyphoonsData and " +
        "attribution {name, url, retrievedAt}",
    );
  }
  if (
    options.tornado !== undefined &&
    (!isTornadoFeedRead(options.tornado.data) ||
      !isValidAttribution(options.tornado.source))
  ) {
    throw new TypeError(
      "options.tornado must carry well-formed TornadoFeedRead and " +
        "attribution {name, url, retrievedAt}",
    );
  }
  if (
    options.shortHeavyRain !== undefined &&
    (!isShortHeavyRainFeedRead(options.shortHeavyRain.data) ||
      !isValidAttribution(options.shortHeavyRain.source))
  ) {
    throw new TypeError(
      "options.shortHeavyRain must carry well-formed " +
        "ShortHeavyRainFeedRead and attribution {name, url, retrievedAt}",
    );
  }
  if (
    options.volcano !== undefined &&
    (!isVolcanoObservations(options.volcano.data) ||
      !isValidAttribution(options.volcano.source))
  ) {
    throw new TypeError(
      "options.volcano must carry well-formed " +
        "VolcanoObservations and attribution {name, url, retrievedAt}",
    );
  }
  if (
    !isValidAttribution(sources?.warnings) ||
    !isValidAttribution(sources?.quakes)
  ) {
    throw new TypeError(
      "sources.warnings/quakes must carry attribution {name, url, " +
        "retrievedAt} with non-empty name/url and a valid retrievedAt date",
    );
  }
  // No Result channel: an invalid places list must not silently
  // degrade to notify-all/none, so reject it loudly like lang.
  let places: RegisteredPlace[] | undefined;
  if (options.places !== undefined) {
    const invalid = validatePlaces(options.places);
    if (invalid) throw new TypeError(invalid);
    places = normalizePlaces(options.places);
  }
  // Direct diffState has no bulletin master, so a municipality
  // place can be scoped only by codes in the configuration
  // itself. When a municipality warning in this diff could match
  // the place but the configuration cannot prove which
  // prefecture's municipality it is (name-only area + name-only
  // municipality, a broad short code prefix, or numeric area /
  // municipality codes that disagree), reject loudly instead of
  // matching a same-named municipality in another prefecture or
  // silently dropping the warning. pollOnce resolves name
  // queries against the bulletin master, so name-only places
  // stay usable there.
  if (places) {
    const municipalityWarnings = [
      ...warnings,
      ...Object.values(prev?.warnings ?? {}),
    ].filter((w) => w.granularity === "municipality");
    for (const place of places) {
      if (place.municipality === undefined) continue;
      const municipality = place.municipality;
      const couldMatch = municipalityWarnings.some(
        (w) =>
          w.areaName.includes(municipality) ||
          (w.areaCode ?? "").startsWith(municipality),
      );
      if (!couldMatch) continue;
      const numericMunicipality = /^\d+$/.test(municipality);
      const areaPrefix = placeAreaPrefecturePrefix(place.area);
      const unprovable = numericMunicipality
        ? municipality.length < 5 ||
          (/^\d+$/.test(place.area) &&
            areaPrefix !== municipality.slice(0, 2))
        : areaPrefix === undefined;
      if (unprovable) {
        throw new TypeError(
          `registered place "${place.name}": municipality ` +
            `"${municipality}" with forecast area "${place.area}" ` +
            `cannot be scoped to one prefecture by diffState ` +
            `(no bulletin master), so a same-named municipality ` +
            `in another prefecture cannot be told apart; specify ` +
            `the forecast area or the municipality by code ` +
            `(e.g. area "140000" or municipality "1410030"), or ` +
            `use pollOnce, which resolves names against the ` +
            `bulletin master`,
        );
      }
    }
  }
  if (
    options.warningsMunicipalityUnknown !== undefined &&
    !isWarningMunicipalityReason(options.warningsMunicipalityUnknown)
  ) {
    throw new TypeError(
      "options.warningsMunicipalityUnknown must be a non-empty " +
        "reason string when present",
    );
  }
  if (
    options.warningsBulletin !== undefined &&
    !isWarningsBulletinSnapshot(options.warningsBulletin)
  ) {
    throw new TypeError(
      "options.warningsBulletin must carry {reportDateTime, sourceUrl} " +
        "with a parseable report time and a non-empty source URL",
    );
  }
  if (
    prev?.warningsBulletin !== undefined &&
    !isWarningsBulletinSnapshot(prev.warningsBulletin)
  ) {
    throw new TypeError(
      "prev.warningsBulletin is malformed: expected {reportDateTime, " +
        "sourceUrl} with a parseable report time and a non-empty source URL",
    );
  }
  // B1 bulletin-identity gate for direct diffState use (pollOnce
  // applies its own gate, including area-coverage proof, before
  // calling diffWarnings). Hold = emit no warning events and let
  // the caller keep the previous snapshot; it is never worded as
  // an all-clear. Baseline cycles are exempt, as in pollOnce.
  let warningsHeld = false;
  // The low-level diff API has no verified transmission clock and cannot
  // release the persisted hold. pollOnce implements the recovery contract.
  let warningsSuppressCleared = prev?.warningsUnknownOrderObservedAt !== undefined;
  if (prev !== null && options.warningsBaseline !== true) {
    const prevBulletin = prev.warningsBulletin;
    const currentBulletin = options.warningsBulletin;
    if (prevBulletin !== undefined && currentBulletin === undefined) {
      warningsHeld = true;
    } else if (prevBulletin !== undefined && currentBulletin !== undefined) {
      const prevMs = Date.parse(prevBulletin.reportDateTime);
      const currentMs = Date.parse(currentBulletin.reportDateTime);
      if (currentMs < prevMs) {
        warningsHeld = true;
      } else if (currentMs === prevMs) {
        const currentKeys = new Set(warnings.map((w) => warningKey(w)));
        const prevKeys = Object.keys(prev.warnings);
        if (
          currentKeys.size !== prevKeys.length ||
          prevKeys.some((key) => !currentKeys.has(key))
        ) {
          warningsHeld = true;
        }
      }
    } else if (prevBulletin === undefined && currentBulletin !== undefined) {
      warningsSuppressCleared = true;
    }
  }
  // Without a bulletin master, a same-name municipality carrying
  // an unproven code may still be the previous warning. Do not turn
  // an identity gap into a release, or suppress unrelated sources.
  const unknownMunicipalityNames = new Set(
    places?.some((place) => place.municipality !== undefined)
      ? warnings.filter((w) =>
          w.granularity === "municipality" &&
          municipalityWarningPrefix(w.areaCode) === undefined,
        ).map((w) => w.areaName)
      : [],
  );
  const directClearedKeys = unknownMunicipalityNames.size > 0 && prev
    ? new Set(Object.entries(prev.warnings)
        .filter(([, w]) => w.granularity !== "municipality" ||
          !unknownMunicipalityNames.has(w.areaName))
        .map(([key]) => key))
    : undefined;
  const lang = options.lang ?? "ja";
  return [
    ...(warningsHeld
      ? []
      : diffWarnings(prev, warnings, sources.warnings, {
          notifyInitial: options.notifyInitial,
          lang,
          baseline: options.warningsBaseline,
          places,
          suppressCleared: warningsSuppressCleared,
          clearedKeys: directClearedKeys,
          municipalityUnknown: options.warningsMunicipalityUnknown,
        })),
    ...diffQuakes(prev, quakes, sources.quakes, {
      notifyInitial: options.notifyInitial,
      baseline: options.quakesBaseline,
      places,
    }),
    ...(options.tsunami
      ? diffTsunami(prev, options.tsunami.data, options.tsunami.source, {
          notifyInitial: options.notifyInitial,
          baseline: options.tsunamiBaseline,
          places,
          clearanceUnconfirmed: prev?.tsunamiUnknownOrderObservedAt !== undefined,
        })
      : []),
    ...(options.typhoons
      ? diffTyphoons(prev, options.typhoons.data, options.typhoons.source, {
          notifyInitial: options.notifyInitial,
          baseline: options.typhoonsBaseline,
          places,
          // Only pollOnce can verify an end beyond the recorded hold.
          endUnconfirmed: prev?.typhoonUnknownOrderObservedAt !== undefined,
        })
      : []),
    ...(options.tornado
      ? diffTornado(prev, options.tornado.data, {
          notifyInitial: options.notifyInitial,
          baseline: options.tornadoBaseline,
          places,
        })
      : []),
    ...(options.shortHeavyRain
      ? diffShortHeavyRain(prev, options.shortHeavyRain.data, {
          notifyInitial: options.notifyInitial,
          baseline: options.shortHeavyRainBaseline,
        })
      : []),
    ...(options.volcano
      ? diffVolcano(prev, options.volcano.data, {
          notifyInitial: options.notifyInitial,
          baseline: options.volcanoBaseline,
        })
      : []),
  ];
}

// Missing optional JMA codes can change a key without changing the warning.
function warningKeyTransitions(
  prev: Record<string, WarningSnapshotEntry>,
  current: Map<string, WarningItem>,
): { coveredOld: Set<string>; continuedNew: Set<string>; ambiguousOld: Set<string> } {
  const candidates = new Map<string, string[]>();
  const newMatches = new Map<string, number>();
  const sameIdentity = (aCode: string | undefined, bCode: string | undefined, a: string, b: string) =>
    aCode !== undefined && bCode !== undefined ? aCode === bCode : a === b;
  for (const [oldKey, old] of Object.entries(prev)) {
    if (current.has(oldKey)) continue;
    for (const [newKey, item] of current) {
      if (
        (old.granularity ?? "forecast-area") === (item.granularity ?? "forecast-area") &&
        sameIdentity(old.areaCode, item.areaCode, old.areaName, item.areaName) &&
        sameIdentity(old.kindCode, item.kindCode, old.kindName, item.kindName)
      ) {
        const matches = candidates.get(oldKey) ?? [];
        matches.push(newKey);
        candidates.set(oldKey, matches);
        newMatches.set(newKey, (newMatches.get(newKey) ?? 0) + 1);
      }
    }
  }
  const coveredOld = new Set(candidates.keys());
  const continuedNew = new Set<string>();
  const ambiguousOld = new Set<string>();
  for (const [oldKey, matches] of candidates) {
    const newKey = matches[0];
    if (matches.length === 1 && newKey !== undefined && newMatches.get(newKey) === 1 &&
        !Object.hasOwn(prev, newKey) &&
        // A name alone must not silently reassign any geographic code.
        prev[oldKey]?.areaCode === current.get(newKey)?.areaCode) continuedNew.add(newKey);
    else ambiguousOld.add(oldKey);
  }
  return { coveredOld, continuedNew, ambiguousOld };
}

/** Warning-only diff (pollOnce uses it when the quake fetch failed). */
function diffWarnings(
  prev: WatchState | null,
  warnings: WarningItem[],
  source: SourceInfo,
  options: {
    notifyInitial?: boolean;
    lang?: WarningLocale;
    baseline?: boolean;
    places?: RegisteredPlace[];
    /** Municipality codes per place, resolved/scoped by pollOnce. */
    placeMunicipalityCodes?: Map<string, Set<string>>;
    /** Suppress every cleared event (legacy snapshot re-baseline). */
    suppressCleared?: boolean;
    /**
     * When present, only these previous keys may clear: pollOnce
     * includes a key only when the newer bulletin proves it covers
     * that area at that granularity (B1).
     */
    clearedKeys?: Set<string>;
    /** See WatchEvent.municipalityUnknown. */
    municipalityUnknown?: string;
  } = {},
): WatchEvent[] {
  const lang = options.lang ?? "ja";
  const events: WatchEvent[] = [];
  const currentWarnings = new Map(warnings.map((w) => [warningKey(w), w]));
  // With places configured, a warning related to no place is not
  // notified (it still advances the snapshot in pollOnce, so it
  // cannot re-notify later). Cleared events match the same way, so
  // a place is told about the end of a warning it was told about.
  const push = (
    kind: "warning-new" | "warning-cleared",
    key: string,
    w: WarningSnapshotEntry,
  ) => {
    const names = warningPlaceNames(options.places, w, options.placeMunicipalityCodes);
    if (names !== undefined && names.length === 0) return;
    events.push(
      warningEvent(kind, key, w, source, lang, names, options.municipalityUnknown),
    );
  };
  if (prev === null || options.baseline === true) {
    if (options.notifyInitial) {
      for (const [key, w] of currentWarnings) push("warning-new", key, w);
    }
    return events;
  }
  const transitions = warningKeyTransitions(prev.warnings, currentWarnings);
  for (const [key, w] of currentWarnings) {
    if (!Object.hasOwn(prev.warnings, key) && !transitions.continuedNew.has(key)) {
      push("warning-new", key, w);
    }
  }
  if (!options.suppressCleared) {
    for (const [key, w] of Object.entries(prev.warnings)) {
      if (currentWarnings.has(key) || transitions.coveredOld.has(key)) continue;
      if (options.clearedKeys && !options.clearedKeys.has(key)) continue;
      push("warning-cleared", key, w);
    }
  }
  return events;
}

/** Quake-only diff (pollOnce uses it when the warning fetch failed). */
function diffQuakes(
  prev: WatchState | null,
  quakes: Quake[],
  source: SourceInfo,
  options: {
    notifyInitial?: boolean;
    baseline?: boolean;
    places?: RegisteredPlace[];
  } = {},
): WatchEvent[] {
  // With places configured, a quake related to no place is not
  // notified; seen-severity tracking below still records it, so a
  // later revision is judged against this report, not re-notified
  // as new. One event lists every matched place (no duplicates).
  const eventFor = (q: Quake, revised = false): WatchEvent | null => {
    const match = quakePlaceMatch(options.places, q);
    if (match !== undefined && match.names.length === 0) return null;
    return quakeEvent(q, source, revised, match);
  };
  if (prev === null || options.baseline === true) {
    if (!options.notifyInitial) return [];
    return quakes
      .map((q) => eventFor(q))
      .filter((e): e is WatchEvent => e !== null);
  }
  const seen = new Map(
    mergeSeenQuakes(prev.quakes, []).map((entry) => {
      const parsed = parseSeenQuakeEntry(entry);
      return [parsed.base, parsed.severity] as const;
    }),
  );
  const events: WatchEvent[] = [];
  for (const q of quakes) {
    const base = quakeKey(q);
    if (!seen.has(base)) {
      const event = eventFor(q);
      if (event) events.push(event);
      // A duplicate report later in the same window is a revision
      // of this one, judged against the severity just notified.
      seen.set(base, quakeSeverity(q));
      continue;
    }
    const prevSeverity = seen.get(base) ?? null;
    // Bare legacy entry: seen at unknown severity. Suppress (no
    // flood on watcher upgrade); the next snapshot records the
    // current severity and later upgrades diff against it.
    if (prevSeverity === null) continue;
    if (isSeverityUpgrade(quakeSeverity(q), prevSeverity)) {
      const event = eventFor(q, true);
      if (event) events.push(event);
      seen.set(base, {
        scale: Math.max(prevSeverity.scale, quakeSeverity(q).scale),
        tsunamiRank: Math.max(
          prevSeverity.tsunamiRank,
          quakeSeverity(q).tsunamiRank,
        ),
      });
    }
  }
  return events;
}

/**
 * Shape check for a pending entry's transition identity: absent
 * is a legacy entry (valid, held at retry time when it asserts a
 * clear); present must agree with the event it rides on, so a
 * tampered identity cannot redirect supersession to another
 * warning or bulletin.
 */
function isValidPendingTransition(
  value: unknown,
  event: Partial<WatchEvent> | undefined,
): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const t = value as NonNullable<PendingNotification["transition"]>;
  if (!Number.isInteger(t.generation) || t.generation < 1) return false;
  if (t.source === "tsunami") {
    const cleared =
      t.state === "cleared" ||
      (t.state === "forecast-only" && t.prevState === "active");
    return (
      event?.kind === "tsunami" &&
      t.key === "tsunami" &&
      TSUNAMI_STATES.includes(t.state) &&
      (t.prevState === undefined || TSUNAMI_STATES.includes(t.prevState)) &&
      typeof t.snapshotKey === "string" &&
      /^[0-9a-f]{64}$/.test(t.snapshotKey) &&
      event.key === `tsunami|${t.snapshotKey}` &&
      t.direction === (cleared ? "cleared" : "issued") &&
      (t.containsDowngrade === undefined ||
        t.containsDowngrade === true) &&
      tsunamiClearTitle(event) === cleared
    );
  }
  if (t.source === "typhoon") {
    return (
      event?.kind === "typhoon" &&
      typeof t.key === "string" &&
      /^(?:tc|number|name|name-kana):/.test(t.key) &&
      !CONTROL_CHARS.test(t.key) &&
      (t.change === "new" || t.change === "escalated" || t.change === "ended") &&
      t.direction === (t.change === "ended" ? "cleared" : "issued") &&
      typeof event.key === "string" &&
      event.key.startsWith(`${t.key}|${t.change}|`) &&
      (t.bulletinProof === undefined ||
        (typeof t.bulletinProof === "string" && /^[0-9a-f]{64}$/.test(t.bulletinProof))) &&
      (t.intensityClass === undefined ||
        (typeof t.intensityClass === "string" &&
          t.intensityClass.trim() !== "" &&
          !CONTROL_CHARS.test(t.intensityClass)))
    );
  }
  const nameOk = (v: unknown): v is string =>
    typeof v === "string" && v.trim() !== "" && !CONTROL_CHARS.test(v);
  const codeOk = (v: unknown): boolean =>
    v === undefined || nameOk(v);
  return (
    t.source === "warnings" &&
    ((t.direction === "issued" && event?.kind === "warning-new") ||
      (t.direction === "cleared" && event?.kind === "warning-cleared")) &&
    typeof t.key === "string" &&
    t.key === event?.key &&
    nameOk(t.kindName) &&
    nameOk(t.areaName) &&
    codeOk(t.kindCode) &&
    codeOk(t.areaCode) &&
    (t.granularity === undefined ||
      t.granularity === "forecast-area" ||
      t.granularity === "municipality") &&
    warningKey(t) === t.key
  );
}

/**
 * Whether a tsunami transition's wording asserts a downgrade /
 * partial clear alongside whatever else it asserts (B2 slice 6):
 * an area whose grade fell against the previous snapshot, a
 * previously active area no longer listed, or an explicit
 * 解除 or 津波なし area inside a still-active bulletin. Unknown grades
 * prove neither direction and are not counted.
 */
function tsunamiContainsDowngrade(
  prevAreas: TsunamiSnapshotEntry["areas"] | undefined,
  data: TsunamiData,
): boolean {
  // A whole-bulletin clear already carries the cleared
  // direction; a cancellation asserts withdrawal, not a partial
  // all-clear, and keeps its historical retry.
  if (data.state === "cleared" || data.state === "cancelled") return false;
  const items = data.bulletin?.items ?? [];
  if (items.some((i) => i.grade === "cleared" || i.grade === "none")) return true;
  if (!prevAreas || prevAreas.length === 0) return false;
  const prevByKey = new Map(
    prevAreas.map((a) => [(a.areaCode ?? "") + "\0" + a.areaName, a]),
  );
  const nowKeys = new Set(
    items.map((i) => (i.areaCode ?? "") + "\0" + i.areaName),
  );
  for (const item of items) {
    const prev = prevByKey.get(
      (item.areaCode ?? "") + "\0" + item.areaName,
    );
    if (!prev || prev.grade === "unknown" || item.grade === "unknown") {
      continue;
    }
    if (tsunamiGradeRank(item.grade) < tsunamiGradeRank(prev.grade)) {
      return true;
    }
  }
  return prevAreas.some(
    (a) =>
      !nowKeys.has((a.areaCode ?? "") + "\0" + a.areaName) &&
      (a.grade === "major-warning" ||
        a.grade === "warning" ||
        a.grade === "advisory"),
  );
}

function tsunamiMayAssertClear(
  prevAreas: TsunamiSnapshotEntry["areas"] | undefined,
  data: TsunamiData,
): boolean {
  return data.state === "cleared" || data.state === "forecast-only" ||
    (data.state !== "no-bulletin-in-feed" && tsunamiContainsDowngrade(prevAreas, data));
}

/**
 * Recover partial-clear wording from a pre-flag queued event. When
 * there is no matching prior area, an explicit clear may appear
 * only in the area row or the capped list's omitted-grade counts.
 * An explicit 津波なし is also not safe to resend when unconfirmed.
 * Match only rendered fields, not the negated clear in caveats.
 */
function tsunamiBodyHasDowngrade(body: unknown): boolean {
  if (typeof body !== "string") return false;
  return body.split("\n").some((line) =>
    line.startsWith("引き下げ・一部解除: ") ||
    line.startsWith("対象縮小: 前回対象だった ") ||
    /^- .+?: (?:警報解除|津波注意報解除|津波なし)(?: \/ |$)/u.test(line) ||
    (/^(?:表示対象の予報区は全|対象予報区は全)/u.test(line) &&
      /(?:省略区分: |、)(?:解除|津波なし) [1-9]\d*件(?:、|）)/u.test(line)),
  );
}

/**
 * Direction of a legacy pending tsunami entry (queued before
 * transition identity existed), judged from its title: 解除 and
 * 警報・注意報から津波予報への切り替え assert that warnings
 * ended, so they are held like legacy warning clears; everything
 * else (発表 / 取消 / 状態不明 / 津波予報の発表) keeps the
 * historical retry. The places prefix and 期限切れ marker that
 * tsunamiEvent may prepend are stripped first. A mismatch returns
 * null; a place name can itself contain closing brackets.
 */
function tsunamiClearTitle(event: Partial<WatchEvent>): boolean | null {
  if (
    typeof event.title !== "string" ||
    (event.places !== undefined &&
      (!Array.isArray(event.places) ||
        !event.places.every((name) => typeof name === "string")))
  ) return null;
  let title = event.title;
  const prefix = event.places?.length ? `[${event.places.join("・")}] ` : "";
  if (prefix) {
    if (!title.startsWith(prefix)) return null;
    title = title.slice(prefix.length);
  } else if (title.startsWith("[")) {
    return null;
  }
  if (title.startsWith("【期限切れ】")) title = title.slice("【期限切れ】".length);
  return title.startsWith("解除:") ||
    title.startsWith("津波警報・注意報から津波予報に切り替え:");
}

/**
 * Title with the registered-place prefix stripped, or null when
 * the prefix does not match the event's places (a place name may
 * itself contain 解除 or brackets; only the exact prefix is
 * stripped, never a substring search).
 */
function splitTitleCore(event: Partial<WatchEvent>): string | null {
  if (typeof event.title !== "string") return null;
  const prefix = event.places?.length ? `[${event.places.join("・")}] ` : "";
  if (prefix) {
    if (!event.title.startsWith(prefix)) return null;
    return event.title.slice(prefix.length);
  }
  return event.title.startsWith("[") ? null : event.title;
}

/**
 * Shape check for one split part against the whole event it was
 * split from: same key / occurredAt / urgency / places / source /
 * locale, bounded length, no control characters, and role
 * wording -- the issued part is a delayed, current-unknown resend
 * of issued / continuing areas only, with no downgrade assertion,
 * no cleared / none / forecast row, and no headline; the
 * remainder carries downgrade wording and is never titled as a
 * whole-bulletin all-clear. A place or area name containing 解除
 * does not fail either check: all-clear detection strips the
 * place prefix and looks only at the title head / rendered rows.
 */
function isValidSplitPart(
  part: unknown,
  fullEvent: Partial<WatchEvent>,
  role: "issued" | "remainder",
): part is WatchEvent {
  if (!part || typeof part !== "object" || Array.isArray(part)) return false;
  const e = part as Partial<WatchEvent>;
  if (
    e.kind !== "tsunami" ||
    typeof e.key !== "string" ||
    e.key !== fullEvent.key ||
    e.occurredAt !== fullEvent.occurredAt ||
    e.urgency !== fullEvent.urgency ||
    e.locale !== fullEvent.locale ||
    e.municipalityUnknown !== undefined ||
    JSON.stringify(e.places ?? null) !==
      JSON.stringify(fullEvent.places ?? null) ||
    typeof e.title !== "string" ||
    e.title === "" ||
    e.title.length > MAX_SPLIT_TITLE_LENGTH ||
    typeof e.body !== "string" ||
    e.body === "" ||
    e.body.length > MAX_SPLIT_BODY_LENGTH ||
    CONTROL_CHARS.test(e.title) ||
    /[\u0000-\u0009\u000b-\u001f\u007f]/.test(e.body) ||
    !isValidAttribution(e.source) ||
    e.source.name !== fullEvent.source?.name ||
    e.source.url !== fullEvent.source?.url ||
    e.source.retrievedAt !== fullEvent.source?.retrievedAt ||
    e.source.publishedAt !== fullEvent.source?.publishedAt ||
    tsunamiClearTitle(e) !== false
  ) {
    return false;
  }
  const core = splitTitleCore(e);
  if (core === null) return false;
  if (role === "issued") {
    return (
      core.startsWith("【遅延再送・現在不明】") &&
      core.includes("発表・継続中の予報区のみ") &&
      e.body.includes("引き下げ・一部解除があるかどうかは含めていない") &&
      e.body.includes("現在の状態は未確認") &&
      e.body.includes("公式情報を確認") &&
      !tsunamiBodyHasDowngrade(e.body) &&
      !e.body.split("\n").some((line) =>
        line.startsWith("見出し: ") ||
        line.startsWith("元電文の見出し: ") ||
        /^- .+?: (?:警報解除|津波注意報解除|津波なし|津波予報（若干の海面変動）)(?: \/ |$)/u.test(line)) &&
      e.body.split("\n").some((line) => line.startsWith("- "))
    );
  }
  return (
    core.startsWith("【遅延再送】") &&
    !core.startsWith("【遅延再送・現在不明】") &&
    core.includes("全体の解除ではない") &&
    e.body.includes("全体の解除ではありません") &&
    tsunamiBodyHasDowngrade(e.body)
  );
}

/**
 * Whether split delivery is enabled for an entry: a mixed
 * tsunami transition (direction issued, containsDowngrade) with
 * BOTH parts present and valid and well-formed delivery flags.
 * A lone part, an invalid part, or a pre-flag / legacy entry is
 * not split-delivered; the whole entry follows the historical
 * hold / retry rules.
 */
function isValidPendingSplit(entry: PendingNotification): boolean {
  const t = entry.transition;
  return (
    t?.source === "tsunami" &&
    t.direction === "issued" &&
    t.containsDowngrade === true &&
    entry.event.kind === "tsunami" &&
    tsunamiClearTitle(entry.event) === false &&
    (entry.issuedPartDelivered === undefined ||
      entry.issuedPartDelivered === true) &&
    (entry.issuedPartAttempts === undefined ||
      (Number.isInteger(entry.issuedPartAttempts) &&
        entry.issuedPartAttempts >= 0 &&
        entry.issuedPartAttempts <= 10000)) &&
    isValidSplitPart(entry.issuedPartEvent, entry.event, "issued") &&
    isValidSplitPart(entry.downgradeRemainderEvent, entry.event, "remainder") &&
    entry.issuedPartEvent.title !== entry.downgradeRemainderEvent.title &&
    entry.issuedPartEvent.body !== entry.downgradeRemainderEvent.body
  );
}

/**
 * Fail-soft split cleanup (B2 slice 8a/8b): an invalid split part
 * or flag never corrupts the whole state or entry -- the part is
 * dropped and the whole notification is kept (and held while the
 * current state is unknown). A lone valid part and a delivered
 * flag without a remainder are kept as-is: they stay inert on
 * unknown state, and a delivered flag with no remainder makes a
 * later same-bulletin proof deliver the whole event once.
 * Mutates the (already copied / freshly parsed) entry.
 */
function sanitizePendingSplit(entry: PendingNotification): void {
  const e = entry as PendingNotification & Record<string, unknown>;
  if (
    e.issuedPartEvent === undefined &&
    e.downgradeRemainderEvent === undefined &&
    e.issuedPartDelivered === undefined &&
    e.issuedPartAttempts === undefined
  ) {
    return;
  }
  const dropAll = () => {
    delete e.issuedPartEvent;
    delete e.downgradeRemainderEvent;
    delete e.issuedPartDelivered;
    delete e.issuedPartAttempts;
  };
  if (
    (e.issuedPartDelivered !== undefined && e.issuedPartDelivered !== true) ||
    (e.issuedPartAttempts !== undefined &&
      (!Number.isInteger(e.issuedPartAttempts) ||
        (e.issuedPartAttempts as number) < 0 ||
        (e.issuedPartAttempts as number) > 10000))
  ) {
    dropAll();
    return;
  }
  const t = entry.transition;
  if (
    t?.source !== "tsunami" ||
    t.direction !== "issued" ||
    t.containsDowngrade !== true ||
    entry.event?.kind !== "tsunami"
  ) {
    dropAll();
    return;
  }
  if (
    e.issuedPartEvent !== undefined &&
    !isValidSplitPart(e.issuedPartEvent, entry.event, "issued")
  ) {
    delete e.issuedPartEvent;
  }
  if (
    e.downgradeRemainderEvent !== undefined &&
    !isValidSplitPart(e.downgradeRemainderEvent, entry.event, "remainder")
  ) {
    delete e.downgradeRemainderEvent;
  }
  if (
    entry.issuedPartEvent !== undefined &&
    entry.downgradeRemainderEvent !== undefined &&
    (entry.issuedPartEvent.title === entry.downgradeRemainderEvent.title ||
      entry.issuedPartEvent.body === entry.downgradeRemainderEvent.body)
  ) {
    delete e.issuedPartEvent;
    delete e.downgradeRemainderEvent;
  }
}

/** Serialize state for the state file. */
export function serializeState(state: WatchState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

/**
 * Parse state-file contents. Fail-closed: anything that is not a
 * well-formed v1 state is an error, never a silent baseline reset.
 */
export function parseState(text: string): Result<WatchState> {
  if (typeof text !== "string") {
    return err("parse", "state file contents must be a string");
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return err("parse", `state file is not valid JSON: ${(e as Error).message}`);
  }
  const s = doc as Partial<WatchState> | null;
  if (
    !s ||
    typeof s !== "object" ||
    s.version !== 1 ||
    typeof s.updatedAt !== "string" ||
    // updatedAt is always written as an ISO timestamp and is
    // quoted to the user as the last-checked time (quake-gap
    // notice); an unparseable value is corrupt, not a time.
    !Number.isFinite(Date.parse(s.updatedAt)) ||
    !s.warnings ||
    typeof s.warnings !== "object" ||
    Array.isArray(s.warnings) ||
    !Array.isArray(s.quakes) ||
    !s.quakes.every((q) => typeof q === "string")
  ) {
    return err("parse", "state file is not a safety-kit-jp watcher v1 state");
  }
  if (s.config !== undefined) {
    const config = s.config as Partial<WatchConfig> | null;
    if (
      !config ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      (config.area !== undefined &&
        (typeof config.area !== "string" || config.area.trim() === "")) ||
      (config.municipality !== undefined &&
        (typeof config.municipality !== "string" ||
          config.municipality.trim() === "")) ||
      (config.minScale !== undefined &&
        (typeof config.minScale !== "number" ||
          !Number.isFinite(config.minScale))) ||
      // Raw places (with coordinates) are never stored in state;
      // only their hash is. A state carrying them is malformed.
      config.places !== undefined ||
      (config.placesHash !== undefined &&
        (typeof config.placesHash !== "string" ||
          !/^[0-9a-f]{64}$/.test(config.placesHash))) ||
      // area/municipality + placesHash, or area + municipality,
      // are combinations normalizeWatchConfig refuses to produce.
      (config.area !== undefined && config.placesHash !== undefined) ||
      (config.municipality !== undefined &&
        config.placesHash !== undefined) ||
      (config.area !== undefined && config.municipality !== undefined)
    ) {
      return err("parse", "state file config is malformed");
    }
  }
  if (s.baselined !== undefined) {
    const b = s.baselined as Partial<WatchState["baselined"]> | null;
    if (
      !b ||
      typeof b !== "object" ||
      Array.isArray(b) ||
      typeof b.warnings !== "boolean" ||
      typeof b.quakes !== "boolean" ||
      // Absent tsunami flag = state written before tsunami support
      // (no tsunami baseline yet); a present non-boolean is malformed.
      (b.tsunami !== undefined && typeof b.tsunami !== "boolean") ||
      // Same for the typhoons flag (pre-typhoon-support states).
      (b.typhoons !== undefined && typeof b.typhoons !== "boolean") ||
      // Same for the tornado flag (pre-tornado-support states).
      (b.tornado !== undefined && typeof b.tornado !== "boolean") ||
      // Same for the shortHeavyRain flag (pre-support states).
      (b.shortHeavyRain !== undefined &&
        typeof b.shortHeavyRain !== "boolean") ||
      // Same for the volcano flag (pre-support states).
      (b.volcano !== undefined && typeof b.volcano !== "boolean")
    ) {
      return err("parse", "state file baselined flags are malformed");
    }
  }
  if (s.tsunami !== undefined) {
    const t = s.tsunami as Partial<TsunamiSnapshotEntry> | null;
    const isDate = (v: unknown): boolean =>
      typeof v === "string" && Number.isFinite(Date.parse(v));
    const areas = Array.isArray(t?.areas) ? t.areas : [];
    const grades = areas.map((a) => a?.grade);
    const hasActive = grades.some(
      (g) => g === "major-warning" || g === "warning" || g === "advisory",
    );
    const hasUnknown = grades.includes("unknown");
    // State must agree with infoType and the stored area grades: a
    // contradictory snapshot (e.g. cleared with a warning area, or
    // cancelled with areas) would corrupt the next diff's wording
    // and could fabricate an all-clear. Legacy snapshots without
    // hasUnknownGrade/stale stay valid.
    const consistent =
      t?.state === "cancelled"
        ? t.infoType === "取消" && areas.length === 0
        : t?.state === "no-bulletin-in-feed"
          ? t.infoType === undefined && areas.length === 0
          : t?.state === "active"
            ? t.infoType !== "取消" && hasActive
            : t?.state === "forecast-only"
              ? t.infoType !== "取消" &&
                grades.includes("forecast") && !hasActive && !hasUnknown
              : t?.state === "cleared"
                ? t.infoType !== "取消" &&
                  areas.length > 0 &&
                  grades.every((g) => g === "cleared" || g === "none")
                : t?.state === "unknown"
                  ? t.infoType !== "取消" && hasUnknown && !hasActive
                  : false;
    const seenAreas = new Set<string>();
    const duplicateArea = areas.some((a) => {
      const key = (a?.areaCode ?? "") + "\0" + (a?.areaName ?? "");
      if (seenAreas.has(key)) return true;
      seenAreas.add(key);
      return false;
    });
    if (
      !t ||
      typeof t !== "object" ||
      Array.isArray(t) ||
      !TSUNAMI_STATES.includes(t.state as TsunamiState) ||
      typeof t.key !== "string" ||
      !/^[0-9a-f]{64}$/.test(t.key) ||
      (t.infoType !== undefined &&
        !["発表", "訂正", "取消"].includes(t.infoType)) ||
      (t.reportDateTime !== undefined && !isDate(t.reportDateTime)) ||
      (t.validDateTime !== undefined && !isDate(t.validDateTime)) ||
      (t.expired !== undefined && typeof t.expired !== "boolean") ||
      (t.hasUnknownGrade !== undefined &&
        typeof t.hasUnknownGrade !== "boolean") ||
      (t.hasUnknownGrade !== undefined &&
        t.hasUnknownGrade !== hasUnknown) ||
      (t.stale !== undefined && typeof t.stale !== "boolean") ||
      !Array.isArray(t.areas) ||
      duplicateArea ||
      !areas.every(
        (a) =>
          typeof a?.areaName === "string" &&
          a.areaName !== "" &&
          (a.areaCode === undefined || typeof a.areaCode === "string") &&
          typeof a.kindName === "string" &&
          a.kindName !== "" &&
          TSUNAMI_GRADES.includes(a.grade),
      ) ||
      !consistent
    ) {
      return err("parse", "state file tsunami snapshot is malformed");
    }
  }
  if (s.typhoonUnknownOrderObservedAt !== undefined &&
      (typeof s.typhoonUnknownOrderObservedAt !== "string" ||
        typhoonPublishedAt(s.typhoonUnknownOrderObservedAt) === undefined)) {
    return err("parse", "state file typhoon unknown order observation is malformed");
  }
  if (s.typhoonOrderExclusions !== undefined &&
      (!s.typhoonOrderExclusions || typeof s.typhoonOrderExclusions !== "object" ||
        Array.isArray(s.typhoonOrderExclusions) ||
        !Object.entries(s.typhoonOrderExclusions).every(([key, value]) =>
          (key === "*" || /^tc:.+$/u.test(key)) && !CONTROL_CHARS.test(key) &&
          validTyphoonOrderExclusion(value, true)))) {
    return err("parse", "state file typhoon order exclusions are malformed");
  }
  if (s.typhoons !== undefined) {
    const isDate = (v: unknown): boolean =>
      typeof v === "string" && Number.isFinite(Date.parse(v));
    const isOptString = (v: unknown): boolean =>
      v === undefined || (typeof v === "string" && v !== "");
    const isOptNumber = (v: unknown): boolean =>
      v === undefined ||
      (typeof v === "number" && Number.isFinite(v) && v >= 0);
    if (
      !s.typhoons ||
      typeof s.typhoons !== "object" ||
      Array.isArray(s.typhoons) ||
      !Object.entries(s.typhoons).every(([key, entry]) => {
        const t = entry as Partial<TyphoonSnapshotEntry> | null;
        return (
          key !== "" &&
          !!t &&
          typeof t === "object" &&
          !Array.isArray(t) &&
          typeof t.ended === "boolean" &&
          (t.stale === undefined || typeof t.stale === "boolean") &&
          isOptString(t.eventId) &&
          isOptString(t.number) &&
          isOptString(t.name) &&
          isOptString(t.nameKana) &&
          isOptString(t.serial) &&
          isOptString(t.remark) &&
          isOptString(t.cycloneClass) &&
          isOptString(t.sizeClass) &&
          isOptString(t.intensityClass) &&
          isOptString(t.location) &&
          (t.bulletinProof === undefined ||
            (typeof t.bulletinProof === "string" && /^[0-9a-f]{64}$/.test(t.bulletinProof))) &&
          (t.reportDateTime === undefined || isDate(t.reportDateTime)) &&
          isOptNumber(t.centralPressureHpa) &&
          isOptNumber(t.maxWindSpeedMs) &&
          // The record key must be the identity the entry itself
          // carries; a mismatched key would corrupt the next diff
          // (a known cyclone re-notified as new, or an ended
          // transition silently swallowed).
          typhoonKey(t) === key
        );
      })
    ) {
      return err("parse", "state file typhoon snapshot is malformed");
    }
  }
  if (s.tornado !== undefined) {
    if (
      !s.tornado ||
      typeof s.tornado !== "object" ||
      Array.isArray(s.tornado) ||
      !Object.entries(s.tornado).every(([key, entry]) =>
        isTornadoSnapshotEntry(entry, key),
      )
    ) {
      return err("parse", "state file tornado snapshot is malformed");
    }
  }
  if (s.shortHeavyRain !== undefined) {
    if (
      !s.shortHeavyRain ||
      typeof s.shortHeavyRain !== "object" ||
      Array.isArray(s.shortHeavyRain) ||
      !Object.entries(s.shortHeavyRain).every(([key, entry]) =>
        isShortHeavyRainSnapshotEntry(entry, key),
      )
    ) {
      return err(
        "parse",
        "state file short-heavy-rain snapshot is malformed",
      );
    }
  }
  if (s.volcano !== undefined) {
    if (
      !s.volcano ||
      typeof s.volcano !== "object" ||
      Array.isArray(s.volcano) ||
      !Object.entries(s.volcano).every(([key, entry]) =>
        isVolcanoSnapshotEntry(entry, key),
      )
    ) {
      return err("parse", "state file volcano snapshot is malformed");
    }
  }
  for (const field of ["warningsUnknownOrderObservedAt", "tsunamiUnknownOrderObservedAt"] as const) {
    const value = s[field];
    if (value !== undefined && (typeof value !== "string" || typhoonPublishedAt(value) === undefined)) {
      return err("parse", `state file ${field} is malformed`);
    }
  }
  if (
    s.warningsBulletin !== undefined &&
    !isWarningsBulletinSnapshot(s.warningsBulletin)
  ) {
    return err("parse", "state file warnings bulletin snapshot is malformed");
  }
  if (
    s.warningTransitionSeq !== undefined &&
    (!Number.isInteger(s.warningTransitionSeq) ||
      (s.warningTransitionSeq as number) < 0)
  ) {
    return err("parse", "state file warning transition sequence is malformed");
  }
  if (
    s.tsunamiTransitionSeq !== undefined &&
    (!Number.isInteger(s.tsunamiTransitionSeq) ||
      (s.tsunamiTransitionSeq as number) < 0)
  ) {
    return err("parse", "state file tsunami transition sequence is malformed");
  }
  if (
    s.typhoonTransitionSeq !== undefined &&
    (!Number.isInteger(s.typhoonTransitionSeq) ||
      (s.typhoonTransitionSeq as number) < 0)
  ) {
    return err("parse", "state file typhoon transition sequence is malformed");
  }
  for (const [key, w] of Object.entries(s.warnings)) {
    const entry = w as Partial<WarningSnapshotEntry> | null;
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      typeof entry.kindName !== "string" ||
      typeof entry.areaName !== "string" ||
      (entry.kindCode !== undefined && typeof entry.kindCode !== "string") ||
      (entry.areaCode !== undefined && typeof entry.areaCode !== "string") ||
      // Absent granularity is a pre-municipality state file.
      (entry.granularity !== undefined &&
        entry.granularity !== "forecast-area" &&
        entry.granularity !== "municipality") ||
      warningKey(entry as WarningSnapshotEntry) !== key
    ) {
      return err("parse", "state file warning entry has malformed identity");
    }
  }
  if (
    s.typhoonsCheckedAt !== undefined &&
    (typeof s.typhoonsCheckedAt !== "string" ||
      !Number.isFinite(Date.parse(s.typhoonsCheckedAt)))
  ) {
    return err("parse", "state file typhoonsCheckedAt is malformed");
  }
  if (s.pending !== undefined) {
    if (!Array.isArray(s.pending)) {
      return err("parse", "state file pending outbox is not an array");
    }
    const kinds = new Set([
      "warning-new",
      "warning-cleared",
      "quake-new",
      "quake-gap",
      "tsunami",
      "typhoon",
      "tornado",
      "short-heavy-rain",
      "volcano",
    ]);
    for (const [i, p] of s.pending.entries()) {
      const entry = p as Partial<PendingNotification> | null;
      const event = entry?.event as Partial<WatchEvent> | undefined;
      const source = event?.source as Partial<SourceInfo> | undefined;
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry.sink !== "string" ||
        entry.sink === "" ||
        // Absent sinkDestinationId is a legacy entry (identity
        // unproven, held against identified sinks at retry time);
        // a present-but-malformed value is corrupt, fail-closed.
        (entry.sinkDestinationId !== undefined &&
          !isValidSinkDestinationId(entry.sinkDestinationId)) ||
        // Absent transition is a legacy entry (generation unproven,
        // held at retry time for cleared events); a present-but-
        // malformed or event-inconsistent one is corrupt.
        !isValidPendingTransition(entry.transition, event) ||
        // A transition identity is only ever written together with
        // the state sequence that assigned its generation; one
        // without (or ahead of) that sequence is inconsistent.
        (entry.transition !== undefined &&
          (typeof (entry.transition.source === "tsunami"
            ? s.tsunamiTransitionSeq
            : entry.transition.source === "typhoon"
              ? s.typhoonTransitionSeq
              : s.warningTransitionSeq) !== "number" ||
            entry.transition.generation >
              ((entry.transition.source === "tsunami"
                ? s.tsunamiTransitionSeq
                : entry.transition.source === "typhoon"
                  ? s.typhoonTransitionSeq
                  : s.warningTransitionSeq) as number))) ||
        !Number.isInteger(entry.attempts) ||
        (entry.attempts as number) < 0 ||
        typeof entry.firstFailedAt !== "string" ||
        !Number.isFinite(Date.parse(entry.firstFailedAt)) ||
        typeof entry.lastError !== "string" ||
        !event ||
        typeof event !== "object" ||
        !kinds.has(event.kind as string) ||
        typeof event.key !== "string" ||
        typeof event.title !== "string" ||
        typeof event.body !== "string" ||
        (event.occurredAt !== undefined && typeof event.occurredAt !== "string") ||
        // Absent municipalityUnknown is a legacy event (or
        // municipality data was present); a present one must be a
        // non-empty reason on a warning event, fail-closed.
        (event.municipalityUnknown !== undefined &&
          (event.kind !== "warning-new" && event.kind !== "warning-cleared" ||
            !isWarningMunicipalityReason(event.municipalityUnknown))) ||
        (event.locale !== undefined &&
          !["ja", "easy", "en"].includes(event.locale)) ||
        // Absent urgency is a legacy state file and stays valid;
        // a present-but-invalid value is malformed, fail-closed.
        (event.urgency !== undefined &&
          !isNotificationUrgency(event.urgency)) ||
        // Absent places is a legacy/no-places event; a present one
        // must be a non-empty list of place names.
        (event.places !== undefined &&
          (!Array.isArray(event.places) ||
            event.places.length === 0 ||
            !event.places.every(
              (name) =>
                typeof name === "string" &&
                name.trim() !== "" &&
                !CONTROL_CHARS.test(name),
            ))) ||
        !isValidAttribution(source)
      ) {
        return err("parse", `state file pending entry ${i} is malformed`);
      }
    }
  }
  // Fail-soft split parts: drop invalid parts, keep the whole
  // entry (held on unknown state); never corrupt the state.
  for (const entry of s.pending ?? []) {
    sanitizePendingSplit(entry as PendingNotification);
  }
  return ok(s as WatchState, {
    name: "",
    url: "",
    retrievedAt: new Date().toISOString(),
  });
}

/**
 * Load persisted state. A missing file is a first run (data: null);
 * a present-but-corrupt file is an error (fail-closed, see above).
 */
export async function loadStateFile(
  path: string,
): Promise<Result<WatchState | null>> {
  // An empty/non-string path must not read as "first run" (ENOENT):
  // that would silently re-baseline and could flood or miss events.
  if (typeof path !== "string" || path.length === 0) {
    return err("invalid-input", "state file path must be a non-empty string");
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return ok(null, { name: "", url: "", retrievedAt: new Date().toISOString() });
    }
    return err("io", `failed to read state file ${path}: ${(e as Error).message}`);
  }
  return parseState(text);
}

/**
 * Persist state atomically (write temp file in same dir, then
 * rename). The file is written 0o600: it can contain pending
 * notification titles/bodies with registered place names and the
 * single area/municipality configuration in plaintext, so treat it
 * as sensitive (see PRIVACY.md).
 */
export async function saveStateFile(
  path: string,
  state: WatchState,
): Promise<Result<void>> {
  if (typeof path !== "string" || path.length === 0) {
    return err("invalid-input", "state file path must be a non-empty string");
  }
  // Never persist a state parseState would reject on the next load
  // (e.g. undefined serializes to a corrupt file): validate the exact
  // bytes we are about to write, before touching the filesystem.
  let serialized: string;
  try {
    serialized = serializeState(state);
  } catch (e) {
    return err("invalid-input", `state is not serializable: ${(e as Error).message}`);
  }
  const roundTrip = parseState(serialized);
  if (!roundTrip.ok) {
    return err("invalid-input", `refusing to save malformed state: ${roundTrip.error.message}`);
  }
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmp, serialized, { encoding: "utf8", mode: 0o600 });
    // A pre-existing temp file keeps its old mode on write; force it.
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  } catch (e) {
    return err("io", `failed to write state file ${path}: ${(e as Error).message}`);
  }
  return ok(undefined, { name: "", url: "", retrievedAt: new Date().toISOString() });
}

/** Validate a polling interval, applying the default and bounds. */
export function resolveIntervalSec(intervalSec?: number): Result<number> {
  // Only `undefined` means "omitted"; explicit null is invalid input,
  // not a silent default. Fractional seconds in range are accepted.
  const value = intervalSec === undefined ? DEFAULT_INTERVAL_SEC : intervalSec;
  if (!Number.isFinite(value) || value < MIN_INTERVAL_SEC) {
    return err(
      "invalid-input",
      `interval must be at least ${MIN_INTERVAL_SEC} seconds ` +
      `(P2P地震情報 rate limit / JMA feed courtesy), got ${intervalSec}`,
    );
  }
  if (value > MAX_INTERVAL_SEC) {
    return err(
      "invalid-input",
      `interval must be at most ${MAX_INTERVAL_SEC} seconds (24 hours); ` +
      `larger values overflow setTimeout into ~1ms polling, got ${intervalSec}`,
    );
  }
  return ok(value, { name: "", url: "", retrievedAt: new Date().toISOString() });
}

export interface PollOptions {
  /** Previous snapshot, or null for a first-run baseline. */
  prev: WatchState | null;
  sinks: NotificationSink[];
  /** Filter warnings by area name substring / area code prefix. */
  area?: string;
  /**
   * Watch municipality-level warnings for one municipality (name
   * substring / code prefix; a name matching several prefectures
   * or an over-broad query is an ambiguity error listing matched
   * names with codes). Mutually exclusive with `area` and
   * `places`. An unknown municipality, or a bulletin without a
   * municipality block, never falls back to forecast-area
   * warnings: it halts the first cycle as a configuration error
   * and degrades to a partial cycle once a baseline exists.
   */
  municipality?: string;
  /** Minimum P2P scale value for quakes (30=震度3, 45=震度5弱,...). */
  minScale?: number;
  /**
   * Registered places: notify only events related to a place,
   * tagged with its name (see RegisteredPlace). Warnings are
   * fetched nationwide and matched per place, so `area` cannot be
   * combined with places; `minScale` still applies (AND). Changing
   * the places configuration re-baselines both sources. Coordinates
   * are never notified or persisted (state keeps a hash only).
   */
  places?: RegisteredPlace[];
  /**
   * How many recent quakes to fetch per cycle (default
   * DEFAULT_QUAKE_LIMIT = 100, the API maximum; clamped to 1-100).
   * Smaller windows risk missing quakes in an aftershock burst; a
   * full window with no overlap against the previous snapshot is
   * reported as a possible gap (quake-gap event).
   */
  quakeLimit?: number;
  /** Notify about everything already active on the first run. */
  notifyInitial?: boolean;
  /**
   * Notification language for warning events: "ja" (default),
   * "easy" （やさしい日本語）, or "en". Dictionary-based; unknown
   * kinds keep the original Japanese with an untranslated marker.
   * Quake events are currently always Japanese.
   */
  lang?: WarningLocale;
  /** Format and log events but do not call sinks or advance state. */
  dryRun?: boolean;
  log?: (line: string) => void;
  /**
   * Injectable fetchers for tests; default to the core clients.
   * fetchQuakes should return the recent-quake window before any
   * minScale filtering (pollOnce applies minScale itself, so the
   * seen-quake set and gap detection see the full window); returning
   * an already-filtered list also works, as filtering is idempotent.
   */
  fetchWarnings?: () => Promise<Result<WarningsData>>;
  fetchQuakes?: () => Promise<Result<Quake[]>>;
  /**
   * Injectable tsunami fetcher; defaults to core getTsunami
   * (nationwide, VTSE41/VTSE42). A failure degrades to a partial
   * cycle and never suppresses warnings/quakes (see module comment).
   */
  fetchTsunami?: () => Promise<Result<TsunamiData>>;
  /**
   * Injectable typhoon fetcher; defaults to core getTyphoons
   * (nationwide, VPTW60-65 via the extra_l feed). Called at most
   * once per TYPHOON_POLL_INTERVAL_SEC (see
   * state.typhoonsCheckedAt); a failure degrades to a partial cycle
   * and never suppresses the other sources (see module comment).
   */
  fetchTyphoons?: () => Promise<Result<TyphoonsData>>;
  /**
   * Explicit record short-heavy-rain diagnostics; no default fetch.
   * An injected reader is awaited within the cycle and cannot send
   * notifications. Prefer direct core queries for separate diagnostics.
   */
  fetchShortHeavyRain?: () => Promise<Result<ShortHeavyRainFeedRead>>;
  /**
   * Explicit volcano diagnostics; same opt-in behavior as
   * fetchShortHeavyRain. No default fetch or notifications.
   */
  fetchVolcano?: () => Promise<Result<VolcanoObservations>>;
  /**
   * Per-source fetch deadline in ms (default 30000). A source that
   * has not settled by then counts as failed for this cycle and the
   * other sources still diff/notify/advance, so one hung source
   * (e.g. a slow warnings feed) cannot delay a tsunami notification
   * indefinitely. The late result is discarded.
   */
  fetchDeadlineMs?: number;
  now?: () => Date;
}

export interface SinkFailure {
  sink: string;
  eventTitle: string;
  error: string;
}

/**
 * One notification a sink's min-urgency filter declined. Skipped is
 * the operator's explicit choice — neither delivered nor queued for
 * retry — and is reported here (and logged) so a filtered-out alert
 * is never silently indistinguishable from a delivered one. On a
 * dry-run cycle these are the notifications that WOULD be skipped
 * (judged from each sink's declared minUrgency, without sending).
 */
export interface SkippedNotification {
  sink: string;
  eventTitle: string;
  urgency?: NotificationUrgency;
}

/**
 * Why a pending notification was given up on this cycle:
 * "disabled-source" (tornado, short-heavy-rain, volcano: delivery gated off),
 * "stale" (older than MAX_PENDING_AGE_MS), "superseded" (a newer
 * warning transition makes it moot), "attempts-exhausted"
 * (MAX_PENDING_ATTEMPTS reached), "queue-full" (oldest entry pushed
 * out at MAX_PENDING_NOTIFICATIONS). Held entries (destination
 * changed / current state unknown / sink unconfigured) are NOT
 * drops: they stay queued and are not counted here.
 */
export type DroppedNotificationReason =
  | "disabled-source"
  | "stale"
  | "superseded"
  | "attempts-exhausted"
  | "queue-full";

/** Per-reason drop counts; every reason is always present. */
export type DroppedNotificationsByReason = Record<
  DroppedNotificationReason,
  number
>;

function noDroppedNotifications(): DroppedNotificationsByReason {
  return {
    "disabled-source": 0,
    stale: 0,
    superseded: 0,
    "attempts-exhausted": 0,
    "queue-full": 0,
  };
}

export interface PollOutcome {
  /**
   * "ok": all sources fetched. "partial": at least one source
   * failed (see failedSources/errors) but the others were
   * diffed/notified/advanced and pending retries ran.
   * "fetch-failed": nothing was advanced.
   */
  status: "ok" | "partial" | "fetch-failed";
  /** Sources whose fetch failed this cycle (empty on "ok"). */
  failedSources: Array<
    | "warnings"
    | "quakes"
    | "tsunami"
    | "typhoons"
    | "short-heavy-rain"
    | "volcano"
  >;
  /** True when this cycle established the baseline (prev was null). */
  baseline: boolean;
  events: WatchEvent[];
  sinkFailures: SinkFailure[];
  /** Notifications declined by a sink's min-urgency filter this cycle. */
  skippedNotifications: SkippedNotification[];
  /** skippedNotifications.length, for summary displays. */
  skippedCount: number;
  /**
   * Undelivered notifications still queued for retry after this cycle
   * (in nextState.pending). On dry-run this is the carried-over count.
   */
  pendingNotifications: number;
  /** Pending notifications given up on this cycle (always logged). */
  droppedNotifications: number;
  /**
   * droppedNotifications broken down by reason; the values always
   * sum to droppedNotifications. Dry-run drops nothing (would-drop
   * is only logged), so every count is 0 there.
   */
  droppedNotificationsByReason: DroppedNotificationsByReason;
  /**
   * True when the previous state was taken under a different
   * area/minScale configuration (or a pre-binding state with unknown
   * configuration) and the affected source was re-baselined this
   * cycle instead of diffed. Always logged with the details.
   */
  configChanged: boolean;
  /**
   * True when the fetched quake window was full and contained none
   * of the previously seen quakes, so unnotified quakes may have
   * been missed between cycles. A quake-gap event is included in
   * events (and dispatched like any other) when this is true.
   */
  quakeWindowGap: boolean;
  /** Fetch error messages when status is "partial" or "fetch-failed". */
  errors: string[];
  /**
   * Source attribution + retrieval timestamps for this cycle's
   * successful fetches, so presenters can show the same footer as
   * every other output path. A failed source has no entry: its
   * attempted attribution is in the error message instead.
   */
  sources?: {
    warnings?: SourceInfo;
    quakes?: SourceInfo;
    tsunami?: SourceInfo;
    typhoons?: SourceInfo;
    shortHeavyRain?: SourceInfo;
    volcano?: SourceInfo;
  };
  /**
   * Tsunami state fetched this cycle; absent when the tsunami fetch
   * failed (unknown -- never read absence as "no tsunami").
   */
  tsunamiState?: TsunamiState;
  /**
   * Typhoon check this cycle: "fetched" (attempted and succeeded),
   * "failed" (attempted and failed; also in failedSources), or
   * "throttled" (not attempted: the previous attempt was less than
   * TYPHOON_POLL_INTERVAL_SEC ago). "throttled" and "failed" both
   * mean the current typhoon state is unknown from this cycle --
   * never read either as "no typhoon".
   */
  typhoonCheck: "fetched" | "failed" | "throttled";
  /**
   * Typhoon feed state fetched this cycle; absent unless
   * typhoonCheck is "fetched".
   */
  typhoonsState?: TyphoonsState;
  /**
   * Active (not ended) cyclones in this cycle's typhoon fetch; when
   * dissipation ordering is unconfirmed, only accepted observations.
   * Absent unless typhoonCheck is "fetched".
   */
  typhoonsActiveCount?: number;
  /** A known order ambiguity prevents interpreting fetched activity as current. */
  typhoonsEndOrderUnconfirmed?: true;
  /** Stale-only bulletins do not describe current activity. */
  typhoonsStaleOnly?: boolean;
  /** Unchecked slots due to the fetch budget; counts cover fetched bulletins only. */
  typhoonsUncheckedSlots?: readonly string[];
  /**
   * Record short-heavy-rain check this cycle: "fetched"
   * (attempted and succeeded), "failed" (attempted and failed;
   * also in failedSources), or "not-attempted" (the cycle was
   * skipped before fetching, or no diagnostic fetcher was injected).
   * "failed" and "not-attempted" both mean the current state is
   * unknown from this cycle -- never read either as "no rain".
   */
  shortHeavyRainCheck: "fetched" | "failed" | "not-attempted";
  /**
   * Short-heavy-rain feed state fetched this cycle; absent
   * unless shortHeavyRainCheck is "fetched".
   */
  shortHeavyRainState?: ShortHeavyRainFeedRead["state"];
  /**
   * Bulletins confirmed in this cycle's short-heavy-rain fetch
   * (modern + legacy generations); absent unless fetched.
   */
  shortHeavyRainCount?: number;
  /** Matched documents outside this bounded read, across both formats. */
  shortHeavyRainUnchecked?: number;
  /**
   * Volcano check this cycle, same contract as
   * shortHeavyRainCheck: attempted only with an injected fetcher;
   * "failed"/"not-attempted" mean unknown, never "no volcano
   * warning".
   */
  volcanoCheck: "fetched" | "failed" | "not-attempted";
  /**
   * Volcano feed state fetched this cycle; absent unless
   * volcanoCheck is "fetched".
   */
  volcanoState?: VolcanoObservations["state"];
  /**
   * Bulletins confirmed in this cycle's volcano fetch; absent
   * unless fetched.
   */
  volcanoCount?: number;
  /** Matched documents outside this bounded read. */
  volcanoUnchecked?: number;
  /**
  * State to persist. On "fetch-failed" no source snapshot or outbox
  * advances; only a newly observed bulletin ordering hold can change.
  * On "partial" the successful source (and pending
  * outbox) advanced while the failed source's snapshot was kept;
  * on dry-run it is the previous state (nothing consumed).
  */
  nextState: WatchState | null;
  warningsCount: number;
  /** Previous warnings not confirmed by the latest partial bulletin. */
  warningsUnconfirmedCount?: number;
  /** Positive observations can be used, but an all-clear is not verified. */
  warningsClearanceUnconfirmed?: true;
  /**
   * The warnings bulletin fetched this cycle, for presenters
   * (watchLoop cycle summary, CLI `watch --once`): report time
   * (absent when neither the bulletin nor its attribution carries
   * a parseable one -- freshness is then unknown, never zero),
   * retrieval time, the bulletin source name/URL, and why
   * municipality-level status is unknown
   * when the bulletin carried no usable municipality block
   * (absent when municipality data was present). Present whenever
   * the warnings fetch succeeded, even when the cycle degraded
   * (e.g. a municipality watch that could not be verified), and
   * also when core fetched the bulletin but rejected it for a
   * municipality watch because its block or geographic codes were
   * unprovable (including when all attempted sources fail; the bulletin
   * source/times are still attributable and warnings stays in
   * failedSources). warningsCount 0 with municipalityUnknown set
   * is unknown, not an all-clear. Absent when the warnings fetch
   * failed without a fetched bulletin.
   */
  warningsBulletin?: {
    reportDateTime?: string;
    retrievedAt: string;
    /** Source name/URL of the fetched bulletin (pollOnce sets both). */
    sourceName?: string;
    sourceUrl?: string;
    municipalityUnknown?: string;
    /** The available bulletin's geographic scope could not be verified. */
    scopeUnconfirmed?: true;
  };
  quakesCount: number;
}

/**
 * Run one polling cycle: fetch, diff, dispatch to sinks.
 * Never throws for fetch/sink problems; see fail-closed rules above.
 */
/**
 * How a pending outbox entry resolves against this run's sinks.
 * "held" entries stay in the outbox (no send, no attempt charged)
 * until the staleness bound drops them: delivering them would send
 * an old notification to a destination it was never queued for.
 */
type PendingSinkResolution =
  | { kind: "match"; sink: NotificationSink }
  | { kind: "unconfigured" }
  | { kind: "held"; reason: "destination-changed" | "legacy-unproven" };

/**
 * Match a pending entry to a sink by name AND proven destination.
 * - Entry carries sinkDestinationId: only a same-name sink with the
 *   identical destinationId may receive it. A same-name sink with a
 *   different or missing identity means the destination changed (or
 *   can no longer be proven): held, never redirected.
 * - Legacy entry without identity: if every same-name sink declares
 *   a destinationId, the entry's original destination is unproven
 *   (it may predate a webhook/topic change): held. Only a same-name
 *   sink that also declares no identity keeps the legacy name-only
 *   matching, so custom library sinks without destinationId behave
 *   as before.
 */
function resolvePendingSink(
  entry: PendingNotification,
  sinks: NotificationSink[],
): PendingSinkResolution {
  const sameName = sinks.filter((s) => s.name === entry.sink);
  if (sameName.length === 0) return { kind: "unconfigured" };
  if (entry.sinkDestinationId !== undefined) {
    const match = sameName.find(
      (s) => s.destinationId === entry.sinkDestinationId,
    );
    return match
      ? { kind: "match", sink: match }
      : { kind: "held", reason: "destination-changed" };
  }
  const legacy = sameName.find((s) => s.destinationId === undefined);
  return legacy
    ? { kind: "match", sink: legacy }
    : { kind: "held", reason: "legacy-unproven" };
}

/**
 * Validate PollOptions for a wrong-typed JS caller. Returns a message
 * or null. Every defect here would otherwise crash the cycle or --
 * worse -- silently misreport: NaN minScale filters out every quake,
 * a non-string area crashes normalization, an unknown lang mislabels
 * messages, a malformed prev/sink breaks diffing/dispatch.
 */
function validatePollOptions(options: PollOptions): string | null {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return "options must be an object";
  }
  if (
    !Array.isArray(options.sinks) ||
    [...options.sinks].some(
      (s) =>
        typeof s !== "object" || s === null ||
        typeof s.name !== "string" || s.name.length === 0 ||
        typeof s.send !== "function" ||
        (s.destinationId !== undefined &&
          !isValidSinkDestinationId(s.destinationId)) ||
        (s.minUrgency !== undefined && !isNotificationUrgency(s.minUrgency)),
    )
  ) {
    return "sinks must be an array of { name: string, send: function }";
  }
  if (hasDuplicateSinkIdentity(options.sinks)) {
    return "sinks must not contain duplicate name/destinationId identities (pending retries could not tell them apart)";
  }
  if (
    options.area !== undefined &&
    (typeof options.area !== "string" || options.area.trim() === "")
  ) {
    return "area must be a non-empty string (omit it to watch nationwide)";
  }
  if (
    options.municipality !== undefined &&
    (typeof options.municipality !== "string" ||
      options.municipality.trim() === "")
  ) {
    return "municipality must be a non-empty string (omit it to watch nationwide)";
  }
  if (options.area !== undefined && options.municipality !== undefined) {
    return (
      "area and municipality cannot be combined: choose forecast-area " +
      "or municipality-level warning matching, not both"
    );
  }
  if (
    options.minScale !== undefined &&
    (typeof options.minScale !== "number" || !Number.isFinite(options.minScale))
  ) {
    return `minScale must be a finite number, got ${options.minScale}`;
  }
  if (options.places !== undefined) {
    const invalid = validatePlaces(options.places);
    if (invalid) return invalid;
    if (options.area !== undefined) {
      return (
        "area and places cannot be combined: registered places " +
        "supersede the single-area filter (each place carries its own area)"
      );
    }
    if (options.municipality !== undefined) {
      return (
        "municipality and places cannot be combined: registered " +
        "places carry their own area/municipality per place"
      );
    }
  }
  if (
    options.quakeLimit !== undefined &&
    (typeof options.quakeLimit !== "number" || !Number.isFinite(options.quakeLimit))
  ) {
    return `quakeLimit must be a finite number, got ${options.quakeLimit}`;
  }
  if (
    options.fetchDeadlineMs !== undefined &&
    (typeof options.fetchDeadlineMs !== "number" ||
      !Number.isFinite(options.fetchDeadlineMs) ||
      options.fetchDeadlineMs <= 0 ||
      // Above the setTimeout ceiling (2^31-1 ms) Node fires the
      // deadline after ~1ms instead, failing every source in the
      // cycle -- the opposite of the generous deadline intended.
      options.fetchDeadlineMs > 2_147_483_647)
  ) {
    return `fetchDeadlineMs must be a positive finite number of at most 2147483647, got ${options.fetchDeadlineMs}`;
  }
  if (options.lang !== undefined && !isWarningLocale(options.lang)) {
    return `lang must be one of ja | easy | en, got ${String(options.lang)}`;
  }
  for (const key of ["notifyInitial", "dryRun"] as const) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") {
      return `${key} must be a boolean, got ${typeof options[key]}`;
    }
  }
  for (const key of [
    "log",
    "fetchWarnings",
    "fetchQuakes",
    "fetchTsunami",
    "fetchTyphoons",
    "fetchShortHeavyRain",
    "fetchVolcano",
    "now",
  ] as const) {
    if (options[key] !== undefined && typeof options[key] !== "function") {
      return `${key} must be a function, got ${typeof options[key]}`;
    }
  }
  if (options.prev !== null) {
    // Reuse the state-file validator on the exact in-memory shape: a
    // hand-built prev that parseState would reject must not reach the
    // diff, where it would fabricate cleared/new events.
    let prevOk = false;
    try {
      prevOk =
        typeof options.prev === "object" &&
        parseState(serializeState(options.prev)).ok;
    } catch {
      prevOk = false;
    }
    if (!prevOk) return "prev must be null or a well-formed WatchState";
  }
  return null;
}

function pendingIdentity(entry: PendingNotification): string {
  return JSON.stringify([
    entry.sink, entry.sinkDestinationId ?? null,
    entry.event.kind, entry.event.key, entry.event.occurredAt ?? null,
    entry.event.title, entry.transition?.generation ?? null,
  ]);
}

/**
 * Wrap the operator log callback so a throwing logger can never
 * crash a cycle or the loop when it throws synchronously. Stream
 * errors emitted asynchronously are outside this callback guard. The log is
 * best-effort diagnostics; outcomes/errors still carry the facts.
 */
function safeLog(log: (line: string) => void): (line: string) => void {
  return (line: string) => {
    try {
      log(line);
    } catch {
      // Best-effort only; see above.
    }
  };
}

export async function pollOnce(options: PollOptions): Promise<PollOutcome> {
  const log = safeLog(
    typeof options?.log === "function"
      ? options.log
      : (line: string) => console.log(line),
  );
  // Fail-closed on invalid options: skip the cycle, keep the state
  // untouched, never fetch or notify under a misunderstood config.
  const invalid = validatePollOptions(options);
  if (invalid) {
    log(`[watch] invalid configuration: ${invalid}; skipping cycle, state unchanged`);
    const prev = (options as PollOptions | null)?.prev ?? null;
    return {
      status: "fetch-failed",
      failedSources: [],
      baseline: prev === null,
      events: [],
      sinkFailures: [],
      skippedNotifications: [],
      skippedCount: 0,
      pendingNotifications: Array.isArray(prev?.pending) ? prev.pending.length : 0,
      droppedNotifications: 0,
      droppedNotificationsByReason: noDroppedNotifications(),
      configChanged: false,
      quakeWindowGap: false,
      errors: [`invalid configuration: ${invalid}`],
      typhoonCheck: "throttled",
      shortHeavyRainCheck: "not-attempted",
      volcanoCheck: "not-attempted",
      nextState: prev,
      warningsCount: 0,
      quakesCount: 0,
    };
  }
  const config = normalizeWatchConfig({
    area: options.area,
    municipality: options.municipality,
    minScale: options.minScale,
    places: options.places,
  });
  const places =
    options.places !== undefined
      ? normalizePlaces(options.places)
      : undefined;
  const quakeLimit = Math.min(
    Math.max(Math.floor(options.quakeLimit ?? DEFAULT_QUAKE_LIMIT), 1),
    MAX_QUAKE_LIMIT,
  );
  const fetchWarnings =
    options.fetchWarnings ??
    (() =>
      getWarnings({
        area: config.area,
        municipality: config.municipality,
        requireProvenMunicipalityWarningScope: config.municipality !== undefined,
      }));
  // Fetch the unfiltered window and apply minScale here: the seen set
  // and the gap check must see every fetched quake, including ones
  // below the notification threshold. (Filtering in the core client
  // happens after the limit, so it cannot widen the window.)
  const fetchQuakes =
    options.fetchQuakes ?? (() => getQuakes({ limit: quakeLimit }));
  // Tsunami is fetched nationwide: area/municipality/places describe
  // weather forecast areas and municipalities, not tsunami forecast
  // areas, so filtering by them would be a guess (module comment).
  const fetchTsunami = options.fetchTsunami ?? (() => getTsunami());
  // Typhoons are fetched nationwide like tsunami, but throttled:
  // the extra_l feed is hourly and bulletins are 3-hourly, so an
  // attempt less than TYPHOON_POLL_INTERVAL_SEC after the previous
  // one (state.typhoonsCheckedAt) is skipped entirely -- not a
  // failure, and never worded as "no typhoon". No checked-at time
  // (first run / pre-typhoon-polling state) or a future checked-at
  // time (clock moved backwards) is due immediately. The cycle
  // clock is read once, before fetching, so the throttle decision
  // and the snapshot timestamp agree; an invalid now() is a
  // configuration error and nothing is fetched under it. A throwing
  // now() is the same configuration error, not a whole-cycle crash.
  let now: Date;
  try {
    now = options.now === undefined ? new Date() : options.now();
  } catch {
    now = new Date(Number.NaN);
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    const message = "now() must return a valid Date; skipping cycle, state unchanged";
    log(`[watch] invalid configuration: ${message}`);
    return {
      status: "fetch-failed",
      failedSources: [],
      baseline: options.prev === null,
      events: [],
      sinkFailures: [],
      skippedNotifications: [],
      skippedCount: 0,
      pendingNotifications: options.prev?.pending?.length ?? 0,
      droppedNotifications: 0,
      droppedNotificationsByReason: noDroppedNotifications(),
      configChanged: false,
      quakeWindowGap: false,
      errors: [`invalid configuration: ${message}`],
      typhoonCheck: "throttled",
      shortHeavyRainCheck: "not-attempted",
      volcanoCheck: "not-attempted",
      nextState: options.prev,
      warningsCount: 0,
      quakesCount: 0,
    };
  }
  // Observe inconsistent pending clocks before fetching. Even on an
  // all-source outage, persist only the adjusted age origin (plus any
  // bulletin fences). Dry-run never changes the persisted state.
  const previousPending = options.prev?.pending;
  const observedPending = options.dryRun ? previousPending : previousPending?.map((entry) =>
    Date.parse(entry.firstFailedAt) > now.getTime()
      ? { ...entry, firstFailedAt: now.toISOString() }
      : entry,
  );
  const pendingClockChanged = observedPending?.some((entry, i) => entry !== previousPending?.[i]) === true;
  const typhoonsCheckedAtMs =
    options.prev?.typhoonsCheckedAt !== undefined
      ? Date.parse(options.prev.typhoonsCheckedAt)
      : Number.NaN;
  const typhoonDue =
    !Number.isFinite(typhoonsCheckedAtMs) ||
    now.getTime() < typhoonsCheckedAtMs ||
    now.getTime() - typhoonsCheckedAtMs >=
      TYPHOON_POLL_INTERVAL_SEC * 1000;
  const fetchTyphoons =
    options.fetchTyphoons ?? (() => getTyphoons());
  // Diagnostics must not add network work to operational alerts.
  // The CLI never supplies these readers; library callers may
  // explicitly inject them for bounded, observation-only reads.
  const { fetchShortHeavyRain, fetchVolcano } = options;

  // Sources are decoupled at the promise level too: a fetcher that
  // throws/rejects (or hangs past the deadline) is that source's
  // failure, never a whole-cycle crash, and never delays the other
  // sources' notifications beyond the deadline.
  const fetchDeadlineMs = options.fetchDeadlineMs ?? 30_000;
  const settleFetch = async <T>(
    label: string,
    fetcher: () => Promise<Result<T>>,
  ): Promise<Result<T>> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                label + " fetch did not settle within " +
                  fetchDeadlineMs + "ms (deadline)",
              ),
            ),
          fetchDeadlineMs,
        );
      });
      return await Promise.race([
        (async () => fetcher())(),
        deadline,
      ]);
    } catch (e) {
      const message = (e as Error)?.message ?? String(e);
      return err(
        "network",
        label + " fetcher threw or timed out: " + message.slice(0, 300),
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const [
    warningsSettled,
    quakesSettled,
    tsunamiSettled,
    typhoonsSettled,
    shortHeavyRainSettled,
    volcanoSettled,
  ] = await Promise.allSettled([
    settleFetch("warnings", fetchWarnings),
    settleFetch("quakes", fetchQuakes),
    settleFetch("tsunami", fetchTsunami),
    // Throttled: resolve without calling the fetcher. The null
    // marks "not attempted" and is never read as data.
    typhoonDue
      ? settleFetch("typhoons", fetchTyphoons)
      : Promise.resolve(null),
    fetchShortHeavyRain
      ? settleFetch("short-heavy-rain", fetchShortHeavyRain)
      : Promise.resolve(null),
    fetchVolcano
      ? settleFetch("volcano", fetchVolcano)
      : Promise.resolve(null),
  ]);
  const settledValue = <T>(
    settled: PromiseSettledResult<Result<T>>,
    label: string,
  ): Result<T> =>
    settled.status === "fulfilled"
      ? settled.value
      : err("network", label + " fetcher threw: " +
          String((settled.reason as Error)?.message ?? settled.reason).slice(0, 300));

  // Injected fetchers are part of the entry point: a malformed Result
  // (missing data/source) is that source's fetch failure, never a
  // crash, an unattributed "all clear", or a reason to drop the
  // other sources (in particular tsunami notifications).
  const shapeOk = (res: unknown, dataOk: (d: unknown) => boolean): boolean => {
    if (typeof res !== "object" || res === null) return false;
    const r = res as { ok?: unknown; data?: unknown; source?: unknown; error?: unknown };
    if (r.ok === true) {
      return dataOk(r.data) && isValidAttribution(r.source);
    }
    if (r.ok === false) {
      const e = r.error as { kind?: unknown; message?: unknown } | null;
      return (
        typeof e === "object" && e !== null &&
        typeof e.message === "string" &&
        // An error source, when present, is printed as attempted
        // attribution: garbage there is malformed too.
        (r.source === undefined || isValidAttribution(r.source))
      );
    }
    return false;
  };
  const warningsRaw = settledValue(warningsSettled, "warnings");
  const quakesRaw = settledValue(quakesSettled, "quakes");
  const tsunamiResRaw = settledValue(tsunamiSettled, "tsunami");
  const validAreaList = (value: unknown): boolean =>
    value === undefined || isDenseList(value, (v) => {
      if (typeof v !== "object" || v === null) return false;
      const area = v as Partial<WarningArea>;
      return typeof area.name === "string" && area.name.trim() !== "" &&
        (area.code === undefined || (typeof area.code === "string" && area.code.trim() !== ""));
    });
  const optionalFilter = (value: unknown, key: string): boolean =>
    value === undefined || (typeof value === "object" && value !== null &&
      Array.isArray((value as Record<string, unknown>)[key]) &&
      validAreaList((value as Record<string, unknown>)[key]));
  const warningsRes: Result<WarningsData> = shapeOk(warningsRaw, (d) => {
    const data = d as WarningsData | null;
    return !!data && isWarningItemList(data.warnings) &&
      (data.reportDateTime === undefined ||
        (typeof data.reportDateTime === "string" &&
          Number.isFinite(Date.parse(data.reportDateTime)))) &&
      (data.municipalityUnavailableReason === undefined ||
        typeof data.municipalityUnavailableReason === "string") &&
      (data.municipalityWarnings === undefined || isWarningItemList(data.municipalityWarnings)) &&
      validAreaList(data.areas) && validAreaList(data.municipalities) &&
      optionalFilter(data.areaFilter, "matchedAreas") &&
      optionalFilter(data.municipalityFilter, "matchedMunicipalities") &&
      (data.municipalityFilter?.areaConstraint === undefined ||
        data.municipalityFilter.areaConstraint ===
          "prefecture-prefix-only");
  })
    ? (warningsRaw as Result<WarningsData>)
    : err(
        "parse",
        "warnings fetcher returned a malformed Result; treating " +
          "warnings as unknown (not as no warnings)",
      );
  const quakesRes: Result<Quake[]> = shapeOk(quakesRaw, isQuakeList)
    ? (quakesRaw as Result<Quake[]>)
    : err(
        "parse",
        "quakes fetcher returned a malformed Result; treating " +
          "quakes as unknown (not as no quakes)",
      );
  // A malformed tsunami Result is a tsunami source failure, not a
  // whole-cycle halt: warnings/quakes notifications must not be lost
  // because the tsunami path broke, and the previous tsunami
  // snapshot is kept (unknown, never "no tsunami").
  let tsunamiRes: Result<TsunamiData> = shapeOk(tsunamiResRaw, isTsunamiData)
    ? (tsunamiResRaw as Result<TsunamiData>)
    : err(
        "parse",
        "tsunami fetcher returned a malformed Result; treating the " +
          "tsunami state as unknown (not as no tsunami)",
      );
  // Reject before both diffing and snapshotting, including identical
  // older reissues that would silently move the ordering fence back.
  if (tsunamiRes.ok) {
    const orderError = tsunamiOrderError(options.prev, tsunamiRes.data);
    if (orderError) tsunamiRes = err<TsunamiData>("parse", orderError, tsunamiRes.source);
  }
  // Same for typhoons (when attempted): a malformed Result --
  // including training bulletins or inconsistent counts, which
  // isTyphoonsData refuses -- is a typhoon source failure; the
  // previous per-cyclone snapshot is kept (unknown, never
  // "no typhoon"). Null when throttled (not attempted).
  const typhoonsResRaw = typhoonDue
    ? settledValue(
        typhoonsSettled as PromiseSettledResult<Result<TyphoonsData>>,
        "typhoons",
      )
    : null;
  const typhoonsRes: Result<TyphoonsData> | null =
    typhoonsResRaw === null
      ? null
      : shapeOk(typhoonsResRaw, isTyphoonsData)
        ? (typhoonsResRaw as Result<TyphoonsData>)
        : err(
            "parse",
            "typhoons fetcher returned a malformed Result; treating " +
              "the typhoon state as unknown (not as no typhoon)",
          );
  const typhoonCheck: PollOutcome["typhoonCheck"] =
    typhoonsRes === null
      ? "throttled"
      : typhoonsRes.ok
        ? "fetched"
        : "failed";
  // Preserve "not attempted" separately from a failed or
  // malformed diagnostic result.
  const optionalDiagnostic = <T>(
    fetcher: (() => Promise<Result<T>>) | undefined,
    settled: PromiseSettledResult<Result<T> | null>,
    label: string,
    dataOk: (data: unknown) => boolean,
  ): Result<T> | null => {
    if (fetcher === undefined) return null;
    const fetched = settled.status === "fulfilled"
      ? settled.value
      : settledValue<T>(settled, label);
    return fetched !== null && shapeOk(fetched, dataOk)
      ? fetched
      : err("parse", label + " fetcher returned a malformed Result");
  };
  const shortHeavyRainRes = optionalDiagnostic(
    fetchShortHeavyRain, shortHeavyRainSettled,
    "short-heavy-rain", isShortHeavyRainFeedRead,
  );
  const volcanoRes = optionalDiagnostic(
    fetchVolcano, volcanoSettled, "volcano", isVolcanoObservations,
  );
  const shortHeavyRainCheck: PollOutcome["shortHeavyRainCheck"] =
    shortHeavyRainRes === null ? "not-attempted" :
      shortHeavyRainRes.ok ? "fetched" : "failed";
  const volcanoCheck: PollOutcome["volcanoCheck"] =
    volcanoRes === null ? "not-attempted" :
      volcanoRes.ok ? "fetched" : "failed";

  // Unlike a generic outage, a rejected operational bulletin is
  // evidence that a prior clearance might now be obsolete. Compare a
  // trusted later publication with local observation time; never invent
  // a publication timestamp for the rejected bulletin.
  const isRejectedBulletinError = (res: Result<unknown>, source: "warnings" | "tsunami") =>
    !res.ok && res.error.kind === "parse" &&
    (res.error.code === `${source}-unused-head-field` ||
      res.error.code === `${source}-identity-unverified` ||
     res.error.code === "jma-feed-identity-unverified");
  const warningRejected = isRejectedBulletinError(warningsRes, "warnings");
  const tsunamiRejected = isRejectedBulletinError(tsunamiRes, "tsunami");
  const typhoonIdentityUnknown = typhoonsRes?.ok === false &&
    typhoonsRes.error.kind === "parse" &&
    (typhoonsRes.error.code === "typhoon-identity-unverified" ||
     typhoonsRes.error.code === "jma-feed-identity-unverified");
  const unreadOrderThisCycle = typhoonsRes?.ok === true
    ? (typhoonsRes.data.feedCoverage.orderingGapSlots?.length ?? 0) > 0
    // A rejected operational identity can conceal a withdrawal. Retain
    // the same durable hold as an unread slot, without asserting a cancellation.
    : typhoonIdentityUnknown;
  let orderMs = now.getTime();
  if (warningRejected || tsunamiRejected || unreadOrderThisCycle || options.prev?.warningsUnknownOrderObservedAt !== undefined ||
      options.prev?.tsunamiUnknownOrderObservedAt !== undefined) {
    // An older clearance can have been issued during these fetches.
    // Sample after settlement, not the shared throttle/snapshot clock.
    let after: Date | undefined;
    try { after = options.now?.() ?? new Date(); } catch { /* use the local clock */ }
    orderMs = Math.max(orderMs,
      after instanceof Date && Number.isFinite(after.getTime()) ? after.getTime() : Date.now());
  }
  const observeUnknown = (previous: string | undefined, rejected: boolean): string | undefined =>
    rejected
      ? new Date(Math.max(typhoonPublishedAt(previous) ?? -Infinity, orderMs)).toISOString()
      : previous;
  const isAfterUnknown = (hold: string | undefined, publication: string | undefined): boolean => {
    if (hold === undefined) return true;
    const at = typhoonPublishedAt(publication);
    return at !== undefined && at <= orderMs && at > (typhoonPublishedAt(hold) ?? Infinity);
  };
  const warningHold = observeUnknown(options.prev?.warningsUnknownOrderObservedAt, warningRejected);
  const tsunamiHold = observeUnknown(options.prev?.tsunamiUnknownOrderObservedAt, tsunamiRejected);
  const matchesSourceTime = (reported: string | undefined, published: string | undefined) =>
    published === undefined || (reported !== undefined && Date.parse(reported) === Date.parse(published));
  const warningAfterHold = warningsRes.ok && (warningHold === undefined ||
    // JMA row 15 note 1 permits a report clock that differs by a few
    // minutes. Both clocks must independently put the bulletin after
    // the observation; their order relative to each other is irrelevant.
    (isAfterUnknown(warningHold, warningsRes.data.reportDateTime) &&
      isAfterUnknown(warningHold, warningsRes.data.controlDateTime) &&
      matchesSourceTime(warningsRes.data.reportDateTime, warningsRes.source.publishedAt)));
  const tsunamiAfterHold = tsunamiRes.ok &&
    (tsunamiRes.data.state === "active" || tsunamiRes.data.state === "cleared" ||
      tsunamiRes.data.state === "forecast-only") &&
    !tsunamiRes.data.stale && !tsunamiRes.data.expired &&
    isAfterUnknown(tsunamiHold, tsunamiRes.data.bulletin?.reportDateTime) &&
    (tsunamiHold === undefined ||
      matchesSourceTime(tsunamiRes.data.bulletin?.reportDateTime, tsunamiRes.source.publishedAt));
  if (tsunamiHold !== undefined && !tsunamiAfterHold && tsunamiRes.ok &&
      tsunamiMayAssertClear(options.prev?.tsunami?.areas, tsunamiRes.data)) {
    tsunamiRes = err("parse",
      "tsunami downgrade cannot supersede an unresolved operational bulletin",
      tsunamiRes.source, "tsunami-clear-order-unverified");
  }

  const errors: string[] = [];
  // Error paths carry the same attribution as success paths: which
  // source was attempted and when, so a failed cycle can never be
  // read as "no warnings / no quakes".
  const attempted = (res: Result<unknown>): string =>
    !res.ok && res.source?.name
      ? ` [出典: ${res.source.name} ${res.source.url} / 取得試行時刻: ${res.source.retrievedAt}]`
      : "";
  if (!warningsRes.ok) {
    errors.push(
      `warnings fetch failed (${warningsRes.error.kind}): ${warningsRes.error.message}${attempted(warningsRes)}`,
    );
  }
  if (!quakesRes.ok) {
    errors.push(
      `quakes fetch failed (${quakesRes.error.kind}): ${quakesRes.error.message}${attempted(quakesRes)}`,
    );
  }
  if (!tsunamiRes.ok) {
    errors.push(
      `tsunami fetch failed (${tsunamiRes.error.kind}): ${tsunamiRes.error.message}${attempted(tsunamiRes)}` +
        " (津波の状態は不明であり、津波なしではありません)",
    );
  }
  if (typhoonsRes !== null && !typhoonsRes.ok) {
    errors.push(
      `typhoons fetch failed (${typhoonsRes.error.kind}): ${typhoonsRes.error.message}${attempted(typhoonsRes)}` +
        " (台風の状態は不明であり、台風なし／接近なしではありません)",
    );
  }
  if (shortHeavyRainRes?.ok === false) {
    errors.push(
      `short-heavy-rain fetch failed (${shortHeavyRainRes.error.kind}): ${shortHeavyRainRes.error.message}${attempted(shortHeavyRainRes)}` +
        " (記録的短時間大雨の状態は不明であり、大雨なし／安全ではありません)",
    );
  }
  if (volcanoRes?.ok === false) {
    errors.push(
      `volcano fetch failed (${volcanoRes.error.kind}): ${volcanoRes.error.message}${attempted(volcanoRes)}` +
        " (噴火警報・予報の状態は不明であり、警報なし／安全ではありません)",
    );
  }
  const failedSources: PollOutcome["failedSources"] = [];
  if (!warningsRes.ok) failedSources.push("warnings");
  if (!quakesRes.ok) failedSources.push("quakes");
  if (!tsunamiRes.ok) failedSources.push("tsunami");
  if (typhoonsRes !== null && !typhoonsRes.ok) {
    failedSources.push("typhoons");
  }
  if (shortHeavyRainRes?.ok === false) failedSources.push("short-heavy-rain");
  if (volcanoRes?.ok === false) failedSources.push("volcano");
  // A successful earlier baseline under this exact configuration
  // distinguishes "first-run typo" (halt: advancing the healthy
  // source would baseline it while the misconfigured source
  // silently never works) from "upstream anomaly after it worked"
  // (degrade to a partial cycle so quake notifications and pending
  // retries continue; the warnings snapshot is kept untouched).
  const prevConfigForBaseline = options.prev?.config
    ? normalizeWatchConfig(options.prev.config)
    : undefined;
  const hasWarningsBaseline =
    options.prev !== null &&
    prevConfigForBaseline !== undefined &&
    prevConfigForBaseline.area === config.area &&
    prevConfigForBaseline.municipality === config.municipality &&
    prevConfigForBaseline.placesHash === config.placesHash &&
    options.prev.baselined?.warnings !== false;
  // municipality-unavailable is always upstream (the bulletin lost
  // or malformed its municipality block), never a typo: partial.
  // unknown/ambiguous area/municipality halt only before a
  // baseline; afterwards they are loud partial failures.
  const isConfigError = (res: Result<unknown>): boolean =>
    !res.ok &&
    (res.error.kind === "invalid-input" && !res.error.code
      ? true
      : (res.error.code === "unknown-area" ||
          res.error.code === "unknown-municipality" ||
          res.error.code === "ambiguous-area" ||
          res.error.code === "ambiguous-municipality") &&
        !hasWarningsBaseline);
  // Tsunami and typhoons have no user configuration to typo
  // (nationwide fetches), so their failures -- even invalid-input
  // from a broken injected fetcher -- degrade to partial instead
  // of halting the cycle.
  // A warnings/quakes configuration error suppresses only those two
  // sources (advancing them would baseline the healthy one while the
  // misconfigured one silently never works; their snapshots are kept
  // and unbaselined flags are recorded below): the tsunami,
  // typhoon sources still notify; opt-in diagnostics can still advance.
  const configError = isConfigError(warningsRes) || isConfigError(quakesRes);
  let suppressWarningsQuakes = configError;
  if (configError) {
    errors.push(
      "configuration error in warnings/quakes fetch; those sources " +
        "are not advanced this cycle, tsunami/typhoons still diff/notify",
    );
  }
  // For these reasons core successfully parsed the warning bulletin
  // but could not prove municipality coverage. Keep attribution even
  // when there is no other usable source to advance the cycle.
  const warningRejection = !warningsRes.ok ? warningsRes.error.code : undefined;
  const scopeUnconfirmed = warningRejection === "area-code-missing" ||
    warningRejection === "municipality-code-missing";
  const rejectedWarningsBulletin: PollOutcome["warningsBulletin"] =
    !warningsRes.ok && warningsRes.source &&
      (warningRejection === "municipality-unavailable" || scopeUnconfirmed)
      ? (() => {
          const { name, url, retrievedAt, publishedAt } = warningsRes.source;
          const prefix = "municipality-level warnings unavailable: ";
          const suffix = "。市町村単位の警報・注意報は不明であり、";
          const message = warningsRes.error.message;
          const candidate =
            message.startsWith(prefix) && message.includes(suffix)
              ? message.slice(prefix.length, message.indexOf(suffix))
              : undefined;
          return {
            ...(publishedAt !== undefined && Number.isFinite(Date.parse(publishedAt))
              ? { reportDateTime: publishedAt }
              : {}),
            retrievedAt,
            sourceName: name,
            sourceUrl: url,
            ...(scopeUnconfirmed
              ? { scopeUnconfirmed: true as const }
              : { municipalityUnknown: isWarningMunicipalityReason(candidate)
                  ? candidate : "集約通報の市町村等ブロックが使えません" }),
          };
        })()
      : undefined;
  // Unscheduled sources never affect the all-failed decision.
  // Preserve snapshots and the outbox if every attempted source failed.
  const gapBefore = typhoonPublishedAt(options.prev?.typhoonUnknownOrderObservedAt);
  const observedHold = new Date(Math.max(gapBefore ?? -Infinity, orderMs)).toISOString();
  const attemptedSources = 3 + Number(typhoonsRes !== null) +
    Number(shortHeavyRainRes !== null) + Number(volcanoRes !== null);
  if (failedSources.length === attemptedSources) {
    const prev = options.prev;
    const holdChanged = (typhoonIdentityUnknown &&
        prev?.typhoonUnknownOrderObservedAt !== observedHold) ||
      prev?.warningsUnknownOrderObservedAt !== warningHold ||
      prev?.tsunamiUnknownOrderObservedAt !== tsunamiHold;
    const holdOnlyState = !options.dryRun && (holdChanged || pendingClockChanged)
      ? {
          ...(prev ?? {
            ...snapshotState([], [], now, config),
            baselined: { warnings: false, quakes: false, tsunami: false, typhoons: false,
              tornado: false, shortHeavyRain: false, volcano: false },
          }),
          ...(pendingClockChanged ? { pending: observedPending } : {}),
          ...(typhoonIdentityUnknown ? { typhoonUnknownOrderObservedAt: observedHold } : {}),
          ...(warningHold !== undefined ? { warningsUnknownOrderObservedAt: warningHold } : {}),
          ...(tsunamiHold !== undefined ? { tsunamiUnknownOrderObservedAt: tsunamiHold } : {}),
        } : prev;
    const allFailedAction = holdOnlyState === prev
      ? "skipping cycle, state unchanged"
      : "skipping notifications and snapshot updates; preserving observation metadata";
    for (const e of errors) log(`[watch] ${e}; ${allFailedAction}`);
    log(`[watch] \u203b${GENERAL_DISCLAIMER}`);
    return {
      status: "fetch-failed",
      failedSources,
      baseline: options.prev === null,
      events: [],
      sinkFailures: [],
      skippedNotifications: [],
      skippedCount: 0,
      pendingNotifications: options.prev?.pending?.length ?? 0,
      droppedNotifications: 0,
      droppedNotificationsByReason: noDroppedNotifications(),
      configChanged: false,
      quakeWindowGap: false,
      errors,
      typhoonCheck,
      shortHeavyRainCheck,
      volcanoCheck,
      nextState: holdOnlyState,
      ...(rejectedWarningsBulletin ? { warningsBulletin: rejectedWarningsBulletin } : {}),
      warningsCount: 0,
      ...(warningHold !== undefined ? { warningsClearanceUnconfirmed: true as const } : {}),
      quakesCount: 0,
    };
  }
  // Registered-place areas/municipalities must exist in the
  // bulletin: a typo'd query would otherwise silently never match
  // a warning. Every place's forecast area is validated (including
  // municipality places: the area scopes municipality matching to
  // its prefecture, so an unknown or inconsistent area is a
  // configuration error, never an unscoped nationwide match).
  // Ambiguous/broad queries (same-named municipalities in several
  // prefectures, 市/県/地方, short code prefixes) are likewise
  // loud. Before a baseline these halt the cycle; after one they
  // degrade to a partial cycle (see hasWarningsBaseline). It can
  // only be judged when the warnings fetch succeeded; on a
  // warnings outage the quake side still advances (partial) and
  // the check runs on recovery.
  // `selectedWarnings` is the warning list this cycle diffs and
  // snapshots: municipality-level only in municipality mode,
  // forecast-area + municipality-level when any place matches by
  // municipality (place matching is granularity-aware, so nothing
  // double-notifies), forecast-area otherwise (unchanged).
  let selectedWarnings: WarningItem[] | undefined;
  let warningsDegraded = false;
  const placeMunicipalityCodes = new Map<string, Set<string>>();
  const describeScope = (areas: WarningArea[]): string =>
    areas
      .map((a) => (a.code ? `${a.name}（コード ${a.code}）` : a.name))
      .join("、");
  if (warningsRes.ok && (places || config.municipality)) {
    const data = warningsRes.data;
    const problems: string[] = [];
    const upstreamScopeProblems: string[] = [];
    const masterOk = (
      master: WarningArea[] | undefined,
    ): master is WarningArea[] =>
      Array.isArray(master) &&
      master.every((a) => typeof a?.name === "string");
    if (config.municipality) {
      if (
        !masterOk(data.municipalities) ||
        !Array.isArray(data.municipalityWarnings) ||
        data.municipalityWarnings.some(
          (w) => w?.granularity !== "municipality",
        )
      ) {
        problems.push(
          "warnings data carries no municipality-level warnings, so " +
            "the configured municipality cannot be watched" +
            (data.municipalityUnavailableReason
              ? ` (${data.municipalityUnavailableReason})`
              : ""),
        );
      } else {
        const resolution = resolveMunicipalityQuery(
          data.municipalities,
          config.municipality,
        );
        if (resolution.status !== "ok") {
          problems.push(
            resolution.message ||
              `municipality matches no municipality in the bulletin: ` +
                `"${config.municipality}"`,
          );
        } else if (
          data.municipalityWarnings.some((w) => {
            // Mirrors the registered-place guard below: a warning
            // naming the resolved municipality but carrying no
            // usable code (or a same-prefecture code the master
            // does not list for it) cannot be proven to be that
            // municipality -- the real bulletin names 23 same-name
            // municipality groups (e.g. four 池田町), so name-only
            // attribution could notify for, and later try to clear,
            // another prefecture's warning. Unknown, loud partial
            // failure, never matched by name alone and never
            // silently dropped while the snapshot advances past it.
            // A same-named warning with a usable other-prefecture
            // code is proven out-of-scope and stays quiet. A single
            // codeless master entry keeps the legacy name identity:
            // resolution already refused same-name ambiguity there.
            const named = resolution.matched.filter(
              (a) => a.name === w.areaName,
            );
            if (named.length === 0) return false;
            if (named.some((a) => a.code === undefined)) {
              return w.areaCode !== undefined;
            }
            const warningPrefix = municipalityWarningPrefix(w.areaCode);
            if (warningPrefix === undefined) return true;
            if (named.some((a) => a.code === w.areaCode)) return false;
            return named.some((a) => {
              const masterPrefix = municipalityWarningPrefix(a.code);
              return masterPrefix === undefined || masterPrefix === warningPrefix;
            });
          })
        ) {
          upstreamScopeProblems.push(
            "municipality-code-missing: 市町村" +
              `「${config.municipality}」` +
              `（${describeScope(resolution.matched)}）と同名の` +
              "市町村単位の警報・注意報に都道府県を特定できる" +
              "地域コードがないか照合結果と一致せず、同一市町村か確認できません。" +
              "名前だけで一致させず、市町村単位の警報・注意報は" +
              "不明として扱います（警報がないことを意味しません）",
          );
        } else {
          const codes = new Set(
            resolution.matched.map((a) => a.code).filter(Boolean),
          );
          selectedWarnings = data.municipalityWarnings.filter(
            (w) =>
              w.granularity === "municipality" &&
              (w.areaCode !== undefined
                ? codes.has(w.areaCode)
                : resolution.matched.some(
                    (a) => a.code === undefined && a.name === w.areaName,
                  )),
          );
          log(
            `[watch] municipality scope: ${describeScope(resolution.matched)}`,
          );
        }
      }
    }
    if (places) {
      // Validate every place's forecast area first; its prefecture
      // prefix(es) scope that place's municipality matching.
      const placePrefixes = new Map<string, string[]>();
      if (!masterOk(data.areas)) {
        problems.push(
          "warnings data carries no forecast-area list, so registered " +
            "place areas cannot be verified",
        );
      } else {
        for (const place of places) {
          const resolution = resolveForecastAreaQuery(data.areas, place.area);
          if (resolution.status !== "ok") {
            problems.push(
              `registered place "${place.name}": ` +
                (resolution.message ||
                  `area matches no forecast area in the bulletin: ` +
                    `"${place.area}"`),
            );
          } else {
            const prefixes = resolution.matched.map((a) =>
              warningPrefecturePrefix(a.code),
            );
            if (
              place.municipality !== undefined &&
              prefixes.some((p) => p === undefined)
            ) {
              // Mirrors core getWarnings area-code-missing: without
              // a usable prefecture code on every matched forecast
              // area, the municipality cannot be scoped to that
              // prefecture. Resolving it unscoped would widen the
              // search nationwide (a same-named or simply
              // out-of-area municipality could notify this place),
              // and scoping by the coded areas only would silently
              // drop part of the requested scope. Loud partial
              // failure via `problems`; the snapshot is kept.
              const codeless = resolution.matched.filter(
                (_, i) => prefixes[i] === undefined,
              );
              upstreamScopeProblems.push(
                `registered place "${place.name}": area-code-missing: ` +
                  `指定された予報区（${describeScope(codeless)}）に` +
                  `都道府県を特定できる地域コードがないため、` +
                  `市町村「${place.municipality}」を指定予報区の範囲に` +
                  `絞り込めません。全国へ暗黙に広げて照合することは` +
                  `しません。市町村単位の警報・注意報は不明であり、` +
                  `警報がないことを意味しません`,
              );
            } else {
              placePrefixes.set(
                place.name,
                prefixes.filter((c): c is string => c !== undefined),
              );
            }
          }
        }
      }
      const municipalityPlaces = places.filter(
        (place) => place.municipality !== undefined,
      );
      if (municipalityPlaces.length > 0) {
        if (
          !masterOk(data.municipalities) ||
          !Array.isArray(data.municipalityWarnings) ||
          data.municipalityWarnings.some(
            (w) => w?.granularity !== "municipality",
          )
        ) {
          problems.push(
            "warnings data carries no municipality list, so registered " +
              "place municipalities cannot be verified (the bulletin " +
              "may have no municipality block; not falling back to " +
              "forecast-area matching)" +
              (data.municipalityUnavailableReason
                ? ` (${data.municipalityUnavailableReason})`
                : ""),
          );
        } else {
          for (const place of municipalityPlaces) {
            const prefixes = placePrefixes.get(place.name);
            // No proven prefecture scope (unknown area, missing
            // master, or area-code-missing above): the problem is
            // already recorded; never resolve the municipality
            // unscoped nationwide as a fallback.
            if (!prefixes?.length) continue;
            const resolution = resolveMunicipalityQuery(
              data.municipalities,
              place.municipality!,
              prefixes,
            );
            if (resolution.status !== "ok") {
              const target = resolution.reason ? upstreamScopeProblems : problems;
              target.push(
                `registered place "${place.name}": ` +
                  (resolution.message ||
                    `municipality matches no municipality in the ` +
                      `bulletin: "${place.municipality}"`),
              );
            } else if (
              data.municipalityWarnings.some(
                (w) =>
                  resolution.matched.some((a) => a.name === w.areaName) &&
                  (municipalityWarningPrefix(w.areaCode) === undefined ||
                    (prefixes.includes(municipalityWarningPrefix(w.areaCode) ?? "") &&
                      !resolution.matched.some((a) => a.code === w.areaCode))),
              )
            ) {
              // A municipality warning naming the resolved
              // municipality but carrying no usable code cannot be
              // proven to be that municipality (it could be a
              // same-named one in another prefecture): unknown,
              // loud partial failure, never matched by name alone
              // and never silently dropped while the snapshot
              // advances past it. A same-named warning with a
              // usable code from another prefecture is proven
              // out-of-scope and stays quiet, as before.
              upstreamScopeProblems.push(
                `registered place "${place.name}": ` +
                  `municipality-code-missing: 市町村「${place.municipality}」` +
                  `（${describeScope(resolution.matched)}）と同名の` +
                  `市町村単位の警報・注意報に都道府県を特定できる` +
                  `地域コードがないか照合結果と一致せず、同一市町村か確認できません。` +
                  `名前だけで一致させず、市町村単位の警報・注意報は` +
                  `不明として扱います（警報がないことを意味しません）`,
              );
            } else {
              placeMunicipalityCodes.set(
                place.name,
                new Set(
                  resolution.matched
                    .map((a) => a.code)
                    .filter((c): c is string => c !== undefined),
                ),
              );
              log(
                `[watch] place "${place.name}" municipality scope: ` +
                  describeScope(resolution.matched),
              );
            }
          }
          if (problems.length === 0 && upstreamScopeProblems.length === 0) {
            selectedWarnings = [
              ...data.warnings,
              ...data.municipalityWarnings,
            ];
          }
        }
      } else if (problems.length === 0) {
        for (const place of places) {
          const resolution = resolveForecastAreaQuery(data.areas!, place.area);
          if (resolution.status === "ok") {
            log(
              `[watch] place "${place.name}" forecast-area scope: ` +
                describeScope(resolution.matched),
            );
          }
        }
      }
    }
    if (problems.length > 0 || upstreamScopeProblems.length > 0) {
      const needsConfiguration = !hasWarningsBaseline && problems.length > 0;
      // Loud partial failure, never a whole-cycle halt: warnings are
      // not diffed or advanced this cycle. Only configuration
      // problems suppress initial quakes; a bulletin anomaly
      // does not affect other sources. Either way the
      // tsunami source still diffs/notifies/advances and pending
      // retries run: a scope typo must not silence tsunami/typhoon alerts.
      warningsDegraded = true;
      if (!failedSources.includes("warnings")) failedSources.push("warnings");
      if (needsConfiguration) suppressWarningsQuakes = true;
      errors.push(
        `warnings scope verification failed: ${[...problems, ...upstreamScopeProblems].join("; ")}` +
          (needsConfiguration
            ? " (no warnings baseline yet: warnings/quakes not " +
              "advanced this cycle, tsunami/typhoons still diff/notify)"
            : ""),
      );
    }
  }
  // B1: cleared events need a comparable, newer bulletin that
  // proves coverage of the area. The snapshot records the bulletin
  // it came from; absence in a missing/older/same-time-contradictory
  // bulletin is unknown, never a 解除. A legacy snapshot without
  // bulletin identity re-baselines only the cleared side on the
  // first timed bulletin (new warnings still notify). Config-change
  // and unbaselined cycles baseline as before and simply record the
  // current bulletin. Injected data without a report time and a
  // legacy snapshot keeps the historical diff (core bulletins
  // always carry a parseable ReportDateTime).
  let warningsSuppressCleared = false;
  let warningsSameBulletinForRetry = false;
  let warningsClearedKeys: Set<string> | undefined;
  // Coverage proof for an arbitrary warning identity in this
  // cycle's bulletin (B1 hasCoverage), reused by the B2 pending
  // supersession check; set only when the B1 comparison ran.
  let warningsCoverageProof:
    | ((w: WarningSnapshotEntry) => boolean)
    | undefined;
  let warningsRetained: Record<string, WarningSnapshotEntry> = {};
  const prevConfigEarly = options.prev?.config
    ? normalizeWatchConfig(options.prev.config)
    : undefined;
  const warningsWillBaseline =
    options.prev !== null &&
    (options.prev.config === undefined ||
      options.prev.baselined?.warnings === false ||
      (prevConfigEarly !== undefined &&
        (prevConfigEarly.area !== config.area ||
          prevConfigEarly.municipality !== config.municipality ||
          prevConfigEarly.placesHash !== config.placesHash)));
  if (
    warningsRes.ok &&
    !warningsDegraded &&
    !suppressWarningsQuakes &&
    options.prev !== null &&
    !warningsWillBaseline
  ) {
    const data = warningsRes.data;
    const currentWarnings = selectedWarnings ?? data.warnings;
    const currentMs =
      typeof data.reportDateTime === "string"
        ? Date.parse(data.reportDateTime)
        : Number.NaN;
    const prevBulletin = options.prev.warningsBulletin;
    const holdWarnings = (reason: string) => {
      warningsDegraded = true;
      if (!failedSources.includes("warnings")) failedSources.push("warnings");
      errors.push(
        `warnings bulletin held as unknown: ${reason}; ` +
          "previous warnings snapshot kept (not an all-clear)",
      );
    };
    const proof = (
      master: WarningArea[] | undefined,
      matched: WarningArea[] | undefined,
      granularity: WarningGranularity,
      w: WarningSnapshotEntry,
    ): boolean => {
      const entries = [...(master ?? []), ...(matched ?? [])];
      if (w.areaCode !== undefined) {
        if (entries.some((a) => a.code === w.areaCode)) return true;
      } else if (entries.some((a) => a.code === undefined && a.name === w.areaName) &&
        !entries.some((a) => a.code !== undefined && a.name === w.areaName)) {
        // A single coded name in a partial bulletin does not identify a
        // previously uncoded area, especially for same-name municipalities.
        return true;
      }
      return currentWarnings.some(
        (c) =>
          (c.granularity ?? "forecast-area") === granularity &&
          (w.areaCode !== undefined
            ? c.areaCode === w.areaCode
            : c.areaCode === undefined && c.areaName === w.areaName &&
              !entries.some((a) => a.code !== undefined && a.name === w.areaName)),
      );
    };
    const hasCoverage = (w: WarningSnapshotEntry): boolean => {
      const granularity = w.granularity ?? "forecast-area";
      return granularity === "municipality"
        ? proof(data.municipalities, data.municipalityFilter?.matchedMunicipalities, granularity, w)
        : proof(data.areas, data.areaFilter?.matchedAreas, granularity, w);
    };
    warningsCoverageProof = hasCoverage;
    if (prevBulletin !== undefined) {
      const prevMs = Date.parse(prevBulletin.reportDateTime);
      if (!Number.isFinite(currentMs)) {
        holdWarnings(
          "current bulletin has no parseable report time to compare " +
            `against the snapshot bulletin ${prevBulletin.reportDateTime}`,
        );
      } else if (currentMs < prevMs) {
        holdWarnings(
          `current bulletin ${data.reportDateTime} is older than the ` +
            `snapshot bulletin ${prevBulletin.reportDateTime}`,
        );
      } else if (currentMs === prevMs) {
        const currentKeys = new Set(currentWarnings.map((w) => warningKey(w)));
        const missing = Object.entries(options.prev.warnings).filter(([key]) => !currentKeys.has(key));
        if (
          [...currentKeys].some((key) => !Object.hasOwn(options.prev!.warnings, key)) ||
          missing.some(([, warning]) => hasCoverage(warning))
        ) {
          holdWarnings(
            `same report time ${data.reportDateTime} as the snapshot ` +
              "bulletin but a different warning set (contradiction)",
          );
        } else {
          // Re-reading the same partial bulletin must keep, not lose, unresolved carryover.
          warningsSuppressCleared = true;
          warningsSameBulletinForRetry = warningsRes.source.url === prevBulletin.sourceUrl;
          warningsRetained = Object.fromEntries(missing);
        }
      } else {
        // Newer bulletin: a previous warning may clear only when
        // this bulletin proves it covers that area at that
        // granularity -- the area master names it (explicit
        // no-warning entry included), a filter matched it, or a
        // current warning for the same area remains. Unproven
        // entries are retained for the next bulletin, not cleared.
        warningsClearedKeys = new Set();
        const currentMap = new Map(currentWarnings.map((w) => [warningKey(w), w]));
        const transitions = warningKeyTransitions(options.prev.warnings, currentMap);
        for (const [key, w] of Object.entries(options.prev.warnings)) {
          if (currentMap.has(key)) continue;
          if (transitions.coveredOld.has(key)) {
            if (transitions.ambiguousOld.has(key)) warningsRetained[key] = w;
            continue;
          }
          if (hasCoverage(w)) warningsClearedKeys.add(key);
          else warningsRetained[key] = w;
        }
        if (Object.keys(warningsRetained).length > 0) {
          log(
            `[watch] ${Object.keys(warningsRetained).length} previous ` +
              "warning(s) not covered by the newer bulletin at their " +
              "granularity; keeping them as unknown instead of " +
              "notifying 解除",
          );
        }
      }
    } else if (Number.isFinite(currentMs)) {
      warningsSuppressCleared = true;
      log(
        "[watch] previous warnings snapshot has no bulletin identity " +
          "(written before bulletin tracking); re-baselining the " +
          "cleared side this cycle (no first 解除), new warnings " +
          "still notify",
      );
    }
  }
  const warningsUsable =
    warningsRes.ok && !warningsDegraded && !suppressWarningsQuakes;
  if (warningHold !== undefined && !warningAfterHold && warningsUsable) {
    // Warn about positive observations, but do not drop prior warning
    // entries or announce a clearance from a pre-hold bulletin.
    warningsSuppressCleared = true;
    warningsSameBulletinForRetry = false;
    warningsClearedKeys = undefined;
    log("[watch] warnings clearance held: no verified post-observation bulletin");
    if (!warningsWillBaseline) {
      const previous = options.prev?.warnings ?? {};
      const current = new Map((selectedWarnings ?? warningsRes.data.warnings)
        .map((w) => [warningKey(w), w]));
      const aligned = warningKeyTransitions(previous, current);
      for (const [key, warning] of Object.entries(previous)) {
        if (!current.has(key) && (!aligned.coveredOld.has(key) || aligned.ambiguousOld.has(key))) {
          warningsRetained[key] = warning;
        }
      }
    }
  }
  const quakesUsable = quakesRes.ok && !suppressWarningsQuakes;
  if (failedSources.length >= 1) {
    // Decoupled sources: the healthy sources still diff/notify/
    // advance and pending retries still run. Each failed source's
    // snapshot is carried over untouched below, so missing data can
    // never fabricate "cleared" events.
    for (const e of errors) {
      log(
        `[watch] ${e}; continuing with the other sources only ` +
          `(partial cycle, failed source snapshot kept)`,
      );
    }
    log(`[watch] ※${GENERAL_DISCLAIMER}`);
  }

  const warnings = warningsUsable
    ? (selectedWarnings ?? warningsRes.data.warnings)
    : [];
  const rawQuakes = quakesUsable ? quakesRes.data : [];
  const quakes =
    config.minScale === undefined
      ? rawQuakes
      : rawQuakes.filter((q) => q.maxScale >= config.minScale!);

  // Bind the snapshot to its filter configuration. If the previous
  // state was taken under different filters, diffing across them
  // would fabricate "cleared" events (area narrowed) or flood "new"
  // events (area widened / minScale lowered), so the affected source
  // re-baselines this cycle instead. The other source still diffs
  // normally, and pending retries below are unaffected. A state file
  // from before config binding has unknown configuration: both
  // sources re-baseline once.
  let warningsBaseline = false;
  let quakesBaseline = false;
  if (options.prev) {
    if (options.prev.config === undefined) {
      warningsBaseline = true;
      quakesBaseline = true;
      log(
        "[watch] previous state has no recorded area/minScale " +
          "configuration (written before config binding); re-baselining " +
          "warnings and quakes this cycle to avoid false cleared/new " +
          "notifications. Pending notifications are still retried.",
      );
    } else {
      const prevConfig = normalizeWatchConfig(options.prev.config);
      if (
        prevConfig.area !== config.area ||
        prevConfig.municipality !== config.municipality
      ) {
        warningsBaseline = true;
        const describe = (c: WatchConfig): string =>
          c.municipality
            ? `municipality:${c.municipality}`
            : (c.area ?? "nationwide");
        log(
          `[watch] warning area configuration changed ` +
            `(${describe(prevConfig)} -> ${describe(config)}); ` +
            "re-baselining warnings this cycle instead of diffing across " +
            "configurations (no false cleared/new notifications)",
        );
      }
      if (prevConfig.placesHash !== config.placesHash) {
        // Places affect both sources' notification set; diffing
        // across the change would flood new-place events or
        // fabricate cleared ones, so both re-baseline. Only the
        // count is logged, never names/coordinates.
        warningsBaseline = true;
        quakesBaseline = true;
        log(
          `[watch] registered places configuration changed ` +
            `(${prevConfig.placesHash ? "places" : "none"} -> ` +
            `${config.placesHash ? `${places?.length ?? 0} place(s)` : "none"}); ` +
            "re-baselining warnings and quakes this cycle instead of " +
            "diffing across configurations (no flood of already-active " +
            "events; use notifyInitial to be told what is active)",
        );
      }
      if (prevConfig.minScale !== config.minScale) {
        quakesBaseline = true;
        log(
          `[watch] quake minScale configuration changed ` +
            `(${prevConfig.minScale ?? "none"} -> ${config.minScale ?? "none"}); ` +
            "re-baselining quakes this cycle instead of diffing across " +
            "configurations (no flood of already-past quakes)",
        );
      }
    }
  }
  // A source marked unbaselined in the previous state (its fetch
  // failed before any trustworthy snapshot existed) baselines on
  // this fetch instead of diffing against an empty snapshot.
  if (options.prev?.baselined?.warnings === false && !warningsBaseline) {
    warningsBaseline = true;
    log(
      "[watch] warnings have no baseline yet (earlier fetch failure); " +
        "baselining warnings this cycle instead of diffing",
    );
  }
  if (options.prev?.baselined?.quakes === false && !quakesBaseline) {
    quakesBaseline = true;
    log(
      "[watch] quakes have no baseline yet (earlier fetch failure); " +
        "baselining quakes this cycle instead of diffing",
    );
  }
  // Tsunami is nationwide and unfiltered, so area/municipality/
  // places/minScale changes do not re-baseline it (that would
  // suppress a genuine escalation after a config tweak). Only a
  // missing snapshot (state written before tsunami support, or a
  // first cycle whose tsunami fetch failed) or an explicit
  // unbaselined flag baselines it, silently unless notifyInitial.
  let tsunamiBaseline = false;
  if (
    options.prev &&
    (options.prev.tsunami === undefined ||
      options.prev.baselined?.tsunami === false)
  ) {
    tsunamiBaseline = true;
    log(
      "[watch] tsunami has no baseline yet (state written before " +
        "tsunami support or earlier fetch failure); baselining " +
        "tsunami this cycle instead of diffing",
    );
  }
  // Typhoons are nationwide and unfiltered like tsunami, so config
  // changes do not re-baseline them. Only a missing snapshot (state
  // written before typhoon polling, or a first cycle whose typhoon
  // fetch failed) or an explicit unbaselined flag baselines them,
  // silently unless notifyInitial. Logged only when this cycle
  // actually fetches (a throttled cycle would repeat the line).
  let typhoonsBaseline = false;
  if (
    options.prev &&
    (options.prev.typhoons === undefined ||
      options.prev.baselined?.typhoons === false)
  ) {
    typhoonsBaseline = true;
    if (typhoonsRes?.ok) {
      log(
        "[watch] typhoons have no baseline yet (state written before " +
          "typhoon polling or earlier fetch failure); baselining " +
          "typhoons this cycle instead of diffing",
      );
    }
  }
  // Short-heavy-rain / volcano are nationwide and unfiltered
  // like tsunami, so config changes do not re-baseline them.
  // Only a missing snapshot (state written before polling was
  // wired, or a first cycle whose fetch failed) or an explicit
  // unbaselined flag baselines them, silently unless
  // notifyInitial.
  let shortHeavyRainBaseline = false;
  if (
    options.prev &&
    (options.prev.shortHeavyRain === undefined ||
      options.prev.baselined?.shortHeavyRain === false)
  ) {
    shortHeavyRainBaseline = true;
    if (shortHeavyRainRes?.ok) {
      log(
        "[watch] short-heavy-rain has no baseline yet (state " +
          "written before short-heavy-rain polling or earlier " +
          "fetch failure); baselining short-heavy-rain this " +
          "cycle instead of diffing",
      );
    }
  }
  let volcanoBaseline = false;
  if (
    options.prev &&
    (options.prev.volcano === undefined ||
      options.prev.baselined?.volcano === false)
  ) {
    volcanoBaseline = true;
    if (volcanoRes?.ok) {
      log(
        "[watch] volcano has no baseline yet (state written " +
          "before volcano polling or earlier fetch failure); " +
          "baselining volcano this cycle instead of diffing",
      );
    }
  }
  const configChanged = warningsBaseline || quakesBaseline;
  // If a source fails again before baselining (first run, unknown or
  // changed configuration, or already unbaselined), the next state
  // must keep saying so; a successful fetch always baselines it.
  const warningsUnbaselinedNext =
    !warningsUsable &&
    (options.prev === null || warningsBaseline);
  const quakesUnbaselinedNext =
    !quakesUsable && (options.prev === null || quakesBaseline);
  const tsunamiUnbaselinedNext =
    !tsunamiRes.ok && (options.prev === null || tsunamiBaseline);
  // A throttled cycle must preserve an existing unbaselined flag
  // (the previous attempt failed before any baseline and the retry
  // is not due yet); a successful fetch always baselines.
  const typhoonsOk = typhoonsRes?.ok === true;
  const typhoonExclusions: NonNullable<WatchState["typhoonOrderExclusions"]> = {};
  const rememberExclusion = (
    key: string,
    receipt: NonNullable<WatchState["typhoonOrderExclusions"]>[string],
    previouslyAccepted = false,
  ) => {
    const at = typhoonPublishedAt(receipt.reportDateTime);
    // A withdrawal/conflict that fenced a carried notice must remain
    // until that notice ages out, not just while reports are fresh.
    const matchingPending = key !== "*" && observedPending?.some((entry) => {
      const age = now.getTime() - Date.parse(entry.firstFailedAt);
      const queuedAt = typhoonPublishedAt(entry.event.occurredAt);
      return entry.event.kind === "typhoon" && entry.event.key.startsWith(`${key}|`) &&
        Number.isFinite(age) && age <= MAX_PENDING_AGE_MS &&
        (queuedAt === undefined || (at !== undefined && queuedAt <= at));
    });
    if (at === undefined || (!previouslyAccepted && at > now.getTime()) ||
        (!matchingPending && now.getTime() - at > TYPHOON_ORDER_WINDOW_MS)) return;
    const previous = typhoonPublishedAt(typhoonExclusions[key]?.reportDateTime);
    if (previous === undefined || at >= previous) typhoonExclusions[key] = receipt;
  };
  for (const [key, receipt] of Object.entries(options.prev?.typhoonOrderExclusions ?? {})) {
    rememberExclusion(key, receipt, true);
  }
  if (typhoonsRes?.ok) {
    for (const { eventId, ...receipt } of typhoonsRes.data.orderExclusions ?? []) {
      rememberExclusion(eventId ? `tc:${eventId}` : "*", receipt);
    }
  }
  const gapAge = gapBefore === undefined ? Infinity : now.getTime() - gapBefore;
  // Until an end report is published after the unread ambiguity was
  // observed, no old end may escape on the next apparently clear read.
  // This is a conservative hold, not an estimate of either peer's time.
  const unresolvedPeerAt = unreadOrderThisCycle
    ? observedHold
    : gapAge <= TYPHOON_ORDER_WINDOW_MS
      ? options.prev?.typhoonUnknownOrderObservedAt
      : undefined;
  const typhoonAfterExclusions = (b: TyphoonBulletin): boolean => {
    const at = typhoonPublishedAt(b.reportDateTime) ?? -Infinity;
    const keyed = typhoonPublishedAt(typhoonExclusions[typhoonKey(b)]?.reportDateTime) ?? -Infinity;
    const unattributed = b.ended
      ? (typhoonPublishedAt(typhoonExclusions["*"]?.reportDateTime) ?? -Infinity)
      : -Infinity;
    const unreadFence = b.ended
      ? (typhoonPublishedAt(unresolvedPeerAt) ?? -Infinity) : -Infinity;
    return at > Math.max(keyed, unattributed, unreadFence);
  };
  const orderedTyphoons = typhoonsRes?.ok ? {
    ...typhoonsRes.data,
    typhoons: typhoonsRes.data.typhoons.filter((b) =>
      typhoonAfterExclusions(b) &&
      (typhoonPublishedAt(b.reportDateTime) ?? Infinity) <= now.getTime() &&
      (!b.ended || typhoonsRes.data.feedCoverage.uncheckedSlots.length === 0) &&
      typhoonNotRegressed(b, options.prev?.typhoons?.[typhoonKey(b)])),
    staleBulletins: typhoonsRes.data.staleBulletins.filter((b) => {
      const at = typhoonPublishedAt(b.reportDateTime);
      const previousAt = typhoonPublishedAt(
        options.prev?.typhoons?.[typhoonKey(b)]?.reportDateTime,
      );
      return at !== undefined && at <= now.getTime() &&
        (previousAt === undefined || at > previousAt);
    }),
  } : undefined;
  const typhoonsUnbaselinedNext =
    !typhoonsOk &&
    (options.prev?.baselined?.typhoons === false ||
      (typhoonsRes !== null &&
        !typhoonsRes.ok &&
        (options.prev === null || typhoonsBaseline)));
  const shortHeavyRainUnbaselinedNext =
    shortHeavyRainRes === null
      ? options.prev?.baselined?.shortHeavyRain === false
      : !shortHeavyRainRes.ok && (options.prev === null || shortHeavyRainBaseline);
  const volcanoUnbaselinedNext =
    volcanoRes === null
      ? options.prev?.baselined?.volcano === false
      : !volcanoRes.ok && (options.prev === null || volcanoBaseline);

  // Merge previously seen quake keys so a quake that ages out of the
  // fetched window is not "new" again if it reappears; cap the list.
  // The seen set tracks the full fetched window (before minScale
  // filtering), which is also what the gap check below compares.
  const fresh = snapshotStateInternal(
    warningsUsable ? warnings : [],
    quakesUsable ? rawQuakes : [],
    now,
    config,
    tsunamiRes.ok ? tsunamiRes.data : undefined,
    orderedTyphoons,
    undefined,
    undefined,
    shortHeavyRainRes?.ok ? shortHeavyRainRes.data : undefined,
    options.prev?.shortHeavyRain,
    volcanoRes?.ok ? volcanoRes.data : undefined,
    options.prev?.volcano,
  );
  if (unresolvedPeerAt !== undefined) fresh.typhoonUnknownOrderObservedAt = unresolvedPeerAt;
  if (Object.keys(typhoonExclusions).length > 0) {
    fresh.typhoonOrderExclusions = typhoonExclusions;
  }
  // Tornado is still diff-only until live notification is
  // accepted. An unrelated poll must not clear an explicitly
  // saved snapshot. Short-heavy-rain / volcano advance via
  // snapshotState above on a successful opt-in fetch; otherwise their
  // previous snapshots are kept untouched below.
  if (options.prev?.tornado !== undefined) fresh.tornado = options.prev.tornado;
  if (!shortHeavyRainRes?.ok && options.prev?.shortHeavyRain !== undefined) {
    fresh.shortHeavyRain = options.prev.shortHeavyRain;
  }
  if (!volcanoRes?.ok && options.prev?.volcano !== undefined) {
    fresh.volcano = options.prev.volcano;
  }
  if (!warningsUsable) fresh.warnings = options.prev?.warnings ?? {};
  if (warningHold !== undefined && !(warningsUsable && warningAfterHold)) {
    fresh.warningsUnknownOrderObservedAt = warningHold;
  }
  if (tsunamiHold !== undefined && !tsunamiAfterHold) {
    fresh.tsunamiUnknownOrderObservedAt = tsunamiHold;
  }
  // B1 bulletin identity: advance only on a usable timed bulletin;
  // a held/failed cycle keeps the previous identity so recovery is
  // still compared against the last trusted bulletin. Retained
  // (coverage-unproven) warnings merge under the fresh snapshot.
  if (
    warningsUsable &&
    typeof warningsRes.data.reportDateTime === "string" &&
    Number.isFinite(Date.parse(warningsRes.data.reportDateTime))
  ) {
    const prevBulletin = options.prev?.warningsBulletin;
    fresh.warningsBulletin =
      prevBulletin !== undefined &&
      Date.parse(prevBulletin.reportDateTime) ===
        Date.parse(warningsRes.data.reportDateTime)
        ? prevBulletin
        : {
            reportDateTime: warningsRes.data.reportDateTime,
            sourceUrl: warningsRes.source.url,
          };
  } else if (options.prev?.warningsBulletin !== undefined) {
    fresh.warningsBulletin = options.prev.warningsBulletin;
  }
  if (warningsUsable && Object.keys(warningsRetained).length > 0) {
    fresh.warnings = { ...warningsRetained, ...fresh.warnings };
  }
  // Keep the last real bulletin across failures AND empty windows:
  // the latter still report no-bulletin-in-feed in the poll outcome.
  if (
    options.prev?.tsunami !== undefined &&
    (!tsunamiRes.ok || tsunamiRes.data.state === "no-bulletin-in-feed")
  ) {
    fresh.tsunami = options.prev.tsunami;
  }
  // Typhoon fetch failed or was throttled: keep the previous
  // per-cyclone snapshot untouched, so recovery diffs against the
  // last known bulletins and neither case is recorded as
  // no-bulletin / no typhoon. An attempted cycle (success or
  // failure) advances the throttle clock; a throttled cycle keeps
  // the previous attempt time.
  if (!typhoonsRes?.ok && options.prev?.typhoons !== undefined) {
    fresh.typhoons = options.prev.typhoons;
  }
  if (orderedTyphoons !== undefined) {
    // Keep bounded ordering evidence through complete empty feeds as
    // well as partial reads. It is never a current retry proof.
    const retained: Record<string, TyphoonSnapshotEntry> = {};
    for (const [key, before] of Object.entries(options.prev?.typhoons ?? {})) {
      const at = typhoonPublishedAt(before.reportDateTime);
      const age = at === undefined ? Infinity : now.getTime() - at;
      if (orderedTyphoons.feedCoverage.uncheckedSlots.length > 0 ||
          (age >= 0 && age <= TYPHOON_ORDER_WINDOW_MS)) retained[key] = before;
    }
    fresh.typhoons = { ...retained, ...fresh.typhoons };
  }
  if (typhoonsRes !== null) {
    fresh.typhoonsCheckedAt = now.toISOString();
  } else if (options.prev?.typhoonsCheckedAt !== undefined) {
    fresh.typhoonsCheckedAt = options.prev.typhoonsCheckedAt;
  }
  if (!quakesUsable) {
    fresh.quakes = options.prev?.quakes ?? [];
  } else if (options.prev) {
    // Keep the strongest severity ever seen per quake, so a
    // downgraded revision does not erase the upgrade baseline.
    fresh.quakes = mergeSeenQuakes(fresh.quakes, options.prev.quakes).slice(
      0,
      MAX_SEEN_QUAKES,
    );
  }
  if (
    warningsUnbaselinedNext ||
    quakesUnbaselinedNext ||
    tsunamiUnbaselinedNext ||
    typhoonsUnbaselinedNext ||
    shortHeavyRainUnbaselinedNext ||
    volcanoUnbaselinedNext
  ) {
    fresh.baselined = {
      warnings: !warningsUnbaselinedNext,
      quakes: !quakesUnbaselinedNext,
      tsunami: !tsunamiUnbaselinedNext,
      typhoons: !typhoonsUnbaselinedNext,
      shortHeavyRain: !shortHeavyRainUnbaselinedNext,
      volcano: !volcanoUnbaselinedNext,
    };
  }

  // A bulletin without a usable municipality block still diffs at
  // forecast-area granularity (nationwide/area/forecast-place
  // watches); its events and the cycle outcome carry the unknown
  // explicitly so neither a 解除 notice nor a warnings=0 summary
  // reads as a municipality-level all-clear. Municipality watches
  // already degraded above and emit no warning events.
  const municipalityReason = warningsRes.ok
    ? warningsRes.data.municipalityUnavailableReason
    : undefined;
  const warningsMunicipalityUnknown =
    warningsRes.ok && warningsRes.data.municipalityWarnings === undefined
      ? isWarningMunicipalityReason(municipalityReason)
        ? municipalityReason
        : // A malformed/overlong injected reason must not break
          // notification formatting; the generic reason still
          // states the unknown truthfully.
          "集約通報に市町村等ブロックがありません"
      : undefined;
  const warningAttribution: SourceInfo | undefined = warningsRes.ok ? (() => {
    const { publishedAt, ...source } = warningsRes.source;
    const fromBulletin = warningsRes.data.reportDateTime;
    // A supplied fetcher can disagree with its source metadata.
    // A conflict is not proof of freshness. Render one consistent
    // timestamp (or none) in all notices and summaries.
    if (fromBulletin !== undefined && publishedAt !== undefined &&
        Date.parse(fromBulletin) !== Date.parse(publishedAt)) return source;
    const reportDateTime = fromBulletin ?? publishedAt;
    return reportDateTime !== undefined && Number.isFinite(Date.parse(reportDateTime))
      ? { ...source, publishedAt: reportDateTime }
      : source;
  })() : undefined;
  // A municipality watch on a bulletin without a usable
  // municipality block comes back from core as a
  // municipality-unavailable error, not an ok Result: the
  // bulletin was fetched, so its source and report/retrieval
  // times still belong in the outcome (presenters must be able
  // to attribute the unknown), even though no warning state
  // advances and warnings stays a failed source.
  const outcomeWarningsBulletin: PollOutcome["warningsBulletin"] =
    warningAttribution
      ? {
          ...(warningAttribution.publishedAt !== undefined
            ? { reportDateTime: warningAttribution.publishedAt }
            : {}),
          retrievedAt: warningAttribution.retrievedAt,
          sourceName: warningAttribution.name,
          sourceUrl: warningAttribution.url,
          ...(warningsMunicipalityUnknown !== undefined
            ? { municipalityUnknown: warningsMunicipalityUnknown }
            : {}),
        }
      : rejectedWarningsBulletin;
  const events: WatchEvent[] = [];
  if (warningsUsable && warningAttribution) {
    events.push(
      ...diffWarnings(options.prev, warnings, warningAttribution, {
        notifyInitial: options.notifyInitial,
        lang: options.lang,
        baseline: warningsBaseline,
        places,
        placeMunicipalityCodes,
        suppressCleared: warningsSuppressCleared,
        clearedKeys: warningsClearedKeys,
        municipalityUnknown: warningsMunicipalityUnknown,
      }),
    );
  }
  if (quakesUsable) {
    events.push(
      ...diffQuakes(options.prev, quakes, quakesRes.source, {
        notifyInitial: options.notifyInitial,
        baseline: quakesBaseline,
        places,
      }),
    );
  }
  if (tsunamiRes.ok) {
    events.push(
      ...diffTsunami(options.prev, tsunamiRes.data, tsunamiRes.source, {
        notifyInitial: options.notifyInitial,
        baseline: tsunamiBaseline,
        places,
        clearanceUnconfirmed: tsunamiHold !== undefined && !tsunamiAfterHold,
      }),
    );
  }
  if (typhoonsRes?.ok && orderedTyphoons !== undefined) {
    const provenPrior = Object.fromEntries(
      Object.entries(options.prev?.typhoons ?? {}).filter(([key, before]) =>
        (typhoonPublishedAt(before.reportDateTime) ?? -Infinity) >
          (typhoonPublishedAt(typhoonExclusions[key]?.reportDateTime) ?? -Infinity) ||
        typhoonExclusions[key] === undefined),
    );
    const prior = options.prev !== null
      ? { ...options.prev, typhoons: options.prev.typhoons === undefined ? undefined : provenPrior }
      : null;
    events.push(
      ...diffTyphoons(prior, orderedTyphoons, typhoonsRes.source, {
        notifyInitial: options.notifyInitial,
        baseline: typhoonsBaseline,
        places,
      }),
    );
  }
  // WX-O long-feed observations intentionally do not enter the outbox.
  // A previously unseen URL can predate a newer correction or withdrawal.
  // Only explicit diffState callers may inspect these candidates.

  // Gap detection: a full window containing none of the previously
  // seen quakes means the window may have slid past unnotified
  // quakes between cycles (aftershock burst, long downtime). A
  // non-full window reaches back as far as the API serves, and any
  // overlap proves continuity, so neither is a gap. Baseline cycles
  // (first run / config change) cannot judge continuity and are
  // already logged as re-baselines.
  const prevSeen = new Set(
    (options.prev?.quakes ?? []).map((e) => parseSeenQuakeEntry(e).base),
  );
  const quakeWindowGap =
    quakesUsable &&
    options.prev !== null &&
    !quakesBaseline &&
    prevSeen.size > 0 &&
    rawQuakes.length >= quakeLimit &&
    !rawQuakes.some((q) => prevSeen.has(quakeKey(q)));
  if (quakeWindowGap && options.prev && quakesUsable) {
    log(
      `[watch] quake window gap possible: fetched ${rawQuakes.length} ` +
        `quakes (limit ${quakeLimit}) with no overlap against the ` +
        "previous snapshot; unnotified quakes may have been missed",
    );
    events.push(
      quakeGapEvent(options.prev, rawQuakes, quakeLimit, quakesRes.source, places),
    );
  }

  // B2: assign each warning (slice 2), tsunami (slice 4) and
  // typhoon (slice 7)
  // transition this cycle a generation from its persisted
  // monotonic sequence, and remember its identity so a failed
  // send queues it with the entry and a carried entry from an
  // older generation of the same key can be expired before any
  // retry is attempted. The sequences are carried in fresh state
  // even on cycles with no such events, so generations never
  // repeat across restarts. (On dry-run fresh is discarded and
  // nothing is consumed.)
  let warningTransitionSeq = options.prev?.warningTransitionSeq ?? 0;
  let tsunamiTransitionSeq = options.prev?.tsunamiTransitionSeq ?? 0;
  let typhoonTransitionSeq = options.prev?.typhoonTransitionSeq ?? 0;
  const eventTransitions = new Map<
    WatchEvent,
    NonNullable<PendingNotification["transition"]>
  >();
  for (const event of events) {
    if (event.kind === "tsunami") {
      tsunamiTransitionSeq++;
      // Only attach an identity that provably names this event's
      // bulletin; anything else queues as a legacy entry and is
      // held at retry time rather than superseded on a guess.
      if (
        tsunamiRes.ok &&
        event.key === `tsunami|${tsunamiSnapshotKey(tsunamiRes.data)}`
      ) {
        const state = tsunamiRes.data.state;
        const prevState = tsunamiBaseline
          ? undefined
          : options.prev?.tsunami?.state;
        eventTransitions.set(event, {
          source: "tsunami",
          key: "tsunami",
          direction:
            state === "cleared" ||
            (state === "forecast-only" && prevState === "active")
              ? "cleared"
              : "issued",
          generation: tsunamiTransitionSeq,
          state,
          ...(prevState !== undefined ? { prevState } : {}),
          ...(tsunamiContainsDowngrade(
            tsunamiBaseline ? undefined : options.prev?.tsunami?.areas,
            tsunamiRes.data,
          )
            ? { containsDowngrade: true as const }
            : {}),
          snapshotKey: tsunamiSnapshotKey(tsunamiRes.data),
        });
      }
      continue;
    }
    if (event.kind === "typhoon") {
      typhoonTransitionSeq++;
      // Only attach an identity that provably names this event's
      // bulletin; anything else queues as a legacy entry and is
      // held at retry time rather than superseded on a guess.
      if (orderedTyphoons !== undefined) {
        for (const b of orderedTyphoons.typhoons) {
          const change = (["new", "escalated", "ended"] as const).find(
            (c) =>
              event.key ===
              `${typhoonKey(b)}|${c}|${b.serial ?? b.reportDateTime ?? ""}`,
          );
          if (change === undefined) continue;
          eventTransitions.set(event, {
            source: "typhoon",
            key: typhoonKey(b),
            direction: change === "ended" ? "cleared" : "issued",
            generation: typhoonTransitionSeq,
            change,
            ...(change === "ended" ? { bulletinProof: typhoonBulletinProof(b) } : {}),
            ...(change === "escalated" &&
            b.analysis?.intensityClass !== undefined
              ? { intensityClass: b.analysis.intensityClass }
              : {}),
          });
          break;
        }
      }
      continue;
    }
    if (event.kind !== "warning-new" && event.kind !== "warning-cleared") {
      continue;
    }
    warningTransitionSeq++;
    const entry =
      event.kind === "warning-new"
        ? fresh.warnings[event.key]
        : options.prev?.warnings[event.key];
    // Only attach an identity that provably names this event's
    // warning; anything else queues as a legacy entry and is held
    // at retry time rather than superseded on a guess.
    if (entry && warningKey(entry) === event.key) {
      eventTransitions.set(event, {
        source: "warnings",
        key: event.key,
        direction: event.kind === "warning-new" ? "issued" : "cleared",
        generation: warningTransitionSeq,
        kindName: entry.kindName,
        ...(entry.kindCode !== undefined
          ? { kindCode: entry.kindCode }
          : {}),
        areaName: entry.areaName,
        ...(entry.areaCode !== undefined
          ? { areaCode: entry.areaCode }
          : {}),
        ...(entry.granularity !== undefined
          ? { granularity: entry.granularity }
          : {}),
      });
    }
  }
  if (warningTransitionSeq > 0) {
    fresh.warningTransitionSeq = warningTransitionSeq;
  }
  if (tsunamiTransitionSeq > 0) {
    fresh.tsunamiTransitionSeq = tsunamiTransitionSeq;
  }
  if (typhoonTransitionSeq > 0) {
    fresh.typhoonTransitionSeq = typhoonTransitionSeq;
  }

  // B2 slice 2 verdict for one carried pending entry, judged
  // before sink resolution so a superseded entry expires even
  // when its sink is unconfigured or destination-held, and before
  // this cycle's new events are dispatched so a re-issue can
  // never be followed by the stale clear it replaced.
  // - drop: a newer transition for the same key was observed this
  //   cycle, or the current bulletin proves the queued assertion
  //   stale (cleared but active again; issued but proven cleared).
  // - hold: a cleared assertion whose current state is unknown
  //   (fetch failed / degraded / baseline / coverage unproven /
  //   ambiguous identity match), or a legacy cleared entry whose
  //   generation is unproven. No send, no attempt charged; the
  //   staleness bound eventually drops it.
  // - retry: everything else, including issued entries under
  //   unknown current state (the historical partial-cycle retry;
  //   only the all-clear direction is held on unknown state).
  // B2 slice 4 verdict for one carried pending tsunami entry,
  // same contract as the warning verdict below. Tsunami is one
  // nationwide stream: any newer generation (this cycle or an
  // earlier process -- the sequence persists) supersedes the
  // entry, and a current bulletin whose content differs from
  // the queued one proves the assertion stale. A queued cleared
  // assertion is held while the current state is unknown (fetch
  // failed / order unproven / no bulletin in feed / baseline),
  // and a legacy cleared entry is held until the staleness
  // bound unless a re-issuance is proven.
  // B2 slice 8b extends the tsunami verdict with split delivery:
  // retry-issued-part sends only the issued / continuing areas
  // while the current state is unknown (fetch failed / no
  // bulletin / baseline / stale or expired bulletin / order
  // unproven); retry-remainder sends the downgrade remainder
  // once the same fresh bulletin is proven still in force and
  // the issued part already reached this sink. A newer
  // generation or a different fresh bulletin drops the whole
  // entry (remainder included). Without both valid parts the
  // historical whole-entry hold / retry is unchanged, except
  // that a delivered flag with no remainder delivers the whole
  // event once on a same-bulletin proof.
  type PendingVerdict = {
    action: "retry" | "retry-issued-part" | "retry-remainder" | "drop" | "hold";
    reason?: string;
  };
  const pendingTsunamiVerdict = (
    entry: PendingNotification,
  ): PendingVerdict => {
    const transition =
      entry.transition?.source === "tsunami" ? entry.transition : undefined;
    const titleCleared = tsunamiClearTitle(entry.event);
    const splitValid = isValidPendingSplit(entry);
    const issuedDelivered = entry.issuedPartDelivered === true;
    const issuedAttemptsExhausted =
      (entry.issuedPartAttempts ?? 0) >= MAX_PENDING_ATTEMPTS;
    const unknownVerdict = (reason: string): PendingVerdict =>
      splitValid && !issuedDelivered && !issuedAttemptsExhausted
        ? { action: "retry-issued-part", reason: reason + "; issued part only" }
        : { action: "hold", reason };
    // Retain old correction snapshots for ordering, not for delivery.
    // Drop an exactly matched queued correction even on unknown; holding
    // would lose its identity if a newer snapshot replaced the old one.
    const previousTsunami = options.prev?.tsunami;
    if (previousTsunami?.infoType === "訂正" &&
        entry.event.key === "tsunami|" + previousTsunami.key &&
        (transition === undefined || transition.snapshotKey === previousTsunami.key)) {
      return { action: "drop", reason: "legacy tsunami correction is not operational" };
    }
    if (titleCleared === null && transition === undefined) {
      return { action: "hold", reason: "legacy tsunami title and places disagree" };
    }
    // A mixed transition (some areas downgraded / partially
    // cleared, others issued or still active) asserts a partial
    // all-clear inside an "issued" event; its whole wording is
    // held like a cleared entry while the current state is
    // unknown, so a stale partial clear is never re-sent after a
    // possible re-issuance. Entries queued before the flag
    // existed are recognised by their downgrade wording. With
    // both split parts valid, only the issued part (no downgrade
    // wording, no headline) is retried in that situation.
    const cleared =
      transition?.direction === "cleared" ||
      transition?.containsDowngrade === true ||
      titleCleared === true ||
      tsunamiBodyHasDowngrade(entry.event.body);
    if (tsunamiHold !== undefined && !tsunamiAfterHold &&
        (cleared || entry.event.body.split("\n").some((line) => line.startsWith("見出し: ")))) {
      // Even an old positive notice can embed a free-text clearance;
      // the issued part carries no headline, so it may still go.
      return unknownVerdict("tsunami clearance or headline order is unverified");
    }
    // Legacy issued entries keep the historical retry
    // unconditionally, mirroring warnings.
    if (!cleared && transition === undefined) {
      return { action: "retry" };
    }
    if (
      transition !== undefined &&
      transition.generation < tsunamiTransitionSeq
    ) {
      return {
        action: "drop",
        reason: "superseded by a newer tsunami transition",
      };
    }
    if (
      tsunamiRes.ok &&
      !tsunamiBaseline &&
      tsunamiRes.data.state !== "no-bulletin-in-feed"
    ) {
      if (cleared && (tsunamiRes.data.stale || tsunamiRes.data.expired)) {
        return unknownVerdict("current tsunami bulletin is stale or expired");
      }
      if (transition !== undefined) {
        if (entry.event.key !==
            `tsunami|${tsunamiSnapshotKey(tsunamiRes.data)}`) {
          return {
            action: "drop",
            reason: "superseded: a newer tsunami bulletin is in force",
          };
        }
        // Same fresh bulletin proven in force: the remainder if
        // the issued part already arrived, otherwise the whole
        // event once (including a delivered flag whose remainder
        // was dropped as invalid).
        return splitValid && issuedDelivered
          ? { action: "retry-remainder" }
          : { action: "retry" };
      }
      // Legacy cleared: only a proven re-issuance drops it; a
      // current all-clear cannot prove this entry is the latest
      // clear, so it stays held.
      if (tsunamiRes.data.state === "active") {
        return {
          action: "drop",
          reason: "superseded: the tsunami warning is active again",
        };
      }
      return {
        action: "hold",
        reason:
          "legacy entry without transition generation; " +
          "its place in the transition order is unproven",
      };
    }
    return cleared
      ? unknownVerdict("current tsunami state unknown")
      : { action: "retry" };
  };

  // B2 slice 7 verdict for one carried pending typhoon entry,
  // same contract as the tsunami verdict above, keyed per
  // cyclone: a newer transition for the same cyclone observed
  // this cycle supersedes the entry, and a current fresh
  // bulletin for that cyclone proves the queued assertion stale
  // (ended but active again; new/escalated but ended; escalated
  // but back below the queued intensity class). A queued 消滅等
  // assertion is held while the current state is unknown (fetch
  // failed or throttled, cyclone absent from the feed -- absence
  // proves neither direction -- or only a stale bulletin), and a
  // legacy 消滅等 entry is held until the staleness bound unless
  // a re-activation is proven. Legacy issued entries keep the
  // historical retry.
  const pendingTyphoonVerdict = (
    entry: PendingNotification,
  ): { action: "retry" | "drop" | "hold"; reason?: string } => {
    const transition =
      entry.transition?.source === "typhoon" ? entry.transition : undefined;
    // Legacy entries are judged from the event key / title the
    // diff produced: key is "<typhoonKey>|<change>|<serial>".
    const keyParts = entry.event.key.split("|");
    const legacyChange =
      keyParts.length >= 3 &&
      (keyParts[keyParts.length - 2] === "new" ||
        keyParts[keyParts.length - 2] === "escalated" ||
        keyParts[keyParts.length - 2] === "ended")
        ? keyParts[keyParts.length - 2]
        : undefined;
    const cycloneKey =
      transition?.key ??
      (legacyChange !== undefined
        ? keyParts.slice(0, -2).join("|")
        : undefined);
    const cleared =
      transition?.direction === "cleared" ||
      legacyChange === "ended" ||
      (legacyChange === undefined &&
        entry.event.title.includes("台風情報: ") &&
        entry.event.title.endsWith("は消滅等"));
    const queuedAt = typhoonPublishedAt(entry.event.occurredAt);
    const keyedExclusion = cycloneKey === undefined ? undefined : typhoonExclusions[cycloneKey];
    const keyedAt = typhoonPublishedAt(keyedExclusion?.reportDateTime);
    if (!cleared && keyedAt !== undefined && (queuedAt === undefined || queuedAt <= keyedAt)) {
      return { action: "hold", reason: "queued typhoon assertion withdrawn or conflicted" };
    }
    if (!cleared && transition === undefined) {
      return { action: "retry" };
    }
    if (queuedAt !== undefined && cycloneKey !== undefined &&
        orderedTyphoons?.feedCoverage.uncheckedSlots.length === 0) {
      for (const [event, newer] of eventTransitions) {
        if (
          newer.source === "typhoon" &&
          newer.key === cycloneKey &&
          (typhoonPublishedAt(event.occurredAt) ?? -Infinity) > queuedAt &&
          (transition === undefined ||
            newer.generation > transition.generation)
        ) {
          return {
            action: "drop",
            reason: "superseded by a newer typhoon transition",
          };
        }
      }
    }
    const current = queuedAt !== undefined && cycloneKey !== undefined &&
        orderedTyphoons?.feedCoverage.uncheckedSlots.length === 0
      ? orderedTyphoons.typhoons.find((b) =>
          typhoonKey(b) === cycloneKey &&
          (typhoonPublishedAt(b.reportDateTime) ?? -Infinity) >= queuedAt)
      : undefined;
    if (current !== undefined) {
      const sameTime = typhoonPublishedAt(current.reportDateTime) === queuedAt;
      if (cleared) {
        if (!current.ended && !sameTime) {
          return {
            action: "drop",
            reason: "superseded: the cyclone is active again",
          };
        }
        return current.ended && sameTime &&
            transition?.bulletinProof === typhoonBulletinProof(current)
          ? { action: "retry" }
          : { action: "hold", reason: "same typhoon bulletin unproven" };
      }
      if (current.ended && !sameTime) {
        return {
          action: "drop",
          reason: "superseded: the cyclone has since ended",
        };
      }
      if (
        !sameTime &&
        transition?.change === "escalated" &&
        typhoonIntensityRank(current.analysis?.intensityClass) > 0 &&
        typhoonIntensityRank(current.analysis?.intensityClass) <
          typhoonIntensityRank(transition.intensityClass)
      ) {
        return {
          action: "drop",
          reason:
            "superseded: the cyclone is back below the queued " +
            "intensity class",
        };
      }
      return { action: "retry" };
    }
    return cleared
      ? { action: "hold", reason: "current typhoon state unknown" }
      : { action: "retry" };
  };

  const pendingTransitionVerdict = (
    entry: PendingNotification,
  ): PendingVerdict => {
    if (entry.event.kind === "tsunami") {
      return pendingTsunamiVerdict(entry);
    }
    if (entry.event.kind === "typhoon") {
      return pendingTyphoonVerdict(entry);
    }
    if (
      entry.event.kind !== "warning-new" &&
      entry.event.kind !== "warning-cleared"
    ) {
      return { action: "retry" };
    }
    const cleared = entry.event.kind === "warning-cleared";
    const transition = entry.transition;
    if (cleared && warningHold !== undefined && !(warningsUsable && warningAfterHold)) {
      return { action: "hold", reason: "warning clearance order is unverified" };
    }
    // Legacy issued entries keep the historical retry
    // unconditionally (slice-1 compatibility): only the
    // all-clear direction is held/expired on unproven generation.
    if (!cleared && transition === undefined) {
      return { action: "retry" };
    }
    for (const newer of eventTransitions.values()) {
      if (
        newer.source === "warnings" &&
        newer.key === entry.event.key &&
        (transition === undefined ||
          newer.generation > transition.generation)
      ) {
        return {
          action: "drop",
          reason: "superseded by a newer warning transition",
        };
      }
    }
    if (warningsUsable) {
      const identity = transition?.source === "warnings" ? transition : null;
      const matchesIdentity = (w: {
        kindName: string;
        kindCode?: string;
        areaName: string;
        areaCode?: string;
        granularity?: WarningGranularity;
      }): boolean => {
        if (identity === null) return warningKey(w) === entry.event.key;
        const same = (
          aCode: string | undefined,
          bCode: string | undefined,
          a: string,
          b: string,
        ) =>
          aCode !== undefined && bCode !== undefined
            ? aCode === bCode
            : a === b;
        return (
          (identity.granularity ?? "forecast-area") ===
            (w.granularity ?? "forecast-area") &&
          same(identity.areaCode, w.areaCode, identity.areaName, w.areaName) &&
          same(identity.kindCode, w.kindCode, identity.kindName, w.kindName)
        );
      };
      const matches = warnings.filter(matchesIdentity);
      const active =
        matches.length === 1 ||
        matches.some((w) => warningKey(w) === entry.event.key);
      if (active) {
        return cleared
          ? {
              action: "drop",
              reason: "superseded: the warning is active again",
            }
          : { action: "retry" };
      }
      const retainedMatch = Object.values(warningsRetained).some(
        matchesIdentity,
      );
      // Absence is proof only when this cycle's bulletin is known
      // to cover the warning's area at its granularity: the B1
      // coverage proof / cleared-key set for identified bulletins,
      // or the historical complete-list diff when neither side
      // carries bulletin identity. A baseline (configuration
      // change) or a suppressed cleared side proves nothing about
      // the scope the entry was queued under.
      const provenAbsent =
        matches.length === 0 &&
        !retainedMatch &&
        !warningsBaseline &&
        ((!warningsSuppressCleared &&
          (warningsClearedKeys === undefined ||
            warningsClearedKeys.has(entry.event.key) ||
            (identity !== null &&
              warningsCoverageProof?.(identity) === true))) ||
          // An unchanged covering bulletin can prove the queued
          // clearance; it cannot create a new clearance event.
          (cleared && warningsSameBulletinForRetry && identity !== null &&
            warningsCoverageProof?.(identity) === true));
      if (provenAbsent) {
        if (!cleared) {
          return {
            action: "drop",
            reason: "superseded: the warning has since cleared",
          };
        }
        return transition?.source === "warnings"
          ? { action: "retry" }
          : {
              action: "hold",
              reason:
                "legacy entry without transition generation; " +
                "its place in the transition order is unproven",
            };
      }
    }
    return cleared
      ? {
          action: "hold",
          reason: "current warning state unknown",
        }
      : { action: "retry" };
  };

  const sinkFailures: SinkFailure[] = [];
  const skippedNotifications: SkippedNotification[] = [];
  const recordSkipped = (sinkName: string, event: WatchEvent) => {
    skippedNotifications.push({
      sink: sinkName,
      eventTitle: event.title,
      ...(event.urgency !== undefined ? { urgency: event.urgency } : {}),
    });
  };
  // Dry-run judgement without sending: a sink's declared minUrgency
  // (withMinUrgency) decides would-skip vs would-notify, mirroring
  // the wrapper's own rule (legacy no-urgency events always pass).
  const wouldSkip = (sink: NotificationSink, event: WatchEvent): boolean =>
    sink.minUrgency !== undefined &&
    event.urgency !== undefined &&
    URGENCY_RANK[event.urgency] < URGENCY_RANK[sink.minUrgency];
  let droppedNotifications = 0;
  const droppedNotificationsByReason = noDroppedNotifications();
  const recordDrop = (reason: DroppedNotificationReason) => {
    droppedNotifications++;
    droppedNotificationsByReason[reason]++;
  };
  const pending: PendingNotification[] = [];

  // A sink must return failures as values, but a buggy/custom sink may
  // throw or return nothing; neither may crash the loop or block the
  // other sinks, so normalize everything to an error string, "skipped"
  // (the sink's minUrgency filter declined it — the operator's choice,
  // so no retry queue, but also never logged as delivered), a deferred
  // marker (no send was attempted), or null.
  const deferred = Symbol("delivery deferred");
  const trySend = async (
    sink: NotificationSink,
    event: WatchEvent,
  ): Promise<string | typeof deferred | null> => {
    try {
      const result = (await sink.send(event)) as
        | { ok?: unknown; error?: unknown; skipped?: unknown; deferred?: unknown }
        | undefined;
      if (result?.ok === true) {
        return result.skipped === "below-min-urgency" ? "skipped" : null;
      }
      if (result?.ok === false && result.deferred === true) return deferred;
      return typeof result?.error === "string"
        ? result.error
        : "sink returned no result";
    } catch (e) {
      return `sink threw: ${(e as Error)?.message ?? String(e)}`;
    }
  };

  // Retry the outbox first (oldest first) so a recovered sink receives
  // events in the order they happened, before this cycle's new events.
  // Preview/diff consumers can leave outbox entries even for sources
  // with delivery disabled. Filter before dry-run and before any send.
  const carriedCandidates = (observedPending ?? []).filter((entry) => {
    if (entry.event.kind !== "tornado" &&
        entry.event.kind !== "short-heavy-rain" &&
        entry.event.kind !== "volcano") {
      return true;
    }
    if (!options.dryRun) recordDrop("disabled-source");
    log(`[watch] ${options.dryRun ? "(dry-run) would discard" : "discarding"} pending notification for disabled source: ${entry.event.kind}`);
    return false;
  }).map((entry) => {
    // Fail-soft split parts on a copy: an invalid part is dropped
    // and the whole entry kept held; prev is never mutated.
    let carried = entry;
    if (
      entry.issuedPartEvent !== undefined ||
      entry.downgradeRemainderEvent !== undefined ||
      entry.issuedPartDelivered !== undefined ||
      entry.issuedPartAttempts !== undefined
    ) {
      carried = { ...entry };
      sanitizePendingSplit(carried);
    }
    if (!warningsBaseline || carried.event.kind !== "warning-cleared" ||
        carried.transition === undefined) return carried;
    // A new baseline breaks the chain of observations for earlier
    // clearances. Keep age and attempts but no longer trust their
    // generation, even if the old scope is restored.
    const { transition: _unproven, ...held } = carried;
    return held;
  });
  // Older queues can contain duplicates, and losing a transition
  // generation on re-baselining can make two entries equivalent.
  // Coalesce just the retry view, not the entire saved watcher state.
  // Keep queue order and the strictest age and attempt bounds.
  // Split state merges conservatively: delivered is OR (the part
  // reached this same sink/destination), issued attempts are max,
  // and a valid pair of parts wins over a lone or missing pair.
  const uniqueCarried = new Map<string, PendingNotification>();
  for (const entry of carriedCandidates) {
    const identity = pendingIdentity(entry);
    const earlier = uniqueCarried.get(identity);
    if (!earlier) {
      uniqueCarried.set(identity, entry);
      continue;
    }
    const merged: PendingNotification = {
      ...earlier,
      firstFailedAt: Date.parse(entry.firstFailedAt) < Date.parse(earlier.firstFailedAt)
        ? entry.firstFailedAt
        : earlier.firstFailedAt,
      attempts: Math.max(earlier.attempts, entry.attempts),
    };
    const splitSource = isValidPendingSplit(earlier)
      ? earlier
      : isValidPendingSplit(entry)
        ? entry
        : earlier.issuedPartEvent !== undefined ||
            earlier.downgradeRemainderEvent !== undefined
          ? earlier
          : entry;
    if (splitSource.issuedPartEvent !== undefined) {
      merged.issuedPartEvent = splitSource.issuedPartEvent;
    } else {
      delete merged.issuedPartEvent;
    }
    if (splitSource.downgradeRemainderEvent !== undefined) {
      merged.downgradeRemainderEvent = splitSource.downgradeRemainderEvent;
    } else {
      delete merged.downgradeRemainderEvent;
    }
    if (earlier.issuedPartDelivered === true ||
        entry.issuedPartDelivered === true) {
      merged.issuedPartDelivered = true;
    } else {
      delete merged.issuedPartDelivered;
    }
    const issuedAttempts = Math.max(
      earlier.issuedPartAttempts ?? 0,
      entry.issuedPartAttempts ?? 0,
    );
    if (issuedAttempts > 0 ||
        earlier.issuedPartAttempts !== undefined ||
        entry.issuedPartAttempts !== undefined) {
      merged.issuedPartAttempts = issuedAttempts;
    } else {
      delete merged.issuedPartAttempts;
    }
    uniqueCarried.set(identity, merged);
  }
  const carried = [...uniqueCarried.values()];
  if (carried.length !== carriedCandidates.length) {
    log(`[watch] ${options.dryRun ? "(dry-run) would coalesce" : "coalesced"} duplicate pending records: ${carriedCandidates.length - carried.length}`);
  }
  // Which event a retry verdict actually sends, and how logs name
  // it. Min-urgency (wouldSkip / skipped) is judged on sendEvent;
  // its urgency equals the whole event's by split validation.
  const sendEventFor = (
    entry: PendingNotification,
    verdict: PendingVerdict,
  ): WatchEvent =>
    verdict.action === "retry-issued-part"
      ? entry.issuedPartEvent as WatchEvent
      : verdict.action === "retry-remainder"
        ? entry.downgradeRemainderEvent as WatchEvent
        : entry.event;
  const partLabel = (verdict: PendingVerdict): string =>
    verdict.action === "retry-issued-part"
      ? "issued part of pending notification"
      : verdict.action === "retry-remainder"
        ? "downgrade remainder of pending notification"
        : "pending notification";
  if (options.dryRun) {
    for (const entry of carried) {
      const verdict = pendingTransitionVerdict(entry);
      if (entry.attempts >= MAX_PENDING_ATTEMPTS &&
          verdict.action !== "retry-issued-part") {
        log("[watch] (dry-run) would drop pending notification at attempt cap");
        continue;
      }
      if (verdict.action === "drop") {
        log(
          `[watch] (dry-run) would drop superseded pending notification ` +
            `for sink ${entry.sink} (${verdict.reason}): ` +
            `"${entry.event.title}"`,
        );
        continue;
      }
      if (verdict.action === "hold") {
        log(
          `[watch] (dry-run) would hold pending notification for sink ` +
            `${entry.sink} (${verdict.reason}; not delivered): ` +
            `"${entry.event.title}"`,
        );
        continue;
      }
      const sendEvent = sendEventFor(entry, verdict);
      const resolution = resolvePendingSink(entry, options.sinks);
      if (resolution.kind === "held") {
        log(
          `[watch] (dry-run) would hold ${partLabel(verdict)} for sink ` +
            `${entry.sink} (${resolution.reason === "legacy-unproven"
              ? "legacy entry without destination identity; " +
                "original destination unproven"
              : "sink destination changed or unproven"}; ` +
            `not delivered to a different destination): ` +
            `"${sendEvent.title}"`,
        );
      } else if (resolution.kind === "unconfigured") {
        log(
          `[watch] (dry-run) would keep ${partLabel(verdict)} for sink ` +
            `${entry.sink} (sink not configured this run): ` +
            `"${sendEvent.title}"`,
        );
      } else if (wouldSkip(resolution.sink, sendEvent)) {
        recordSkipped(entry.sink, sendEvent);
        log(
          `[watch] (dry-run) would skip ${partLabel(verdict)} for sink ` +
            `${entry.sink} (below its min-urgency filter): ` +
            `"${sendEvent.title}"`,
        );
      } else {
        log(
          `[watch] (dry-run) would retry ${partLabel(verdict)} for sink ` +
            `${entry.sink}: "${sendEvent.title}"`,
        );
      }
    }
    pending.push(...carried);
  } else {
    let unconfigured = 0;
    let held = 0;
    const heldSinks = new Set<string>();
    let heldUnknown = 0;
    const heldUnknownSinks = new Set<string>();
    for (const entry of carried) {
      const ageMs = now.getTime() - Date.parse(entry.firstFailedAt);
      if (!Number.isFinite(ageMs) || ageMs > MAX_PENDING_AGE_MS) {
        recordDrop("stale");
        log(
          `[watch] dropping stale pending notification for sink ${entry.sink} ` +
          `"${entry.event.title}" (first failed ${entry.firstFailedAt})`,
        );
        continue;
      }
      const verdict = pendingTransitionVerdict(entry);
      // The whole/remainder attempt cap drops the entry, but it
      // must not block a still-undelivered issued part, whose
      // failures are counted separately.
      if (entry.attempts >= MAX_PENDING_ATTEMPTS &&
          verdict.action !== "retry-issued-part") {
        recordDrop("attempts-exhausted");
        log("[watch] dropping pending notification at attempt cap");
        continue;
      }
      if (verdict.action === "drop") {
        // Superseded by a newer transition / proven stale against
        // the current bulletin: expire it without a delivery
        // attempt, whatever the sink configuration is now. A
        // delivered issued part does not save the remainder.
        recordDrop("superseded");
        log(
          `[watch] dropping superseded pending notification for sink ` +
            `${entry.sink} (${verdict.reason}): "${entry.event.title}"`,
        );
        continue;
      }
      if (verdict.action === "hold") {
        // A queued 解除 (or downgrade remainder) is never sent
        // while the current state is unknown (or its generation
        // is unproven): keep it without charging an attempt until
        // the state is known or the staleness bound drops it.
        heldUnknown++;
        heldUnknownSinks.add(entry.sink);
        pending.push(entry);
        continue;
      }
      const sendEvent = sendEventFor(entry, verdict);
      const resolution = resolvePendingSink(entry, options.sinks);
      if (resolution.kind === "unconfigured") {
        // Sink removed from the configuration: keep the entry (it may
        // come back) until the staleness bound drops it.
        unconfigured++;
        pending.push(entry);
        continue;
      }
      if (resolution.kind === "held") {
        // Same sink name, but the destination changed or the entry's
        // original destination is unproven (legacy queue): never
        // deliver to a different destination, issued part included.
        // Keep the entry without charging an attempt until the
        // staleness bound drops it (or the original destination is
        // configured again).
        held++;
        heldSinks.add(entry.sink);
        pending.push(entry);
        continue;
      }
      const sink = resolution.sink;
      const error = await trySend(sink, sendEvent);
      if (error === "skipped") recordSkipped(entry.sink, sendEvent);
      if (error === "skipped") {
        // The operator raised this sink's minUrgency after the
        // event was queued; skip discards the whole entry, split
        // parts included, but say so instead of claiming delivery.
        log(
          `[watch] ${partLabel(verdict)} skipped for sink ${entry.sink} ` +
            `(below its min-urgency filter): "${sendEvent.title}"`,
        );
        continue;
      }
      if (error === null) {
        if (verdict.action === "retry-issued-part") {
          // Issued part arrived; the remainder is still owed and
          // stays queued (not a drop) until the same bulletin is
          // proven in force or the entry expires.
          pending.push({ ...entry, issuedPartDelivered: true as const });
          log(
            `[watch] issued part of pending notification delivered to sink ` +
              `${entry.sink}; downgrade remainder held until the same ` +
              `tsunami bulletin is confirmed: "${sendEvent.title}"`,
          );
        } else {
          log(
            `[watch] ${partLabel(verdict)} delivered to sink ${entry.sink} ` +
              `on attempt ${entry.attempts + 1}: "${sendEvent.title}"`,
          );
        }
        continue;
      }
      if (error === deferred) {
        pending.push(entry);
        log(
          `[watch] delivery still deferred for sink ${entry.sink}: "${sendEvent.title}"`,
        );
        continue;
      }
      sinkFailures.push({ sink: entry.sink, eventTitle: sendEvent.title, error });
      if (verdict.action === "retry-issued-part") {
        // Issued-part failures count separately; reaching their
        // cap keeps the entry (no drop) so a later same-bulletin
        // proof can still deliver the whole event.
        const issuedAttempts = (entry.issuedPartAttempts ?? 0) + 1;
        pending.push({
          ...entry,
          issuedPartAttempts: issuedAttempts,
          lastError: error,
        });
        log(
          issuedAttempts >= MAX_PENDING_ATTEMPTS
            ? `[watch] giving up on issued part to sink ${entry.sink} ` +
              `"${sendEvent.title}" after ${issuedAttempts} attempts: ${error}; ` +
              `whole notification kept until the same tsunami bulletin ` +
              `is confirmed`
            : `[watch] sink ${entry.sink} issued-part retry ` +
              `${issuedAttempts}/${MAX_PENDING_ATTEMPTS} failed for ` +
              `"${sendEvent.title}": ${error}; will retry next cycle`,
        );
        continue;
      }
      const attempts = entry.attempts + 1;
      if (attempts >= MAX_PENDING_ATTEMPTS) {
        recordDrop("attempts-exhausted");
        log(
          `[watch] giving up on notification to sink ${entry.sink} ` +
          `"${sendEvent.title}" after ${attempts} attempts: ${error}`,
        );
      } else {
        pending.push({ ...entry, attempts, lastError: error });
        log(
          `[watch] sink ${entry.sink} retry ${attempts}/${MAX_PENDING_ATTEMPTS} ` +
          `failed for "${sendEvent.title}": ${error}; will retry next cycle`,
        );
      }
    }
    if (unconfigured > 0) {
      log(
        `[watch] ${unconfigured} pending notification(s) kept: ` +
        `their sink is not configured this run`,
      );
    }
    if (held > 0) {
      log(
        `[watch] ${held} pending notification(s) held for sink(s) ` +
        `${[...heldSinks].join(", ")}: destination changed or ` +
        `identity unproven; not delivered to a different destination ` +
        `(kept until the staleness bound drops them)`,
      );
    }
    if (heldUnknown > 0) {
      log(
        `[watch] ${heldUnknown} pending notification(s) held for sink(s) ` +
        `${[...heldUnknownSinks].join(", ")}: current warning/tsunami/` +
        `typhoon state unknown or transition generation unproven; ` +
        `a queued ` +
        `解除 is not delivered on unproven state ` +
        `(kept until the state is known or the staleness bound drops them)`,
      );
    }
  }

  // Split parts are generated once per mixed tsunami event and
  // shared by every sink entry queued for it.
  const eventSplitParts = new Map<
    WatchEvent,
    ReturnType<typeof tsunamiSplitEvents>
  >();
  for (const event of events) {
    if (options.dryRun) {
      // Reflect the min-urgency filter instead of claiming every
      // sink would be notified: list would-notify vs would-skip.
      const notifySinks: string[] = [];
      for (const sink of options.sinks) {
        if (wouldSkip(sink, event)) {
          recordSkipped(sink.name, event);
          log(
            `[watch] (dry-run) would skip notification for sink ` +
              `${sink.name} (below its min-urgency filter): ` +
              `"${event.title}"`,
          );
        } else {
          notifySinks.push(sink.name);
        }
      }
      if (notifySinks.length > 0) {
        log(
          `[watch] (dry-run) would notify: sink(s) ${notifySinks.join(", ")}\n` +
            formatEventMessage(event),
        );
      } else {
        log(
          `[watch] (dry-run) would notify no sink (all filtered out): ` +
            `"${event.title}"`,
        );
      }
      continue;
    }
    for (const sink of options.sinks) {
      const error = await trySend(sink, event);
      if (error === null) continue;
      if (error === "skipped") {
        recordSkipped(sink.name, event);
        log(
          `[watch] notification skipped for sink ${sink.name} ` +
          `(below its min-urgency filter): "${event.title}"`,
        );
        continue;
      }
      const reason = error === deferred ? "delivery deferred" : error;
      if (error !== deferred) {
        sinkFailures.push({ sink: sink.name, eventTitle: event.title, error });
      }
      // The same notification may already be queued (e.g. a warning
      // cleared and re-issued); do not queue a second copy. The
      // destination identity is part of the match: an entry queued
      // for destination A must not suppress queueing for destination
      // B under the same sink name.
      const transition = eventTransitions.get(event);
      // B2 slice 8b: a mixed tsunami transition queues its two
      // structurally generated parts alongside the whole event.
      // Generation is fail-soft: no valid pair, no split fields,
      // and the whole entry keeps the historical hold.
      let splitParts: ReturnType<typeof tsunamiSplitEvents>;
      if (
        transition?.source === "tsunami" &&
        transition.direction === "issued" &&
        transition.containsDowngrade === true &&
        tsunamiRes.ok
      ) {
        if (!eventSplitParts.has(event)) {
          eventSplitParts.set(event, tsunamiSplitEvents(
            tsunamiRes.data,
            event.source,
            places,
            // An untimed previous bulletin proves no transition
            // order: omit downgrade / shrink lines from the
            // remainder (its rows and headline are the current
            // bulletin's own content, sent only on same-bulletin
            // proof), mirroring the whole event's filtering.
            tsunamiBaseline ||
            (options.prev?.tsunami !== undefined &&
              options.prev.tsunami.state !== "no-bulletin-in-feed" &&
              !Number.isFinite(
                Date.parse(options.prev.tsunami.reportDateTime ?? ""),
              ))
              ? undefined
              : options.prev?.tsunami?.areas,
            event,
          ));
        }
        splitParts = eventSplitParts.get(event);
      }
      const newEntry: PendingNotification = {
        sink: sink.name,
        ...(sink.destinationId !== undefined
          ? { sinkDestinationId: sink.destinationId }
          : {}),
        ...(transition !== undefined ? { transition } : {}),
        event,
        ...(splitParts !== undefined ? splitParts : {}),
        attempts: error === deferred ? 0 : 1,
        firstFailedAt: now.toISOString(),
        lastError: reason,
      };
      const identity = pendingIdentity(newEntry);
      if (!pending.some((entry) => pendingIdentity(entry) === identity)) {
        pending.push(newEntry);
      }
      log(
        `[watch] sink ${sink.name} ${error === deferred ? "deferred" : "failed"} ` +
        `for "${event.title}": ${reason}; ` +
        `queued for retry next cycle`,
      );
    }
  }

  if (!options.dryRun) {
    while (pending.length > MAX_PENDING_NOTIFICATIONS) {
      const dropped = pending.shift() as PendingNotification;
      recordDrop("queue-full");
      log(
        `[watch] pending queue full (${MAX_PENDING_NOTIFICATIONS}); dropping ` +
        `oldest notification for sink ${dropped.sink} "${dropped.event.title}"`,
      );
    }
    if (pending.length > 0) fresh.pending = pending;
  }

  return {
    status: failedSources.length > 0 ? "partial" : "ok",
    failedSources,
    baseline: options.prev === null,
    events,
    sinkFailures,
    skippedNotifications,
    skippedCount: skippedNotifications.length,
    pendingNotifications: options.dryRun ? carried.length : pending.length,
    droppedNotifications,
    droppedNotificationsByReason,
    configChanged,
    quakeWindowGap,
    errors,
    nextState: options.dryRun ? options.prev : fresh,
    sources: {
      ...(warningsUsable && warningAttribution ? { warnings: warningAttribution } : {}),
      ...(quakesUsable ? { quakes: quakesRes.source } : {}),
      ...(tsunamiRes.ok ? { tsunami: tsunamiRes.source } : {}),
      ...(typhoonsRes?.ok ? { typhoons: typhoonsRes.source } : {}),
      ...(shortHeavyRainRes?.ok
        ? { shortHeavyRain: shortHeavyRainRes.source }
        : {}),
      ...(volcanoRes?.ok ? { volcano: volcanoRes.source } : {}),
    },
    ...(tsunamiRes.ok ? { tsunamiState: tsunamiRes.data.state } : {}),
    typhoonCheck,
    ...(typhoonsRes?.ok
      ? {
          typhoonsState: unresolvedPeerAt !== undefined ? "unverified" as const : typhoonsRes.data.state,
          typhoonsActiveCount: unresolvedPeerAt !== undefined
            ? orderedTyphoons?.typhoons.filter((item) => !item.ended && !item.stale).length ?? 0
            : typhoonsRes.data.activeCount,
          ...(unresolvedPeerAt !== undefined ? { typhoonsEndOrderUnconfirmed: true as const } : {}),
          typhoonsStaleOnly:
            typhoonsRes.data.typhoons.length === 0 &&
            typhoonsRes.data.staleBulletins.length > 0,
          typhoonsUncheckedSlots: typhoonsRes.data.feedCoverage.uncheckedSlots,
        }
      : {}),
    shortHeavyRainCheck,
    ...(shortHeavyRainRes?.ok
      ? {
          shortHeavyRainState: shortHeavyRainRes.data.state,
          shortHeavyRainUnchecked: shortHeavyRainRes.data.uncheckedEntries +
            shortHeavyRainRes.data.uncheckedLegacyEntries,
          shortHeavyRainCount:
            shortHeavyRainRes.data.bulletins.length +
            shortHeavyRainRes.data.legacyBulletins.length,
        }
      : {}),
    volcanoCheck,
    ...(volcanoRes?.ok
      ? {
          volcanoState: volcanoRes.data.state,
          volcanoUnchecked: volcanoRes.data.matchingDocuments -
            volcanoRes.data.documentsFetched,
          volcanoCount: volcanoRes.data.bulletins.length,
        }
      : {}),
    warningsCount: warningsUsable ? warnings.length : 0,
    ...(warningHold !== undefined && !(warningsUsable && warningAfterHold)
      ? { warningsClearanceUnconfirmed: true as const } : {}),
    ...(outcomeWarningsBulletin
      ? { warningsBulletin: outcomeWarningsBulletin }
      : {}),
    ...(Object.keys(warningsRetained).length > 0
      ? { warningsUnconfirmedCount: Object.keys(warningsRetained).length }
      : {}),
    quakesCount: quakesUsable ? quakes.length : 0,
  };
}

/**
 * One-line-safe source name for the cycle summary: an injected
 * fetcher's attribution must not forge extra log lines.
 */
function logSafeSourceName(name: string | undefined): string {
  const collapsed = (name ?? "")
    .replace(/[\u0000-\u001f\u007f"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return collapsed
    ? `"${[...collapsed].slice(0, 80).join("")}"`
    : "unknown";
}

/** Source URL for the cycle summary; anything else is unknown. */
function logSafeSourceUrl(url: string | undefined): string {
  if (url === undefined || /[\s\u0000-\u001f\u007f]/.test(url)) {
    return "unknown(invalid source url)";
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? url
      : "unknown(invalid source url)";
  } catch {
    return "unknown(invalid source url)";
  }
}

/** Timestamp for the cycle summary; unparseable is unknown. */
function logSafeTimestamp(value: string | undefined): string {
  return value !== undefined &&
    Number.isFinite(Date.parse(value)) &&
    !/[\s\u0000-\u001f\u007f]/.test(value)
    ? value
    : "unknown";
}

/**
 * Cycle-summary fragment naming the warnings bulletin's age,
 * source, report/retrieval times, and municipality-level
 * partiality, so a resident watch log line with warnings=0 and
 * no notifications still shows which bulletin that zero came
 * from and never reads as a current all-clear. Age is report
 * time -> retrieval time (individual warning expiry is not
 * determined, and the line says so); a future or missing report
 * time is freshness unknown, never a negative or zero age.
 * Empty when no bulletin was fetched (the summary already shows
 * warnings=unknown then).
 */
function warningsBulletinSummary(outcome: PollOutcome): string {
  const bulletin = outcome.warningsBulletin;
  if (!bulletin) return "";
  const reported = logSafeTimestamp(bulletin.reportDateTime);
  const retrieved = logSafeTimestamp(bulletin.retrievedAt);
  const reportMs = Date.parse(reported);
  const retrievedMs = Date.parse(retrieved);
  let age: string;
  if (!Number.isFinite(reportMs) || !Number.isFinite(retrievedMs)) {
    age = "unknown(no report time)";
  } else if (retrievedMs < reportMs) {
    age = "unknown(future report time)";
  } else {
    const totalMinutes = Math.floor((retrievedMs - reportMs) / 60000);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    age =
      days > 0
        ? `~${days}d${hours ? `${hours}h` : ""}`
        : hours > 0
          ? `~${hours}h${minutes ? `${minutes}m` : ""}`
          : totalMinutes > 0
            ? `~${minutes}m`
            : "<1m";
  }
  return (
    ` warnings-bulletin-age=${age}` +
    ` warnings-source=${logSafeSourceName(bulletin.sourceName)}` +
    ` ${logSafeSourceUrl(bulletin.sourceUrl)}` +
    ` warnings-reported=${reported}` +
    ` warnings-retrieved=${retrieved}` +
    " (individual warning expiry not determined)" +
    (bulletin.scopeUnconfirmed
      ? " (warning area scope unconfirmed: missing geographic code; not an all-clear)"
      : "") +
    (bulletin.municipalityUnknown !== undefined
      ? " (municipality-level unknown; not an all-clear)"
      : "")
  );
}

export interface WatchLoopOptions extends Omit<PollOptions, "prev"> {
  /** State file path; loaded once at start, saved after each good cycle. */
  statePath?: string;
  /** Polling interval in seconds (default 300, range 60-86400). */
  intervalSec?: number;
  /** Stop after this many cycles (mainly for tests). */
  maxCycles?: number;
  /** Abort signal to stop the loop (CLI wires SIGINT/SIGTERM). */
  signal?: AbortSignal;
  /** Injectable sleep for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * Polling loop. Loads state (if statePath given), then repeats
 * pollOnce + save until aborted or maxCycles reached. Fetch failures
 * skip (every attempted source) or partially advance and keep
 * going; a corrupt state file or an invalid
 * interval aborts before the first poll (fail-closed).
 */
export async function watchLoop(
  options: WatchLoopOptions,
): Promise<Result<{ cycles: number; lastOutcome?: PollOutcome ;}>> {
  const operatorLog = typeof options?.log === "function"
    ? options.log
    : (line: string) => console.log(line);
  const log = safeLog(operatorLog);
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return err("invalid-input", "options must be an object");
  }
  const interval = resolveIntervalSec(options.intervalSec);
  if (!interval.ok) return interval;
  // A NaN maxCycles would make `cycles >= maxCycles` forever false --
  // an unbounded loop; an empty statePath would silently disable
  // persistence. Reject both (and other wrong-typed options) up front
  // instead of failing every cycle forever.
  if (
    options.maxCycles !== undefined &&
    (!Number.isInteger(options.maxCycles) || options.maxCycles < 1)
  ) {
    return err(
      "invalid-input",
      `maxCycles must be a positive integer, got ${options.maxCycles}`,
    );
  }
  if (
    options.statePath !== undefined &&
    (typeof options.statePath !== "string" || options.statePath.length === 0)
  ) {
    return err("invalid-input", "statePath must be a non-empty string");
  }
  if (options.sleep !== undefined && typeof options.sleep !== "function") {
    return err("invalid-input", "sleep must be a function");
  }
  if (
    options.signal !== undefined &&
    (typeof options.signal !== "object" || options.signal === null ||
      typeof options.signal.aborted !== "boolean" ||
      typeof options.signal.addEventListener !== "function")
  ) {
    return err("invalid-input", "signal must be an AbortSignal");
  }
  const pollInvalid = validatePollOptions({ ...options, prev: null });
  if (pollInvalid) return err("invalid-input", pollInvalid);

  let state: WatchState | null = null;
  if (options.statePath) {
    const loaded = await loadStateFile(options.statePath);
    if (!loaded.ok) return loaded;
    state = loaded.data;
  }

  const sleep = options.sleep ?? defaultSleep;
  let cycles = 0;
  let lastOutcome: PollOutcome | undefined;
  while (!options.signal?.aborted) {
    if (options.maxCycles !== undefined && cycles >= options.maxCycles) break;
    const outcome = await pollOnce({ ...options, prev: state });
    lastOutcome = outcome;
    cycles++;
    if (outcome.status !== "fetch-failed") {
      log(
        `[watch] cycle ${cycles}: warnings=${outcome.failedSources.includes("warnings") ? "unknown" :
          outcome.warningsClearanceUnconfirmed ? `unknown(observations=${outcome.warningsCount})` :
          outcome.warningsCount}` +
        `${warningsBulletinSummary(outcome)} ` +
        `${outcome.warningsUnconfirmedCount ? `previous-warnings-unconfirmed=${outcome.warningsUnconfirmedCount} ` : ""}` +
        `quakes=${outcome.failedSources.includes("quakes") ? "unknown" : outcome.quakesCount} ` +
        `tsunami=${outcome.tsunamiState ?? "unknown(fetch-failed)"} ` +
        `typhoons=${outcome.typhoonCheck === "fetched" ? `${outcome.typhoonsEndOrderUnconfirmed ? `unknown(end-order-unconfirmed; observed-active=${outcome.typhoonsActiveCount})` : `${outcome.typhoonsState}(active=${outcome.typhoonsActiveCount})`}` : outcome.typhoonCheck} ` +
        `short-heavy-rain=${outcome.shortHeavyRainCheck === "fetched" ? `${outcome.shortHeavyRainState}(bulletins=${outcome.shortHeavyRainCount})` : outcome.shortHeavyRainCheck} ` +
        `volcano=${outcome.volcanoCheck === "fetched" ? `${outcome.volcanoState}(bulletins=${outcome.volcanoCount})` : outcome.volcanoCheck} ` +
        `events=${outcome.events.length}` +
        ` (short-heavy-rain/volcano: diagnostics opt-in, notifications off; unchecked=${outcome.shortHeavyRainUnchecked ?? "unknown"}/${outcome.volcanoUnchecked ?? "unknown"})` +
        `${outcome.typhoonsStaleOnly ? " (typhoons stale-only; current state unknown)" : ""}` +
        `${outcome.typhoonsUncheckedSlots?.length ? ` (typhoon coverage incomplete: ${outcome.typhoonsUncheckedSlots.join(",")})` : ""}` +
        `${outcome.pendingNotifications ? ` pending=${outcome.pendingNotifications}` : ""}` +
        `${outcome.droppedNotifications ? ` dropped=${outcome.droppedNotifications}(${Object.entries(outcome.droppedNotificationsByReason).filter(([, n]) => n > 0).map(([reason, n]) => `${reason}=${n}`).join(",")})` : ""}` +
        `${outcome.baseline ? " (baseline)" : ""}` +
        `${outcome.configChanged ? " (config-changed, re-baselined)" : ""}` +
        `${outcome.quakeWindowGap ? " (quake-window-gap)" : ""}` +
        `${outcome.status === "partial" ? ` (partial: ${outcome.failedSources.join(",")} fetch failed)` : ""}` +
        `${options.dryRun ? " (dry-run)" : ""}`,
      );
    } else if (outcome.warningsBulletin) {
      log(`[watch] cycle ${cycles}: warnings=unknown${warningsBulletinSummary(outcome)} (all attempted sources unusable; ${outcome.nextState === state ? "state unchanged" : "snapshots unchanged; retaining bulletin uncertainty"})`);
    }
    if (!options.dryRun && outcome.nextState && outcome.nextState !== state) {
      state = outcome.nextState;
      if (options.statePath) {
        const saved = await saveStateFile(options.statePath, state);
        if (!saved.ok) {
          const message = `failed to save state: ${saved.error.message}`;
          try {
            operatorLog(`[watch] ${message}`);
          } catch {
            // If diagnostics also failed, the caller must still learn that
            // the state was not durably saved.
            return err("io", message);
          }
        }
      }
    }
    if (options.maxCycles !== undefined && cycles >= options.maxCycles) break;
    if (options.signal?.aborted) break;
    try {
      await sleep(interval.data * 1000, options.signal);
    } catch (e) {
      if (options.signal?.aborted &&
        (e === options.signal.reason || (e instanceof Error && e.name === "AbortError"))) {
        break;
      }
      // A broken sleep must not crash the loop with a raw throw, and
      // must not be retried in a tight loop either (that would poll
      // the JMA/P2P APIs at full speed): stop loudly as an error
      // value. Completed cycles already attempted their state save above.
      const message =
        `sleep failed after ${cycles} cycle(s); stopping the watch loop: ` +
        `${(e as Error)?.message ?? String(e)}`;
      log(`[watch] ${message}`);
      return err("io", message);
    }
  }
  return ok(
    { cycles, lastOutcome },
    { name: "", url: "", retrievedAt: new Date().toISOString() },
  );
}
