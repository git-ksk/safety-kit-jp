import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  err,
  GENERAL_DISCLAIMER,
  getQuakes,
  getWarnings,
  isWarningLocale,
  localizeWarning,
  ok,
  warningLevelForKind,
  type Quake,
  type Result,
  type SourceInfo,
  type WarningItem,
  type WarningLocale,
  type WarningsData,
} from "@safety-kit-jp/core";
import {
  URGENCY_RANK,
  formatEventMessage,
  isNotificationUrgency,
  isValidAttribution,
  type NotificationSink,
  type NotificationUrgency,
  type WatchEvent,
} from "./sinks.js";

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
 * - Sources are decoupled: if one fetch fails, the other source is
 * still diffed, notified, and advanced, and pending-notification
 * retries still run; the failed source's previous snapshot is kept
 * untouched (never diffed against missing data, so no fabricated
 * "cleared" events) and the cycle reports status "partial" with the
 * error. Only when BOTH fetches fail is the whole cycle skipped with
 * the state untouched. A source that has never been baselined (first
 * run or configuration change coinciding with its fetch failure) is
 * marked in state.baselined so its first successful fetch baselines
 * silently instead of flooding "new" events. A malformed Result from
 * an injected fetcher, or a configuration error from a fetcher
 * (invalid-input / unknown-area, e.g. an unknown --area), is not a
 * source outage: the whole cycle still fails closed with the state
 * untouched, so a typo can never silently baseline the other source
 * and swallow the misconfigured one.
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
 * - Sink failures are logged and reported, never thrown (a sink that
 * throws is caught and treated as a failure value), and do not block
 * other sinks. The snapshot still advances after a sink failure so a
 * broken destination cannot cause the healthy sinks to be re-notified
 * every cycle; instead the failed (sink, event) pair is kept in the
 * state's pending outbox and retried on later cycles, oldest first,
 * until it is delivered, exhausts MAX_PENDING_ATTEMPTS, or goes stale
 * (MAX_PENDING_AGE_MS). Giving up is always logged, never silent.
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
 * the JMA feed is a shared public resource; one cycle is 3 requests
 * (feed + bulletin + quakes), so 60s keeps us far below both limits.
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

export interface WarningSnapshotEntry {
  kindName: string;
  kindCode?: string;
  areaName: string;
  areaCode?: string;
  status?: string;
  announcedAt?: string;
}

/**
 * One undelivered notification in the state's outbox: the event plus
 * the name of the sink that failed to receive it. The sink is matched
 * by name on retry, so credentials (webhook/topic URLs) are never
 * stored in state. Entries are retried oldest first.
 */
export interface PendingNotification {
  /** Name of the sink that must receive this event, e.g. "discord". */
  sink: string;
  event: WatchEvent;
  /** Delivery attempts so far, including the first failed send. */
  attempts: number;
  /** ISO 8601 time of the first failed send (staleness bound). */
  firstFailedAt: string;
  /** Most recent failure message (never contains the sink URL). */
  lastError: string;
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
  /** Minimum P2P scale value for quake notification; absent = all. */
  minScale?: number;
}

