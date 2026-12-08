import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  err,
  getQuakes,
  getWarnings,
  localizeWarning,
  ok,
  type Quake,
  type Result,
  type SourceInfo,
  type WarningItem,
  type WarningLocale,
  type WarningsData,
} from "@safety-kit-jp/core";
import {
  formatEventMessage,
  type NotificationSink,
  type WatchEvent,
} from "./sinks.js";

export * from "./sinks.js";

/**
 * Push-relay watcher: poll JMA warnings + P2P quakes, diff against the
 * previous snapshot, and relay new/cleared events to notification
 * sinks. This complements the pull model (CLI/MCP): it exists to make
 * people notice, not to be queried.
 *
 * Fail-closed rules:
 * - If either fetch fails, the whole cycle is skipped and the previous
 * state is kept untouched. Advancing one source while the other
 * failed could fabricate "cleared" events from missing data.
 * - A corrupt/unreadable state file aborts instead of being treated as
 * a first run, which would flood sinks with "new" events.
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

export interface WatchState {
  version: 1;
  /** ISO 8601 time this snapshot was taken. */
  updatedAt: string;
  /** Active warnings by warningKey(). */
  warnings: Record<string, WarningSnapshotEntry>;
  /** Seen quake keys (quakeKey()), newest first, capped. */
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
 * Identity of a quake. Magnitude/scale are excluded so a revised
 * report for the same event does not re-notify.
 */
export function quakeKey(q: Quake): string {
  return `${q.time}|${q.hypocenterName ?? ""}|${q.lat ?? ""}|${q.lon ?? ""}`;
}

export function snapshotState(
  warnings: WarningItem[],
  quakes: Quake[],
  now: Date = new Date(),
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
    updatedAt: now.toISOString(),
    warnings: warningMap,
    quakes: [...new Set(quakes.map(quakeKey))].slice(0, MAX_SEEN_QUAKES),
  };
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
  };
}

function quakeEvent(q: Quake, source: SourceInfo): WatchEvent {
  const parts = [q.maxScaleLabel];
  if (q.hypocenterName) parts.push(q.hypocenterName);
  if (q.magnitude !== undefined) parts.push(`M${q.magnitude}`);
  if (q.depthKm !== undefined) parts.push(`深さ${q.depthKm}km`);
  return {
    kind: "quake-new",
    key: quakeKey(q),
    title: `地震: ${q.maxScaleLabel}${q.hypocenterName ? ` ${q.hypocenterName}` : ""}`,
    body: parts.join(" "),
    source,
    occurredAt: q.time || undefined,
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
  options: { notifyInitial?: boolean; lang?: WarningLocale } = {},
): WatchEvent[] {
  const lang = options.lang ?? "ja";
  const events: WatchEvent[] = [];
  const currentWarnings = new Map(warnings.map((w) => [warningKey(w), w]));

  if (prev === null) {
    if (!options.notifyInitial) return [];
    for (const [key, w] of currentWarnings) {
      events.push(warningEvent("warning-new", key, w, sources.warnings, lang));
    }
    for (const q of quakes) events.push(quakeEvent(q, sources.quakes));
    return events;
  }

  for (const [key, w] of currentWarnings) {
    if (!(key in prev.warnings)) {
      events.push(warningEvent("warning-new", key, w, sources.warnings, lang));
    }
  }
  for (const [key, w] of Object.entries(prev.warnings)) {
    if (!currentWarnings.has(key)) {
      events.push(warningEvent("warning-cleared", key, w, sources.warnings, lang));
    }
  }
  const seen = new Set(prev.quakes);
  for (const q of quakes) {
    if (!seen.has(quakeKey(q))) events.push(quakeEvent(q, sources.quakes));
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
    const kinds = new Set(["warning-new", "warning-cleared", "quake-new"]);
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
        !source ||
        typeof source.name !== "string" ||
        typeof source.url !== "string" ||
        typeof source.retrievedAt !== "string"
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
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmp, serializeState(state), "utf8");
    await rename(tmp, path);
  } catch (e) {
    return err("io", `failed to write state file ${path}: ${(e as Error).message}`);
  }
  return ok(undefined, { name: "", url: "", retrievedAt: new Date().toISOString() });
}

/** Validate a polling interval, applying the default and bounds. */
export function resolveIntervalSec(intervalSec?: number): Result<number> {
  const value = intervalSec ?? DEFAULT_INTERVAL_SEC;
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
  /** How many recent quakes to fetch per cycle (default 10). */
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
  /** Injectable fetchers for tests; default to the core clients. */
  fetchWarnings?: () => Promise<Result<WarningsData>>;
  fetchQuakes?: () => Promise<Result<Quake[]>>;
  now?: () => Date;
}

export interface SinkFailure {
  sink: string;
  eventTitle: string;
  error: string;
}