/**
 * Normalize a watch config: a blank area means nationwide (absent).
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
  if (config.area !== undefined && typeof config.area !== "string") {
    throw new TypeError(`area must be a string, got ${typeof config.area}`);
  }
  if (
    config.minScale !== undefined &&
    (typeof config.minScale !== "number" || !Number.isFinite(config.minScale))
  ) {
    throw new TypeError(`minScale must be a finite number, got ${config.minScale}`);
  }
  const normalized: WatchConfig = {};
  const area = config.area?.trim();
  if (area) normalized.area = area;
  if (config.minScale !== undefined) normalized.minScale = config.minScale;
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
   * Per-source baseline flags. Absent = both baselined (state files
   * written before source decoupling). A false flag means that
   * source has no trustworthy snapshot yet (its fetch failed on the
   * first run or during a configuration change), so its next
   * successful fetch must baseline instead of diffing.
   */
  baselined?: { warnings: boolean; quakes: boolean };
  /** ISO 8601 time this snapshot was taken. */
  updatedAt: string;
  /** Active warnings by warningKey(). */
  warnings: Record<string, WarningSnapshotEntry>;
  /**
   * Seen quake entries: quakeKey() plus the strongest severity seen
   * for that quake ("#rev:<maxScale>,<tsunamiRank>", see
   * seenQuakeEntry), newest first, capped. Entries written before
   * revision tracking are bare quakeKey()s and are read as "seen at
   * unknown severity" (no re-notification flood on upgrade).
   */
  quakes: string[];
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
}): string {
  return `${w.areaCode ?? w.areaName}|${w.kindCode ?? w.kindName}`;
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

/**
 * Tsunami assessment carried by a quake report (P2P地震情報
 * earthquake.domesticTsunami, exposed as Quake.tsunami). Rank orders
 * revisions; floor is the minimum notification urgency the tsunami
 * assessment alone imposes, so a small-shaking quake with a tsunami
 * warning can never be filtered out as "quiet".
 *
 * Known P2P values: "Warning" （津波警報・注意報が発表中。this field
 * alone does not distinguish 大津波警報 from 津波警報， nor name the
 * affected coasts), "Watch" （津波注意報）, "NonEffective" （若干の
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
          "津波警報・注意報が発表されています（地震情報の津波区分: Warning。" +
          "大津波警報か津波警報かの区別・対象沿岸・到達予想時刻はこの情報では" +
          "分かりません。気象庁・自治体の津波情報を確認してください）",
      };
    case "Watch":
      return {
        rank: 3,
        floor: "normal",
        label: "津波注意報が発表されています（地震情報の津波区分: Watch）",
      };
    case "Checking":
      return {
        rank: 2,
        floor: "normal",
        label:
          "津波の有無は確認中です（地震情報の津波区分: Checking。" +
          "不明であり、津波なしではありません）",
      };
    case "NonEffective":
      return {
        rank: 1,
        floor: "quiet",
        label:
          "若干の海面変動が予想されています（地震情報の津波区分: " +
          "NonEffective。津波警報・注意報ではありません）",
      };
    case "None":
      return {
        rank: 0,
        floor: "quiet",
        label: "津波の心配はないと発表されています（地震情報の津波区分: None）",
      };
    default:
      return {
        rank: 2,
        floor: "normal",
        label:
          "津波情報は不明です（地震情報の津波区分: " +
          `${typeof tsunami === "string" && tsunami !== "" ? tsunami.slice(0, 32) : "未提供"}。` +
          "不明であり、津波なしではありません）",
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
): WatchState {
  const warningMap: Record<string, WarningSnapshotEntry> = {};
  for (const w of warnings) {
    const entry: WarningSnapshotEntry = { kindName: w.kindName, areaName: w.areaName };
    if (w.kindCode !== undefined) entry.kindCode = w.kindCode;
    if (w.areaCode !== undefined) entry.areaCode = w.areaCode;
    if (w.status !== undefined) entry.status = w.status;
    if (w.announcedAt !== undefined) entry.announcedAt = w.announcedAt;
    warningMap[warningKey(w)] = entry;
  }
  return {
    version: 1,
    config: normalizeWatchConfig(config),
    updatedAt: now.toISOString(),
    warnings: warningMap,
    quakes: mergeSeenQuakes(quakes.map(seenQuakeEntry), []).slice(
      0,
      MAX_SEEN_QUAKES,
    ),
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
): WatchEvent {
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
      title: cleared
        ? locale === "en"
          ? `Lifted: ${localized.headline}`
          : `終わりました: ${localized.headline}`
        : localized.headline,
      body: cleared
        ? locale === "en"
          ? `The ${localized.kindName} for ${w.areaName} is no longer in effect (it was active at the previous check).`
          : `${w.areaName}の${localized.kindName}は終わりました（前回は出ていました）。`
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
    title: cleared
      ? `解除: ${w.areaName}: ${w.kindName}`
      : `警報・注意報: ${w.areaName}: ${w.kindName}`,
    body: cleared
      ? `${w.areaName}の${w.kindName}は発表が終了しました（前回取得時点では発表中でした）。`
      : `${w.areaName}に${w.kindName}が発表されています${w.status ? `（${w.status}）` : ""}。`,
    source,
    occurredAt: w.announcedAt,
    urgency: urgencyForWarning(w.kindName, cleared),
  };
}

function quakeEvent(
  q: Quake,
  source: SourceInfo,
  revised = false,
): WatchEvent {
  const parts = [q.maxScaleLabel];
  if (q.hypocenterName) parts.push(q.hypocenterName);
  if (q.magnitude !== undefined) parts.push(`M${q.magnitude}`);
  if (q.depthKm !== undefined) parts.push(`深さ${q.depthKm}km`);
  // The tsunami assessment is always shown (including 不明/確認中）:
  // omitting it would let a tsunami warning hide behind a quiet
  // shaking report, and "no mention" must not read as "no tsunami".
  parts.push(tsunamiAssessment(q.tsunami).label);
  if (revised) {
    parts.push(
      "（続報: 同じ地震の震度または津波区分が引き上げられたため再通知しています）",
    );
  }
  return {
    kind: "quake-new",
    // Identity + severity, so an upgrade is a distinct event from
    // the original report (pending-queue dedupe included) while an
    // unchanged revision keeps the same key.
    key: seenQuakeEntry(q),
    title:
      `地震${revised ? "（続報・引き上げ）" : ""}: ${q.maxScaleLabel}` +
      `${q.hypocenterName ? ` ${q.hypocenterName}` : ""}`,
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
): WatchEvent {
  const oldest = fetched[fetched.length - 1];
  return {
    kind: "quake-gap",
    key: `quake-gap|${prev.updatedAt}|${oldest?.time ?? ""}`,
    title: "地震情報の取りこぼしの可能性",
    body:
      `直近${limit}件の地震情報に前回確認時点（${prev.updatedAt}）の地震が` +
      `含まれていませんでした。取得できた最古の地震は ${oldest?.time ?? "不明"} 発生分です。` +
      "その間に発生した地震の通知が漏れている可能性があります。公式情報を確認してください。",
    source,
    // What was missed is unknown, so neither quiet nor critical.
    urgency: "normal",
  };
}

/**
 * Diff a previous snapshot against freshly fetched data.
 * `prev === null` means first run (baseline): no events unless
 * `notifyInitial` is set, so starting the watcher does not flood.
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
  } = {},
): WatchEvent[] {
  // No Result channel: an unknown lang would crash inside the i18n
  // dictionary lookup (or mislabel the message), so reject it loudly.
  if (options.lang !== undefined && !isWarningLocale(options.lang)) {
    throw new TypeError(`lang must be one of ja | easy | en, got ${String(options.lang)}`);
  }
  if (!Array.isArray(warnings) || !Array.isArray(quakes)) {
    throw new TypeError("warnings and quakes must be arrays");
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
  const lang = options.lang ?? "ja";
  return [
    ...diffWarnings(prev, warnings, sources.warnings, {
      notifyInitial: options.notifyInitial,
      lang,
      baseline: options.warningsBaseline,
    }),
    ...diffQuakes(prev, quakes, sources.quakes, {
      notifyInitial: options.notifyInitial,
      baseline: options.quakesBaseline,
    }),
  ];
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
  } = {},
): WatchEvent[] {
  const lang = options.lang ?? "ja";
  const events: WatchEvent[] = [];
  const currentWarnings = new Map(warnings.map((w) => [warningKey(w), w]));
  if (prev === null || options.baseline === true) {
    if (options.notifyInitial) {
      for (const [key, w] of currentWarnings) {
        events.push(warningEvent("warning-new", key, w, source, lang));
      }
    }
    return events;
  }
  for (const [key, w] of currentWarnings) {
    if (!(key in prev.warnings)) {
      events.push(warningEvent("warning-new", key, w, source, lang));
    }
  }
  for (const [key, w] of Object.entries(prev.warnings)) {
    if (!currentWarnings.has(key)) {
      events.push(warningEvent("warning-cleared", key, w, source, lang));
    }
  }
  return events;
}

/** Quake-only diff (pollOnce uses it when the warning fetch failed). */
function diffQuakes(
  prev: WatchState | null,
  quakes: Quake[],
  source: SourceInfo,
  options: { notifyInitial?: boolean; baseline?: boolean } = {},
): WatchEvent[] {
  if (prev === null || options.baseline === true) {
    return options.notifyInitial
      ? quakes.map((q) => quakeEvent(q, source))
      : [];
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
      events.push(quakeEvent(q, source));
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
      events.push(quakeEvent(q, source, true));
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
      (config.minScale !== undefined &&
        (typeof config.minScale !== "number" ||
          !Number.isFinite(config.minScale)))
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
      typeof b.quakes !== "boolean"
    ) {
      return err("parse", "state file baselined flags are malformed");
    }
  }
  for (const [key, w] of Object.entries(s.warnings)) {
    const entry = w as Partial<WarningSnapshotEntry> | null;
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.kindName !== "string" ||
      typeof entry.areaName !== "string"
    ) {
      return err("parse", `state file warning entry ${key} is malformed`);
    }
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
        !Number.isInteger(entry.attempts) ||
        (entry.attempts as number) < 1 ||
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
        (event.locale !== undefined &&
          !["ja", "easy", "en"].includes(event.locale)) ||
        // Absent urgency is a legacy state file and stays valid;
        // a present-but-invalid value is malformed, fail-closed.
        (event.urgency !== undefined &&
          !isNotificationUrgency(event.urgency)) ||
        !isValidAttribution(source)
      ) {
        return err("parse", `state file pending entry ${i} is malformed`);
      }
    }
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