export interface PollOutcome {
  status: "ok" | "fetch-failed";
  /** True when this cycle established the baseline (prev was null). */
  baseline: boolean;
  events: WatchEvent[];
  sinkFailures: SinkFailure[];
  /**
   * Undelivered notifications still queued for retry after this cycle
   * (in nextState.pending). On dry-run this is the carried-over count.
   */
  pendingNotifications: number;
  /** Pending notifications given up on this cycle (always logged). */
  droppedNotifications: number;
  /** Fetch error messages when status is "fetch-failed". */
  errors: string[];
  /**
  * State to persist. On fetch failure this is the untouched previous
  * state; on dry-run it is also the previous state (nothing consumed).
  */
  nextState: WatchState | null;
  warningsCount: number;
  quakesCount: number;
}

/**
 * Run one polling cycle: fetch, diff, dispatch to sinks.
 * Never throws for fetch/sink problems; see fail-closed rules above.
 */
export async function pollOnce(options: PollOptions): Promise<PollOutcome> {
  const log = options.log ?? ((line: string) => console.log(line));
  const fetchWarnings =
    options.fetchWarnings ?? (() => getWarnings({ area: options.area }));
  const fetchQuakes =
    options.fetchQuakes ??
    (() =>
      getQuakes({ minScale: options.minScale, limit: options.quakeLimit ?? 10 }));

  const [warningsRes, quakesRes] = await Promise.all([
    fetchWarnings(),
    fetchQuakes(),
  ]);

  const errors: string[] = [];
  if (!warningsRes.ok) {
    errors.push(`warnings fetch failed (${warningsRes.error.kind}): ${warningsRes.error.message}`);
  }
  if (!quakesRes.ok) {
    errors.push(`quakes fetch failed (${quakesRes.error.kind}): ${quakesRes.error.message}`);
  }
  if (!warningsRes.ok || !quakesRes.ok) {
    for (const e of errors) log(`[watch] ${e}; skipping cycle, state unchanged`);
    return {
      status: "fetch-failed",
      baseline: options.prev === null,
      events: [],
      sinkFailures: [],
      pendingNotifications: options.prev?.pending?.length ?? 0,
      droppedNotifications: 0,
      errors,
      nextState: options.prev,
      warningsCount: 0,
      quakesCount: 0,
    };
  }

  const warnings = warningsRes.data.warnings;
  const now = options.now?.() ?? new Date();
  // Merge previously seen quake keys so a quake that ages out of the
  // fetched window is not "new" again if it reappears; cap the list.
  const fresh = snapshotState(warnings, quakesRes.data, now);
  if (options.prev) {
    fresh.quakes = [...new Set([...fresh.quakes, ...options.prev.quakes])].slice(
      0,
      MAX_SEEN_QUAKES,
    );
  }

  const events = diffState(options.prev, warnings, quakesRes.data, {
    warnings: warningsRes.source,
    quakes: quakesRes.source,
  }, { notifyInitial: options.notifyInitial, lang: options.lang });

  const sinkFailures: SinkFailure[] = [];
  let droppedNotifications = 0;
  const pending: PendingNotification[] = [];

  // A sink must return failures as values, but a buggy/custom sink may
  // throw or return nothing; neither may crash the loop or block the
  // other sinks, so normalize everything to an error string or null.
  const trySend = async (
    sink: NotificationSink,
    event: WatchEvent,
  ): Promise<string | null> => {
    try {
      const result = (await sink.send(event)) as
        | { ok?: unknown; error?: unknown }
        | undefined;
      if (result?.ok === true) return null;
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
    if (carried.length > 0) {
      log(`[watch] (dry-run) would retry ${carried.length} pending notification(s)`);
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
      if (error === null) {
        log(
          `[watch] pending notification delivered to sink ${entry.sink} ` +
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
      log(`[watch] (dry-run) would notify:\n${formatEventMessage(event)}`);
      continue;
    }
    for (const sink of options.sinks) {
      const error = await trySend(sink, event);
      if (error === null) continue;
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
    status: "ok",
    baseline: options.prev === null,
    events,
    sinkFailures,
    pendingNotifications: options.dryRun ? carried.length : pending.length,
    droppedNotifications,
    errors: [],
    nextState: options.dryRun ? options.prev : fresh,
    warningsCount: warnings.length,
    quakesCount: quakesRes.data.length,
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
 * skip a cycle and keep going; a corrupt state file or an invalid
 * interval aborts before the first poll (fail-closed).
 */
export async function watchLoop(
  options: WatchLoopOptions,
): Promise<Result<{ cycles: number; lastOutcome?: PollOutcome ;}>> {
  const log = options.log ?? ((line: string) => console.log(line));
  const interval = resolveIntervalSec(options.intervalSec);
  if (!interval.ok) return interval;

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
    if (outcome.status === "ok") {
      log(
        `[watch] cycle ${cycles}: warnings=${outcome.warningsCount} ` +
        `quakes=${outcome.quakesCount} events=${outcome.events.length}` +
        `${outcome.pendingNotifications ? ` pending=${outcome.pendingNotifications}` : ""}` +
        `${outcome.droppedNotifications ? ` dropped=${outcome.droppedNotifications}` : ""}` +
        `${outcome.baseline ? " (baseline)" : ""}` +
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