/** Persist state atomically (write temp file in same dir, then rename). */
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
    await writeFile(tmp, serialized, "utf8");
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
  /** Minimum P2P scale value for quakes (30=震度3, 45=震度5弱,...). */
  minScale?: number;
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

export interface PollOutcome {
  /**
   * "ok": both sources fetched. "partial": one source failed (see
   * failedSources/errors) but the other was diffed/notified/advanced
   * and pending retries ran. "fetch-failed": nothing was advanced.
   */
  status: "ok" | "partial" | "fetch-failed";
  /** Sources whose fetch failed this cycle (empty on "ok"). */
  failedSources: Array<"warnings" | "quakes">;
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
  sources?: { warnings?: SourceInfo; quakes?: SourceInfo };
  /**
  * State to persist. On "fetch-failed" this is the untouched
  * previous state; on "partial" the successful source (and pending
  * outbox) advanced while the failed source's snapshot was kept;
  * on dry-run it is the previous state (nothing consumed).
  */
  nextState: WatchState | null;
  warningsCount: number;
  quakesCount: number;
}

/**
 * Run one polling cycle: fetch, diff, dispatch to sinks.
 * Never throws for fetch/sink problems; see fail-closed rules above.
 */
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
    options.sinks.some(
      (s) =>
        typeof s !== "object" || s === null ||
        typeof s.name !== "string" || s.name.length === 0 ||
        typeof s.send !== "function" ||
        (s.minUrgency !== undefined && !isNotificationUrgency(s.minUrgency)),
    )
  ) {
    return "sinks must be an array of { name: string, send: function }";
  }
  if (options.area !== undefined && typeof options.area !== "string") {
    return `area must be a string, got ${typeof options.area}`;
  }
  if (
    options.minScale !== undefined &&
    (typeof options.minScale !== "number" || !Number.isFinite(options.minScale))
  ) {
    return `minScale must be a finite number, got ${options.minScale}`;
  }
  if (
    options.quakeLimit !== undefined &&
    (typeof options.quakeLimit !== "number" || !Number.isFinite(options.quakeLimit))
  ) {
    return `quakeLimit must be a finite number, got ${options.quakeLimit}`;
  }
  if (options.lang !== undefined && !isWarningLocale(options.lang)) {
    return `lang must be one of ja | easy | en, got ${String(options.lang)}`;
  }
  for (const key of ["notifyInitial", "dryRun"] as const) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") {
      return `${key} must be a boolean, got ${typeof options[key]}`;
    }
  }
  for (const key of ["log", "fetchWarnings", "fetchQuakes", "now"] as const) {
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

export async function pollOnce(options: PollOptions): Promise<PollOutcome> {
  const log =
    typeof options?.log === "function"
      ? options.log
      : (line: string) => console.log(line);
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
      configChanged: false,
      quakeWindowGap: false,
      errors: [`invalid configuration: ${invalid}`],
      nextState: prev,
      warningsCount: 0,
      quakesCount: 0,
    };
  }
  const config = normalizeWatchConfig({
    area: options.area,
    minScale: options.minScale,
  });
  const quakeLimit = Math.min(
    Math.max(Math.floor(options.quakeLimit ?? DEFAULT_QUAKE_LIMIT), 1),
    MAX_QUAKE_LIMIT,
  );
  const fetchWarnings =
    options.fetchWarnings ?? (() => getWarnings({ area: config.area }));
  // Fetch the unfiltered window and apply minScale here: the seen set
  // and the gap check must see every fetched quake, including ones
  // below the notification threshold. (Filtering in the core client
  // happens after the limit, so it cannot widen the window.)
  const fetchQuakes =
    options.fetchQuakes ?? (() => getQuakes({ limit: quakeLimit }));

  const [warningsRes, quakesRes] = await Promise.all([
    fetchWarnings(),
    fetchQuakes(),
  ]);

  // Injected fetchers are part of the entry point: a malformed Result
  // (missing data/source) is a fetch failure, never a crash or an
  // unattributed "all clear".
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
  if (
    !shapeOk(warningsRes, (d) =>
      Array.isArray((d as WarningsData | null)?.warnings)) ||
    !shapeOk(quakesRes, (d) => Array.isArray(d))
  ) {
    const message = "fetcher returned a malformed Result; skipping cycle, state unchanged";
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
      configChanged: false,
      quakeWindowGap: false,
      errors: [`invalid configuration: ${message}`],
      nextState: options.prev,
      warningsCount: 0,
      quakesCount: 0,
    };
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
  const failedSources: Array<"warnings" | "quakes"> = [];
  if (!warningsRes.ok) failedSources.push("warnings");
  if (!quakesRes.ok) failedSources.push("quakes");
  // Configuration errors halt the whole cycle (advancing the healthy
  // source would baseline it while the misconfigured source silently
  // never works). But a bare "not-found" is NOT necessarily config:
  // warnings bulletin-missing (aggregated bulletin absent from the
  // JMA feed) is an upstream anomaly and must degrade to a partial
  // cycle so quake notifications and pending retries continue. Only
  // invalid-input and the explicit unknown-area code are config.
  const isConfigError = (res: Result<unknown>): boolean =>
    !res.ok &&
    (res.error.kind === "invalid-input" ||
      res.error.code === "unknown-area");
  const configError = isConfigError(warningsRes) || isConfigError(quakesRes);
  if (failedSources.length === 2 || configError) {
    for (const e of errors) log(`[watch] ${e}; skipping cycle, state unchanged`);
    log(`[watch] ※${GENERAL_DISCLAIMER}`);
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
      configChanged: false,
      quakeWindowGap: false,
      errors,
      nextState: options.prev,
      warningsCount: 0,
      quakesCount: 0,
    };
  }
  if (failedSources.length === 1) {
    // Decoupled sources: the healthy source still diffs/notifies/
    // advances and pending retries still run. The failed source's
    // snapshot is carried over untouched below, so missing data can
    // never fabricate "cleared" events.
    for (const e of errors) {
      log(
        `[watch] ${e}; continuing with the other source only ` +
          `(partial cycle, failed source snapshot kept)`,
      );
    }
    log(`[watch] ※${GENERAL_DISCLAIMER}`);
  }

  const warnings = warningsRes.ok ? warningsRes.data.warnings : [];
  const now = options.now?.() ?? new Date();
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
      configChanged: false,
      quakeWindowGap: false,
      errors: [`invalid configuration: ${message}`],
      nextState: options.prev,
      warningsCount: 0,
      quakesCount: 0,
    };
  }
  const rawQuakes = quakesRes.ok ? quakesRes.data : [];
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
      if (prevConfig.area !== config.area) {
        warningsBaseline = true;
        log(
          `[watch] warning area configuration changed ` +
            `(${prevConfig.area ?? "nationwide"} -> ${config.area ?? "nationwide"}); ` +
            "re-baselining warnings this cycle instead of diffing across " +
            "configurations (no false cleared/new notifications)",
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
  const configChanged = warningsBaseline || quakesBaseline;
  // If a source fails again before baselining (first run, unknown or
  // changed configuration, or already unbaselined), the next state
  // must keep saying so; a successful fetch always baselines it.
  const warningsUnbaselinedNext =
    !warningsRes.ok &&
    (options.prev === null || warningsBaseline);
  const quakesUnbaselinedNext =
    !quakesRes.ok && (options.prev === null || quakesBaseline);

  // Merge previously seen quake keys so a quake that ages out of the
  // fetched window is not "new" again if it reappears; cap the list.
  // The seen set tracks the full fetched window (before minScale
  // filtering), which is also what the gap check below compares.
  const fresh = snapshotState(
    warningsRes.ok ? warnings : [],
    quakesRes.ok ? rawQuakes : [],
    now,
    config,
  );
  if (!warningsRes.ok) fresh.warnings = options.prev?.warnings ?? {};
  if (!quakesRes.ok) {
    fresh.quakes = options.prev?.quakes ?? [];
  } else if (options.prev) {
    // Keep the strongest severity ever seen per quake, so a
    // downgraded revision does not erase the upgrade baseline.
    fresh.quakes = mergeSeenQuakes(fresh.quakes, options.prev.quakes).slice(
      0,
      MAX_SEEN_QUAKES,
    );
  }
  if (warningsUnbaselinedNext || quakesUnbaselinedNext) {
    fresh.baselined = {
      warnings: !warningsUnbaselinedNext,
      quakes: !quakesUnbaselinedNext,
    };
  }

  const events: WatchEvent[] = [];
  if (warningsRes.ok) {
    events.push(
      ...diffWarnings(options.prev, warnings, warningsRes.source, {
        notifyInitial: options.notifyInitial,
        lang: options.lang,
        baseline: warningsBaseline,
      }),
    );
  }
  if (quakesRes.ok) {
    events.push(
      ...diffQuakes(options.prev, quakes, quakesRes.source, {
        notifyInitial: options.notifyInitial,
        baseline: quakesBaseline,
      }),
    );
  }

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
    quakesRes.ok &&
    options.prev !== null &&
    !quakesBaseline &&
    prevSeen.size > 0 &&
    rawQuakes.length >= quakeLimit &&
    !rawQuakes.some((q) => prevSeen.has(quakeKey(q)));
  if (quakeWindowGap && options.prev && quakesRes.ok) {
    log(
      `[watch] quake window gap possible: fetched ${rawQuakes.length} ` +
        `quakes (limit ${quakeLimit}) with no overlap against the ` +
        "previous snapshot; unnotified quakes may have been missed",
    );
    events.push(
      quakeGapEvent(options.prev, rawQuakes, quakeLimit, quakesRes.source),
    );
  }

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
  const pending: PendingNotification[] = [];

  // A sink must return failures as values, but a buggy/custom sink may
  // throw or return nothing; neither may crash the loop or block the
  // other sinks, so normalize everything to an error string, "skipped"
  // (the sink's minUrgency filter declined it — the operator's choice,
  // so no retry queue, but also never logged as delivered), or null.
  const trySend = async (
    sink: NotificationSink,
    event: WatchEvent,
  ): Promise<string | "skipped" | null> => {
    try {
      const result = (await sink.send(event)) as
        | { ok?: unknown; error?: unknown; skipped?: unknown }
        | undefined;
      if (result?.ok === true) {
        return result.skipped === "below-min-urgency" ? "skipped" : null;
      }
      return typeof result?.error === "string"
        ? result.error
        : "sink returned no result";
    } catch (e) {
      return `sink threw: ${(e as Error)?.message ?? String(e)}`;
    }
  };

  // Retry the outbox first (oldest first) so a recovered sink receives
  // events in the order they happened, before this cycle's new events.
  const carried = options.prev?.pending ?? [];
  if (options.dryRun) {
    for (const entry of carried) {
      const sink = options.sinks.find((s) => s.name === entry.sink);
      if (sink && wouldSkip(sink, entry.event)) {
        recordSkipped(entry.sink, entry.event);
        log(
          `[watch] (dry-run) would skip pending notification for sink ` +
            `${entry.sink} (below its min-urgency filter): ` +
            `"${entry.event.title}"`,
        );
      } else {
        log(
          `[watch] (dry-run) would retry pending notification for sink ` +
            `${entry.sink}: "${entry.event.title}"`,
        );
      }
    }
    pending.push(...carried);
  } else {
    let unconfigured = 0;
    for (const entry of carried) {
      const ageMs = now.getTime() - Date.parse(entry.firstFailedAt);
      if (!Number.isFinite(ageMs) || ageMs > MAX_PENDING_AGE_MS) {
        droppedNotifications++;
        log(
          `[watch] dropping stale pending notification for sink ${entry.sink} ` +
          `"${entry.event.title}" (first failed ${entry.firstFailedAt})`,
        );
        continue;
      }
      const sink = options.sinks.find((s) => s.name === entry.sink);
      if (!sink) {
        // Sink removed from the configuration: keep the entry (it may
        // come back) until the staleness bound drops it.
        unconfigured++;
        pending.push(entry);
        continue;
      }
      const error = await trySend(sink, entry.event);
      if (error === "skipped") recordSkipped(entry.sink, entry.event);
      if (error === null || error === "skipped") {
        // "skipped": the operator raised this sink's minUrgency after
        // the event was queued; drop it from the outbox, but say so
        // instead of claiming delivery.
        log(
          error === "skipped"
            ? `[watch] pending notification skipped for sink ${entry.sink} ` +
              `(below its min-urgency filter): "${entry.event.title}"`
            : `[watch] pending notification delivered to sink ${entry.sink} ` +
              `on attempt ${entry.attempts + 1}: "${entry.event.title}"`,
        );
        continue;
      }
      const attempts = entry.attempts + 1;
      sinkFailures.push({ sink: entry.sink, eventTitle: entry.event.title, error });
      if (attempts >= MAX_PENDING_ATTEMPTS) {
        droppedNotifications++;
        log(
          `[watch] giving up on notification to sink ${entry.sink} ` +
          `"${entry.event.title}" after ${attempts} attempts: ${error}`,
        );
      } else {
        pending.push({ ...entry, attempts, lastError: error });
        log(
          `[watch] sink ${entry.sink} retry ${attempts}/${MAX_PENDING_ATTEMPTS} ` +
          `failed for "${entry.event.title}": ${error}; will retry next cycle`,
        );
      }
    }
    if (unconfigured > 0) {
      log(
        `[watch] ${unconfigured} pending notification(s) kept: ` +
        `their sink is not configured this run`,
      );
    }
  }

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
      sinkFailures.push({ sink: sink.name, eventTitle: event.title, error });
      // The same notification may already be queued (e.g. a warning
      // cleared and re-issued); do not queue a second copy.
      const duplicate = pending.some(
        (entry) =>
          entry.sink === sink.name &&
          entry.event.kind === event.kind &&
          entry.event.key === event.key &&
          entry.event.occurredAt === event.occurredAt &&
          entry.event.title === event.title,
      );
      if (!duplicate) {
        pending.push({
          sink: sink.name,
          event,
          attempts: 1,
          firstFailedAt: now.toISOString(),
          lastError: error,
        });
      }
      log(
        `[watch] sink ${sink.name} failed for "${event.title}": ${error}; ` +
        `queued for retry next cycle`,
      );
    }
  }

  if (!options.dryRun) {
    while (pending.length > MAX_PENDING_NOTIFICATIONS) {
      const dropped = pending.shift() as PendingNotification;
      droppedNotifications++;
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
    configChanged,
    quakeWindowGap,
    errors,
    nextState: options.dryRun ? options.prev : fresh,
    sources: {
      ...(warningsRes.ok ? { warnings: warningsRes.source } : {}),
      ...(quakesRes.ok ? { quakes: quakesRes.source } : {}),
    },
    warningsCount: warningsRes.ok ? warnings.length : 0,
    quakesCount: quakesRes.ok ? quakes.length : 0,
  };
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
 * skip (both sources) or partially advance (one source) and keep
 * going; a corrupt state file or an invalid
 * interval aborts before the first poll (fail-closed).
 */
export async function watchLoop(
  options: WatchLoopOptions,
): Promise<Result<{ cycles: number; lastOutcome?: PollOutcome ;}>> {
  const log =
    typeof options?.log === "function"
      ? options.log
      : (line: string) => console.log(line);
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
        `[watch] cycle ${cycles}: warnings=${outcome.warningsCount} ` +
        `quakes=${outcome.quakesCount} events=${outcome.events.length}` +
        `${outcome.pendingNotifications ? ` pending=${outcome.pendingNotifications}` : ""}` +
        `${outcome.droppedNotifications ? ` dropped=${outcome.droppedNotifications}` : ""}` +
        `${outcome.baseline ? " (baseline)" : ""}` +
        `${outcome.configChanged ? " (config-changed, re-baselined)" : ""}` +
        `${outcome.quakeWindowGap ? " (quake-window-gap)" : ""}` +
        `${outcome.status === "partial" ? ` (partial: ${outcome.failedSources.join(",")} fetch failed)` : ""}` +
        `${options.dryRun ? " (dry-run)" : ""}`,
      );
      if (!options.dryRun && outcome.nextState) {
        state = outcome.nextState;
        if (options.statePath) {
          const saved = await saveStateFile(options.statePath, state);
          if (!saved.ok) {
            log(`[watch] failed to save state: ${saved.error.message}`);
          }
        }
      }
    }
    if (options.maxCycles !== undefined && cycles >= options.maxCycles) break;
    if (options.signal?.aborted) break;
    await sleep(interval.data * 1000, options.signal);
  }
  return ok(
    { cycles, lastOutcome },
    { name: "", url: "", retrievedAt: new Date().toISOString() },
  );
}
