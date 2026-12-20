import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  LOCALIZED_WARNINGS_DISCLAIMER,
  err,
  ok,
  resolveTimeoutMs,
  USER_AGENT,
  type FetchFn,
  type Result,
  type SourceInfo,
  type WarningLocale,
} from "@safety-kit-jp/core";
import { CONTROL_CHARS } from "./places.js";

/**
 * Notification sinks for the push-relay watcher.
 *
 * A sink receives one formatted event at a time. Sink failures are
 * returned as values (never thrown) so one broken destination cannot
 * crash the polling loop or block the other sinks.
 *
 * Notification targets (ntfy topic URL, Discord webhook URL) are
 * credentials in practice: they come only from the caller (CLI args /
 * environment), are never stored in state, and are never included in
 * error messages or logs produced here. A sink may carry an opaque
 * destinationId (for the built-ins, a sha256 of the canonical target)
 * so the pending-notification outbox can prove a retry still goes to
 * the same destination without persisting the secret itself.
 */

export type WatchEventKind =
  | "warning-new"
  | "warning-cleared"
  | "quake-new"
  /** The fetched quake window may have skipped unnotified quakes. */
  | "quake-gap"
  /**
   * JMA tsunami bulletin state change (VTSE41/VTSE42 via core
   * getTsunami): new/escalated warning or advisory, switch to
   * forecast-only, cleared, cancelled, or unknown-grade bulletin.
   * The title/body carry the distinction; 取消 is never worded as
   * 解除. Distinct from the P2P quake tsunami assessment, which
   * stays on "quake-new" events and is never suppressed by this.
   */
  | "tsunami"
  /**
   * JMA typhoon bulletin change (VPTW60-65 via core getTyphoons):
   * a newly confirmed active cyclone, an intensity-class escalation
   * (or first numbering), or an ended （消滅等） transition. A cyclone
   * merely disappearing from the feed never produces this event:
   * absence is not proof it ended.
   */
  | "typhoon"
  /**
   * JMA tornado bulletin (VPHW50/51 via core getTornadoBulletins):
   * a newly confirmed unexpired 竜巻注意 / 竜巻目撃 bulletin,
   * corrections included as their own bulletin. A bulletin first
   * seen expired, or absent from the feed, never produces this
   * event: absence is not proof there is no tornado.
   */
  | "tornado"
  /**
   * JMA record short-heavy-rain bulletin (VPBS50 plus parallel
   * transitional VPOA50, via core getShortHeavyRainBulletins): a
   * newly confirmed published/correction/cancellation bulletin,
   * per generation, never paired or merged across generations. A
   * bulletin absent from the feed never produces this event, and
   * a cancellation is never worded as safe / all-clear / rain
   * ended: absence is not proof there is no rain.
   */
  | "short-heavy-rain"
  /**
   * JMA volcano bulletin (VFVO50 via core
   * getVolcanoObservations): a newly confirmed issued /
   * corrected / withdrawn bulletin, observed as an issuance
   * only -- never a current warning-state or all-clear
   * assertion. A bulletin absent from the feed never produces
   * this event, and a withdrawal is never worded as a warning
   * lifted / safe / ended.
   */
  | "volcano"
  /** Operator-requested test notification (never queued in state). */
  | "test";

/**
 * Notification urgency tiers: "quiet" （静かな通知）, "normal" （通常）,
 * "critical" （重大）. Assigned by the watcher from the warning level /
 * quake scale (see watcher index); sinks express it (ntfy priority +
 * tags, macOS sound, 【重大】 title prefix) so a critical alert does
 * not get buried in everyday notifications. A sink may also carry a
 * minimum urgency (withMinUrgency): events below it are skipped for
 * that sink only, so e.g. Discord can take normal-and-above while
 * stdout keeps everything.
 */
export type NotificationUrgency = "quiet" | "normal" | "critical";

/** Urgency rank for ordering/comparison: critical (2) > normal (1) > quiet (0). */
export const URGENCY_RANK: Record<NotificationUrgency, number> = {
  quiet: 0,
  normal: 1,
  critical: 2,
};

export function isNotificationUrgency(
  value: unknown,
): value is NotificationUrgency {
  return value === "quiet" || value === "normal" || value === "critical";
}

/** Title prefix marking a critical event, per locale. */
function criticalPrefix(locale: WarningLocale): string {
  return locale === "en"
    ? "[CRITICAL] "
    : locale === "easy"
      ? "【とても大事】"
      : "【重大】";
}

export interface WatchEvent {
  kind: WatchEventKind;
  /** Stable identity of the underlying warning/quake (see watcher keys). */
  key: string;
  title: string;
  body: string;
  /** Source attribution + retrieval/publication timestamps. */
  source: SourceInfo;
  /** ISO 8601 announcement/occurrence time, if known. */
  occurredAt?: string;
  /**
   * Language of title/body (default "ja"). Set for warning events
   * when the watcher runs with --lang easy|en; quake events are
   * currently always Japanese. Controls the labels/disclaimer in
   * formatEventMessage. Source names are proper nouns and are not
   * translated.
   */
  locale?: WarningLocale;
  /**
   * Urgency tier (see NotificationUrgency). Optional for backward
   * compatibility: events restored from state files written before
   * urgency existed have none, and sinks then keep their previous
   * expression (no ntfy priority header, no macOS sound, no prefix)
   * instead of guessing a tier.
   */
  urgency?: NotificationUrgency;
  /**
   * Registered-place names this event concerns (watcher places
   * configuration), in configuration order. Names only — place
   * coordinates never enter a notification. Absent when no places
   * are configured (and in state files written before places).
   */
  places?: string[];
  /**
   * Warning events only: why municipality-level status is unknown
   * for the bulletin this event came from (no usable 市町村等
   * block), so a forecast-area new/cleared notice is never read as
   * a municipality-level all-clear. Absent when municipality data
   * was present, for non-warning events, and in state files written
   * before this field existed (absence asserts nothing either way).
   */
  municipalityUnknown?: string;
}

/** Short-form disclaimer appended to every relayed message. */
export const SHORT_DISCLAIMER =
  "※公式の緊急速報の代替ではありません。自治体・気象庁の公式情報を確認してください。";

/**
 * True only for attribution a notification may carry: a non-empty
 * source name and URL and a parseable retrieval timestamp (and a
 * parseable publishedAt when present). Empty/garbage attribution
 * must fail closed everywhere it can reach a notification —
 * injected fetchers, restored pending state, hand-built events —
 * never print as "出典:  / 取得時刻: garbage".
 */
/**
 * C0 control characters other than tab/LF/CR, and DEL. They never
 * appear in official bulletin text; a raw ESC must not reach a
 * terminal through a notification, log line, or restored pending
 * entry (Q-09 slices 58-59). Tab/LF/CR stay valid as before; log
 * cycle-summary formatting already neutralizes them.
 */
export function hasDisallowedTextControl(v: unknown): boolean {
  return typeof v === "string" &&
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u.test(v);
}

/** Previously accepted shape, used only to retain a hold for rejected observations. */
export function hasAttributionShape(source: unknown): source is SourceInfo {
  if (typeof source !== "object" || source === null) return false;
  const s = source as Partial<SourceInfo>;
  return (
    typeof s.name === "string" && s.name.trim().length > 0 &&
    typeof s.url === "string" && s.url.trim().length > 0 &&
    typeof s.retrievedAt === "string" &&
    Number.isFinite(Date.parse(s.retrievedAt)) &&
    (s.publishedAt === undefined ||
      (typeof s.publishedAt === "string" &&
        Number.isFinite(Date.parse(s.publishedAt))))
  );
}

export function isValidAttribution(source: unknown): source is SourceInfo {
  return hasAttributionShape(source) &&
    ![source.name, source.url, source.retrievedAt, source.publishedAt]
      .some(hasDisallowedTextControl);
}

/**
 * Cap on the joined registered-place names in a length-limited sink
 * (Discord). Without it, many/long place names bloat the tail until
 * the title is squeezed out or the whole notification is dropped.
 */
const DISCORD_PLACES_LIMIT = 200;

/**
 * Join place names within `limit` chars, summarizing the rest as
 * 他N件 (and N more). A single over-long name is truncated with …
 * so the summary itself always fits the cap.
 */
function summarizePlaces(
  places: string[],
  locale: WarningLocale,
  limit: number,
): string {
  const sep = locale === "en" ? ", " : "・";
  const full = places.join(sep);
  if (full.length <= limit) return full;
  const others = (n: number) =>
    locale === "en" ? `${n} more` : locale === "easy" ? `ほか${n}件` : `他${n}件`;
  const included: string[] = [];
  for (const [i, name] of places.entries()) {
    const remaining = places.length - i - 1;
    const candidate = [...included, name].join(sep);
    const suffix = remaining > 0 ? sep + others(remaining) : "";
    if (candidate.length + suffix.length <= limit) {
      included.push(name);
      continue;
    }
    if (included.length === 0) {
      // Even the first name alone overflows: truncate it (never split
      // a surrogate pair) so the 他N件 summary still fits.
      const room = Math.max(0, limit - suffix.length - 1);
      let cut = name.slice(0, room);
      const last = cut.charCodeAt(cut.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
      return `${cut}…${suffix}`;
    }
    break;
  }
  return [...included, others(places.length - included.length)].join(sep);
}

/**
 * Age of the warnings bulletin behind a warning event (report time
 * in source.publishedAt -> retrieval time), as a display line for
 * the notification tail, mirroring the CLI `warnings` display
 * (B4 slice 4). This does not determine the expiry or current
 * validity of individual warnings: the elapsed time itself is
 * shown so a notice from an old bulletin is visible as old instead
 * of reading as current. A report time after the retrieval time
 * (clock skew) and a missing report time are both named as
 * freshness unknown, never as a negative or zero age.
 */
function warningBulletinAgeLine(
  event: WatchEvent,
  locale: WarningLocale,
): string {
  const expiryCaveat =
    locale === "en" ? " This does not determine when individual warnings expire." :
      locale === "easy" ? "このお知らせでは、警報・注意報がいつまで有効かは判定しません。" :
        "個々の警報・注意報の有効期限は判定していません。";
  const publishedAt = event.source.publishedAt;
  const publishedMs = Date.parse(publishedAt ?? "");
  const retrievedMs = Date.parse(event.source.retrievedAt);
  if (!Number.isFinite(publishedMs) || !Number.isFinite(retrievedMs)) {
    const note = locale === "en"
      ? "Note: the bulletin report time is unknown, so its " +
          "freshness (age) is unknown."
      : locale === "easy"
        ? "※発表の時刻が分かりません。新しいかどうか分かりません。"
        : "※電文の発表時刻が不明なため、古さ（鮮度）は不明です。";
    return note + expiryCaveat;
  }
  const ageMs = retrievedMs - publishedMs;
  if (ageMs < 0) {
    const note = locale === "en"
      ? `Note: the bulletin report time (${publishedAt}) is later ` +
          "than the retrieval time (possible clock skew); treat " +
          "its freshness as unknown."
      : locale === "easy"
        ? "※発表の時刻が取得の時刻より後です。新しいかどうか分かりません。"
        : `※電文の発表時刻（${publishedAt}）が取得時刻より未来です` +
            "（時刻のずれの可能性）。鮮度は不明として扱ってください。";
    return note + expiryCaveat;
  }
  const totalMinutes = Math.floor(ageMs / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (locale === "en") {
    const age =
      days > 0
        ? `about ${days}d${hours ? ` ${hours}h` : ""}`
        : hours > 0
          ? `about ${hours}h${minutes ? ` ${minutes}m` : ""}`
          : totalMinutes > 0
            ? `about ${minutes}m`
            : "less than a minute";
    return (
      `Bulletin age at retrieval: ${age} (reported ${publishedAt}; ` +
      "report time to retrieval time; this does not determine " +
      "when warnings expire)."
    );
  }
  const age =
    days > 0
      ? `約${days}日${hours ? `${hours}時間` : ""}`
      : hours > 0
        ? `約${hours}時間${minutes ? `${minutes}分` : ""}`
        : totalMinutes > 0
          ? `約${minutes}分`
          : "1分未満";
  return locale === "easy"
    ? `このお知らせは、発表から取得まで${age}たっています。${expiryCaveat}`
    : `電文の古さ: 発表（${publishedAt}）から取得まで${age}` +
        "（個々の警報・注意報の有効期限は判定していません）。";
}

/**
 * Partial-bulletin note for a warning event whose bulletin carried
 * no usable municipality block: the forecast-area notice still
 * stands, but municipality-level status is unknown -- never an
 * all-clear and never silently substituted by the coarser
 * granularity. Mirrors the CLI `warnings` display (B4 slice 4).
 */
export function isWarningMunicipalityReason(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" &&
    value.length <= 200 && !/[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u.test(value);
}

function municipalityUnknownLine(
  reason: string,
  locale: WarningLocale,
): string {
  if (locale === "en") {
    return (
      "Note: municipality-level warnings/advisories are unknown " +
      "(the bulletin carried no usable municipality block). " +
      "Forecast-area results are not a substitute; this does not " +
      "mean there are no municipality-level warnings."
    );
  }
  if (locale === "easy") {
    return (
      "※市や町ごとの警報・注意報は分かりません。" +
      "広い地域（予報区）の結果で代わりにはしません。" +
      "警報・注意報がないという意味ではありません。"
    );
  }
  return (
    `※市町村単位の警報・注意報は不明です（${reason}）。` +
    "予報区単位の結果で代用していません。" +
    "市町村単位で警報・注意報がないことを意味しません。"
  );
}

/** Text written to a notification; place names have their existing stricter contract. */
export function isValidNotificationText(event: Partial<WatchEvent>): boolean {
  return typeof event.title === "string" && !hasDisallowedTextControl(event.title) &&
    typeof event.body === "string" && !hasDisallowedTextControl(event.body) &&
    (event.occurredAt === undefined ||
      (typeof event.occurredAt === "string" && !hasDisallowedTextControl(event.occurredAt))) &&
    (event.places === undefined || (Array.isArray(event.places) && event.places.length > 0 &&
      Array.from(event.places).every(
        (name) => typeof name === "string" && name.trim() !== "" && !CONTROL_CHARS.test(name),
      )));
}

/**
 * Format one event as title, body, head (title + body) and tail
 * (places, time, source attribution, retrieved-at, disclaimer).
 * Sinks with a length limit truncate the body only, so the title
 * (with its 【重大】 prefix) and attribution are never cut off.
 * `placesLimit` caps the joined place names (他N件 summary) for
 * such sinks; without it every place name is listed.
 */
function formatEventMessageParts(
  event: WatchEvent,
  placesLimit?: number,
): {
  title: string;
  body: string;
  head: string;
  tail: string;
} {
  // No Result channel: a malformed event / unknown locale would crash
  // on the label lookup or emit an unattributed message, so reject
  // loudly instead. Events built by pollOnce/parseState always pass.
  if (
    typeof event !== "object" || event === null ||
    !isValidNotificationText(event) || !isValidAttribution(event.source)
  ) {
    throw new TypeError(
      "event must have title, body and source {name, url, retrievedAt} " +
        "with non-empty name/url and a valid retrievedAt date",
    );
  }
  const locale = event.locale ?? "ja";
  if (locale !== "ja" && locale !== "easy" && locale !== "en") {
    throw new TypeError(`event.locale must be one of ja | easy | en, got ${String(locale)}`);
  }
  if (event.urgency !== undefined && !isNotificationUrgency(event.urgency)) {
    throw new TypeError(
      `event.urgency must be one of quiet | normal | critical, got ${String(event.urgency)}`,
    );
  }
  if (
    event.municipalityUnknown !== undefined &&
    (event.kind !== "warning-new" && event.kind !== "warning-cleared" ||
      !isWarningMunicipalityReason(event.municipalityUnknown))
  ) {
    throw new TypeError(
      "event.municipalityUnknown must be a non-empty reason string " +
        "on warning events when present",
    );
  }
  const labels = {
    ja: { time: "発表・発生時刻", source: "出典", retrieved: "取得時刻", places: "登録地点" },
    easy: { time: "知らせの時刻", source: "出どころ", retrieved: "取った時刻", places: "登録した場所" },
    en: { time: "Announced/occurred", source: "Source", retrieved: "Retrieved", places: "Registered places" },
  }[locale];
  const title =
    event.urgency === "critical"
      ? criticalPrefix(locale) + event.title
      : event.title;
  const tail: string[] = [];
  if (event.places?.length) {
    const names =
      placesLimit === undefined
        ? event.places.join(locale === "en" ? ", " : "・")
        : summarizePlaces(event.places, locale, placesLimit);
    tail.push(`${labels.places}: ${names}`);
  }
  if (event.occurredAt) {
    const timeLabel = event.kind !== "warning-cleared" ? labels.time : {
      ja: "元の警報・注意報の発表時刻",
      easy: "もとの警報・注意報を出した時刻",
      en: "Original warning/advisory announcement",
    }[locale];
    tail.push(`${timeLabel}: ${event.occurredAt}`);
  }
  tail.push(`${labels.source}: ${event.source.name} ${event.source.url}`);
  tail.push(`${labels.retrieved}: ${event.source.retrievedAt}`);
  // Bulletin age / partial-bulletin notes ride in the tail, which
  // length-limited sinks never truncate: a notice from an old or
  // municipality-less bulletin must not lose exactly the lines
  // that keep it from reading as a current all-clear.
  if (event.kind === "warning-new" || event.kind === "warning-cleared") {
    tail.push(warningBulletinAgeLine(event, locale));
    if (event.municipalityUnknown !== undefined) {
      tail.push(municipalityUnknownLine(event.municipalityUnknown, locale));
    }
  }
  tail.push(
    locale === "ja" ? SHORT_DISCLAIMER : LOCALIZED_WARNINGS_DISCLAIMER[locale],
  );
  return {
    title,
    body: event.body,
    head: [title, event.body].join("\n"),
    tail: tail.join("\n"),
  };
}

/** Format one event as a plain-text notification message. */
export function formatEventMessage(event: WatchEvent): string {
  const { head, tail } = formatEventMessageParts(event);
  return `${head}\n${tail}`;
}

export type SinkResult =
  | { ok: true; skipped?: "below-min-urgency" }
  // A deferred result means nothing was sent; the outbox keeps it
  // without charging an attempt. Test notifications still fail.
  | { ok: false; error: string; deferred?: true };

/** Upper bound for a sink destinationId (built-ins use 64-char sha256 hex). */
export const MAX_SINK_DESTINATION_ID_LENGTH = 128;

const DESTINATION_ID_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u;

/**
 * A destinationId must be a non-empty, control-char-free string within
 * the length cap. Anything else is malformed and rejected fail-closed:
 * a corrupt identity must never silently degrade retry matching to
 * name-only.
 */
export function isValidSinkDestinationId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SINK_DESTINATION_ID_LENGTH &&
    !DESTINATION_ID_CONTROL_CHARS.test(value)
  );
}

/** With validated sinks, use the same pair as pending retry resolution. */
export function hasDuplicateSinkIdentity(sinks: NotificationSink[]): boolean {
  const destinationsByName = new Map<string, Set<string | undefined>>();
  for (const { name, destinationId } of sinks) {
    const known = destinationsByName.get(name);
    if (known?.has(destinationId)) return true;
    if (known) known.add(destinationId);
    else destinationsByName.set(name, new Set([destinationId]));
  }
  return false;
}

/** Opaque destination identity: sha256 hex of a canonical target string. */
function destinationIdFor(canonical: string): string {
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Destination identity for a URL target. The fragment is dropped (it is
 * never sent to the server, so it is not part of the destination);
 * everything else, including any query, distinguishes destinations.
 * The raw URL itself is never stored or logged.
 */
function urlDestinationId(kind: string, url: URL): string {
  const canonical = new URL(url.toString());
  canonical.hash = "";
  return destinationIdFor(`${kind}\0${canonical.toString()}`);
}

export interface NotificationSink {
  /** Short sink name for logs, e.g. "stdout" / "ntfy" / "discord" / "macos". */
  name: string;
  /**
   * Opaque, stable, non-secret identity of the actual destination
   * (built-ins: sha256 hex of the canonical target; never the raw
   * webhook/topic URL). The pending outbox records it when queueing
   * and a retry is delivered only to a same-name sink whose
   * destinationId matches, so changing the webhook URL / topic under
   * the same sink name cannot redirect old queued notifications to
   * the new destination. Custom sinks may omit it; their queued
   * entries then keep legacy name-only matching (see pollOnce).
   */
  destinationId?: string;
  /** Minimum urgency this sink accepts, when filtered (withMinUrgency). */
  minUrgency?: NotificationUrgency;
  send(event: WatchEvent): Promise<SinkResult>;
}

/**
 * Wrap a sink so it only receives events at or above `minUrgency`
 * (e.g. Discord takes "normal" and above, stdout keeps everything).
 * A skipped event resolves { ok: true, skipped: "below-min-urgency" }:
 * filtering is the operator's explicit choice, so it is neither a
 * failure nor queued for retry — but it is reported as skipped, never
 * as delivered, so test notifications and logs stay honest.
 *
 * Fail-closed edges: an event with an invalid urgency is an error
 * (never silently dropped or delivered), and a legacy event without
 * urgency is always delivered — its tier is unknown, and unknown must
 * not be silenced by a filter.
 */
export function withMinUrgency(
  sink: NotificationSink,
  minUrgency: NotificationUrgency,
): Result<NotificationSink> {
  if (
    typeof sink !== "object" || sink === null ||
    typeof sink.name !== "string" || sink.name.length === 0 ||
    typeof sink.send !== "function" ||
    (sink.destinationId !== undefined &&
      !isValidSinkDestinationId(sink.destinationId))
  ) {
    return err("invalid-input", "sink must have a name and a send function");
  }
  if (!isNotificationUrgency(minUrgency)) {
    return err(
      "invalid-input",
      `minUrgency must be one of quiet | normal | critical, got ${String(minUrgency)}`,
    );
  }
  return ok(
    {
      name: sink.name,
      // Preserve the destination identity: filtering by urgency must
      // not make queued retries unprovable (and therefore held).
      ...(sink.destinationId !== undefined
        ? { destinationId: sink.destinationId }
        : {}),
      minUrgency,
      async send(event) {
        if (event?.urgency !== undefined && !isNotificationUrgency(event.urgency)) {
          return sinkErr(
            `${sink.name} sink failed: event.urgency must be one of quiet | normal | critical, got ${String(event.urgency)}`,
          );
        }
        if (
          event?.urgency !== undefined &&
          URGENCY_RANK[event.urgency] < URGENCY_RANK[minUrgency]
        ) {
          return { ok: true, skipped: "below-min-urgency" };
        }
        return sink.send(event);
      },
    },
    { name: "", url: "", retrievedAt: new Date().toISOString() },
  );
}

function sinkOk(): SinkResult {
  return { ok: true };
}

function sinkErr(error: string): SinkResult {
  return { ok: false, error };
}

/** stdout sink (the default): prints the formatted message. */
export function createStdoutSink(
  write: (line: string) => void = (line) => console.log(line),
): NotificationSink {
  if (typeof write !== "function") {
    throw new TypeError("write must be a function");
  }
  return {
    name: "stdout",
    destinationId: destinationIdFor("stdout"),
    async send(event) {
      // Sink failures are values, never throws (see module comment).
      try {
        write(formatEventMessage(event));
      } catch (e) {
        return sinkErr(`stdout sink failed: ${(e as Error)?.message ?? String(e)}`);
      }
      return sinkOk();
    },
  };
}

function parseHttpUrl(
  value: string,
  label: string,
): Result<URL> {
  if (typeof value !== "string" || value.length === 0) {
    return err("invalid-input", `${label} must be a non-empty string URL`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return err("invalid-input", `${label} is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return err("invalid-input", `${label} must be an http(s) URL`);
  }
  return ok(url, { name: "", url: "", retrievedAt: new Date().toISOString() });
}

export interface HttpSinkOptions {
  fetchFn?: FetchFn;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS). */
  timeoutMs?: number;
}

/** Validate sink options at creation, not on first send. */
function validateHttpSinkOptions(
  options: HttpSinkOptions,
): Result<HttpSinkOptions> {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return err("invalid-input", "sink options must be an object");
  }
  if (options.fetchFn !== undefined && typeof options.fetchFn !== "function") {
    return err("invalid-input", "fetchFn must be a function");
  }
  const timeout = resolveTimeoutMs(options.timeoutMs);
  if (!timeout.ok) return timeout;
  return ok(options, { name: "", url: "", retrievedAt: new Date().toISOString() });
}

// Read only an actual byte stream; Response.text() would buffer it
// before the cap could be checked. This includes injected fetches.
const MAX_SLACK_ACK_BYTES = 1024;

async function readSlackAck(res: Response, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted || !res.body || typeof res.body.getReader !== "function") return null;
  const reader = res.body.getReader();
  const bytes = new Uint8Array(MAX_SLACK_ACK_BYTES);
  let total = 0;
  let eof = false;
  let abortRead!: () => void;
  const aborted = new Promise<null>((resolve) => { abortRead = () => resolve(null); });
  signal.addEventListener("abort", abortRead, { once: true });
  const read = async (): Promise<string | null> => {
    for (;;) {
      if (signal.aborted) return null;
      const chunk = await reader.read();
      if (signal.aborted) return null;
      if (chunk.done) {
        eof = true;
        return new TextDecoder().decode(bytes.subarray(0, total));
      }
      if (!(chunk.value instanceof Uint8Array) || chunk.value.byteLength > MAX_SLACK_ACK_BYTES - total) {
        return null;
      }
      bytes.set(chunk.value, total);
      total += chunk.value.byteLength;
    }
  };
  try {
    return await Promise.race([read(), aborted]);
  } finally {
    signal.removeEventListener("abort", abortRead);
    // A producer might never settle its cancellation. Don't keep a
    // failed notification waiting on that producer.
    if (!eof) {
      try {
        void Promise.resolve(reader.cancel()).catch(() => {});
      } catch {
        // A cancel failure must not mask the ack result or skip
        // releasing the lock below.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // A malformed reader must not mask the ack result.
    }
  }
}

/**
 * Best-effort cancellation of a sink response body that will not be
 * read (every path except the Slack ack): releases the connection
 * promptly in a long-lived watcher instead of leaving an unread
 * stream to the garbage collector. Never throws.
 */
function cancelSinkBody(res: Response): void {
  try {
    void Promise.resolve(res.body?.cancel()).catch(() => undefined);
  } catch {
    // A malformed body object must not mask the delivery result.
  }
}

async function postToSink(
  label: string,
  url: URL,
  init: { headers: Record<string, string>; body: string },
  options: HttpSinkOptions,
  slackRateLimited?: (retryAfter: string | null) => void,
): Promise<SinkResult> {
  const timeout = resolveTimeoutMs(options.timeoutMs);
  if (!timeout.ok) return sinkErr(timeout.error.message);
  const fetchFn = options.fetchFn ?? fetch;
  let signal: AbortSignal | undefined;
  let res: Response;
  try {
    signal = AbortSignal.timeout(timeout.data);
    res = await fetchFn(url.toString(), {
      method: "POST",
      headers: { "user-agent": USER_AGENT, ...init.headers },
      body: init.body,
      // Never follow redirects: the target URL is a credential and
      // the body can carry registered-place names. A 307/308 would
      // re-POST both to the redirect target, and a 200 there would
      // report delivery the intended destination never received
      // (so the alert would not be retried). "manual" (not "error")
      // so a 3xx is detected below and reported as what it is,
      // instead of an opaque fetch failure the operator cannot act
      // on: they must configure the final, non-redirecting URL.
      redirect: "manual",
      signal,
    });
  } catch (e) {
    // Deliberately neither the URL nor the exception message: the
    // target URL is a credential, and some fetch implementations /
    // proxies embed the full request URL in their error message.
    // This error is logged and persisted as the pending entry's
    // lastError, so echoing the message would store the secret in
    // the state file. Only a whitelisted timeout classification is
    // kept, so operators can still tell a timeout from other
    // network failures.
    const name = (e as Error)?.name;
    return sinkErr(
      signal?.aborted || name === "TimeoutError"
        ? `${label} request failed: timeout`
        : `${label} request failed`,
    );
  }
  // Snapshot the response metadata once, before deciding delivery.
  // A contradictory or unreadable ok/status pair (e.g. ok=true with
  // status 500 from an injected fetch) must never count as delivered:
  // that would drop the alert instead of retrying it. Lightweight
  // injected responses may omit redirected/type.
  let meta: { ok: boolean; status: number; redirected: boolean; type: Response["type"] | undefined } | undefined;
  if (typeof res === "object" && res !== null) {
    try {
      const { ok, status, redirected, type } = res as Partial<Response>;
      if (
        typeof ok === "boolean" &&
        typeof status === "number" &&
        Number.isInteger(status) &&
        // Fetch's network/opaque response uses 0 with ok=false.
        (status === 0 || (status >= 100 && status <= 599)) &&
        ok === (status >= 200 && status < 300) &&
        (redirected === undefined || typeof redirected === "boolean") &&
        // Only the unobservable Fetch response types use status 0.
        // Otherwise a bogus type could confirm delivery or set a cooldown.
        (type === undefined ||
          (status === 0
            ? type === "error" || type === "opaque" || type === "opaqueredirect"
            : type === "basic" || type === "cors" || type === "default"))
      ) {
        meta = { ok, status, redirected: redirected ?? false, type };
      }
    } catch {
      meta = undefined;
    }
  }
  if (!meta) {
    if (typeof res === "object" && res !== null) cancelSinkBody(res);
    return sinkErr(`${label} request failed: fetch returned a malformed response`);
  }
  if (
    meta.type === "opaqueredirect" ||
    meta.redirected ||
    (meta.status >= 300 && meta.status < 400)
  ) {
    cancelSinkBody(res);
    // Deliberately no URL here: the target URL is a credential.
    return sinkErr(
      `${label} request failed: HTTP ${meta.status} redirect refused; ` +
        "specify the final URL that does not redirect" +
        "（リダイレクトしない最終URLを指定してください）",
    );
  }
  if (slackRateLimited && meta.status === 429) {
    // A malformed headers object must not turn the rate-limit
    // refusal into a throw (which would lose the deferral and spend
    // an outbox attempt): unreadable Retry-After uses the bounded
    // fallback, exactly like a missing or invalid one.
    let retryAfter: string | null = null;
    try {
      const value: unknown = res.headers?.get?.("Retry-After");
      retryAfter = typeof value === "string" ? value : null;
    } catch {
      retryAfter = null;
    }
    slackRateLimited(retryAfter);
    cancelSinkBody(res);
    return sinkErr("Slack webhook request failed: HTTP 429 (rate limited)");
  }
  if (!meta.ok) {
    cancelSinkBody(res);
    return sinkErr(`${label} request failed: HTTP ${meta.status}`);
  }
  if (slackRateLimited) {
    // Only a 200 ack body is read (readSlackAck cancels its stream
    // when it does not reach EOF); any other status body is unread.
    if (meta.status !== 200) cancelSinkBody(res);
    try {
      const ack = meta.status === 200 ? await readSlackAck(res, signal) : null;
      if (signal.aborted) return sinkErr(`${label} request failed: timeout`);
      if (ack === null || ack.trim() !== "ok") {
        return sinkErr(`${label} request failed: delivery not acknowledged`);
      }
    } catch {
      return sinkErr(signal.aborted
        ? `${label} request failed: timeout`
        : `${label} request failed: delivery not acknowledged`);
    }
  } else {
    cancelSinkBody(res);
  }
  return sinkOk();
}

/**
 * ntfy sink: POSTs the message as plain text to a topic URL such as
 * https://ntfy.sh/<topic> (or a self-hosted equivalent). The topic
 * name acts as a shared secret — pass it via CLI arg / env only.
 */
export function createNtfySink(
  topicUrl: string,
  options: HttpSinkOptions = {},
): Result<NotificationSink> {
  const parsed = parseHttpUrl(topicUrl, "ntfy topic URL");
  if (!parsed.ok) return parsed;
  const validOptions = validateHttpSinkOptions(options);
  if (!validOptions.ok) return validOptions;
  const url = parsed.data;
  return ok(
    {
      name: "ntfy",
      destinationId: urlDestinationId("ntfy", url),
      async send(event) {
        if (
          event?.urgency !== undefined &&
          !isNotificationUrgency(event.urgency)
        ) {
          return sinkErr(
            `ntfy sink failed: event.urgency must be one of quiet | normal | critical, got ${String(event.urgency)}`,
          );
        }
        // ntfy priority (docs.ntfy.sh publish API): 1=min, 2=low
        // (no sound/vibration), 3=default, 4=high (sound + pop-over),
        // 5=max/urgent. quiet=2, normal=4, critical=5. Tags render
        // as emoji on the client. Legacy events without urgency keep
        // the previous expression: no priority header (server
        // default) and the warning tag.
        const expression: Record<
          NotificationUrgency,
          { priority: string; tags: string }
        > = {
          quiet: { priority: "2", tags: "information_source" },
          normal: { priority: "4", tags: "warning" },
          critical: { priority: "5", tags: "rotating_light" },
        };
        const headers: Record<string, string> = {
          "content-type": "text/plain; charset=utf-8",
          // ASCII only: HTTP headers cannot carry the Japanese title.
          title: "safety-kit-jp",
          tags: "warning",
        };
        if (event.urgency !== undefined) {
          headers.priority = expression[event.urgency].priority;
          headers.tags = expression[event.urgency].tags;
        }
        let body: string;
        try {
          body = formatEventMessage(event);
        } catch (e) {
          return sinkErr(
            `ntfy sink failed: ${(e as Error)?.message ?? String(e)}`,
          );
        }
        return postToSink("ntfy", url, { headers, body }, options);
      },
    },
    { name: "", url: "", retrievedAt: new Date().toISOString() },
  );
}

/** Discord message content limit. */
export const DISCORD_CONTENT_LIMIT = 2000;

/**
 * Discord sink: POSTs { content } to a channel webhook URL.
 * The webhook URL is a credential — pass it via CLI arg / env only.
 */
export function createDiscordSink(
  webhookUrl: string,
  options: HttpSinkOptions = {},
): Result<NotificationSink> {
  const parsed = parseHttpUrl(webhookUrl, "Discord webhook URL");
  if (!parsed.ok) return parsed;
  const validOptions = validateHttpSinkOptions(options);
  if (!validOptions.ok) return validOptions;
  const url = parsed.data;
  return ok(
    {
      name: "discord",
      destinationId: urlDestinationId("discord", url),
      async send(event) {
        // Sink failures are values, never throws (see module comment):
        // a malformed event must not crash the loop via this sink.
        let parts: ReturnType<typeof formatEventMessageParts>;
        try {
          parts = formatEventMessageParts(event);
        } catch (e) {
          return sinkErr(
            `Discord sink failed: ${(e as Error)?.message ?? String(e)}`,
          );
        }
        const marker = "…（本文を省略）";
        let content: string;
        if (parts.head.length + 1 + parts.tail.length <= DISCORD_CONTENT_LIMIT) {
          content = `${parts.head}\n${parts.tail}`;
        } else {
          // Over the limit: first cap the registered-place names
          // （他N件 summary) so a long place list cannot bloat the
          // tail, then truncate the body only. The title (with its
          // 【重大】 prefix), source attribution, retrieved-at and
          // disclaimer are the minimum that must survive; if even
          // title + marker + tail (two newlines) cannot fit, fail
          // closed instead of sending a title-less or unattributed
          // alert, or one over the limit Discord would reject.
          const capped = formatEventMessageParts(event, DISCORD_PLACES_LIMIT);
          const minimum =
            capped.title.length + 1 + marker.length + 1 + capped.tail.length;
          if (minimum > DISCORD_CONTENT_LIMIT) {
            return sinkErr(
              "Discord sink failed: title and attribution tail exceed the " +
                `${DISCORD_CONTENT_LIMIT}-char content limit; ` +
                "not sending without title or attribution",
            );
          }
          // Room for a body excerpt between title and marker,
          // including its separating newline.
          const room = DISCORD_CONTENT_LIMIT - minimum - 1;
          if (room <= 0) {
            content = `${capped.title}\n${marker}\n${capped.tail}`;
          } else {
            let cut = capped.body.slice(0, room);
            // Do not split a surrogate pair at the cut.
            const last = cut.charCodeAt(cut.length - 1);
            if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
            content = cut
              ? `${capped.title}\n${cut}\n${marker}\n${capped.tail}`
              : `${capped.title}\n${marker}\n${capped.tail}`;
          }
        }
        return postToSink(
          "Discord webhook",
          url,
          {
            headers: { "content-type": "application/json" },
            // Never ping @everyone/@here/roles/users from warning
            // text: mentions are disabled at the API level, not just
            // by not writing them ourselves.
            body: JSON.stringify({
              content,
              allowed_mentions: { parse: [] },
            }),
          },
          options,
        );
      },
    },
    { name: "", url: "", retrievedAt: new Date().toISOString() },
  );
}

/** Slack recommends keeping top-level text below 4,000 characters. */
const SLACK_TEXT_LIMIT = 4000;

// Escape Slack's control characters before measuring length. In particular,
// external text like "<!channel>" cannot become an active Slack mention.
function escapeSlackText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Opt-in Slack Incoming Webhook delivery, restricted to Slack HTTPS hosts. */
export function createSlackSink(
  webhookUrl: string,
  options: HttpSinkOptions = {},
): Result<NotificationSink> {
  const parsed = parseHttpUrl(webhookUrl, "Slack webhook URL");
  if (!parsed.ok) return parsed;
  const url = parsed.data;
  if (
    url.protocol !== "https:" ||
    !["hooks.slack.com", "hooks.slack-gov.com"].includes(url.hostname) ||
    url.port || url.username || url.password || url.search || url.hash ||
    !/^\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(url.pathname)
  ) {
    return err("invalid-input", "Slack webhook URL must be an official HTTPS Incoming Webhook URL");
  }
  const validOptions = validateHttpSinkOptions(options);
  if (!validOptions.ok) return validOptions;
  let retryNotBefore = 0;
  return ok(
    {
      name: "slack",
      destinationId: urlDestinationId("slack", url),
      async send(event) {
        if (Date.now() < retryNotBefore) {
          return {
            ok: false,
            deferred: true,
            error: "Slack webhook delivery deferred by rate limit",
          };
        }
        let text: string;
        try {
          text = escapeSlackText(formatEventMessage(event));
          if (text.length > SLACK_TEXT_LIMIT) {
            const parts = formatEventMessageParts(event, DISCORD_PLACES_LIMIT);
            const marker = "…（本文を省略）";
            const title = escapeSlackText(parts.title);
            const tail = escapeSlackText(parts.tail);
            const minimum = title.length + marker.length + tail.length + 2;
            if (minimum > SLACK_TEXT_LIMIT) {
              return sinkErr("Slack sink failed: not sending without title or attribution");
            }
            const room = SLACK_TEXT_LIMIT - minimum - 1;
            let excerpt = "";
            for (const char of parts.body) {
              const escaped = escapeSlackText(char);
              if (excerpt.length + escaped.length > room) break;
              excerpt += escaped;
            }
            text = excerpt ? `${title}\n${excerpt}\n${marker}\n${tail}` : `${title}\n${marker}\n${tail}`;
          }
        } catch {
          return sinkErr("Slack sink failed: invalid notification event");
        }
        return postToSink(
          "Slack webhook",
          url,
          {
            headers: { "content-type": "application/json" },
            // Omit link_names; disable mrkdwn and all link previews.
            body: JSON.stringify({ text, mrkdwn: false, unfurl_links: false, unfurl_media: false }),
          },
          options,
          (retryAfter) => {
            const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : NaN;
            // An unexpected header still needs a quiet period. Track this
            // only on this sink instance, never in logs or persistent state.
            const now = Date.now();
            const next = now + Math.max(1, seconds) * 1000;
            retryNotBefore = Number.isSafeInteger(next) ? next : now + 60_000;
          },
        );
      },
    },
    { name: "", url: "", retrievedAt: new Date().toISOString() },
  );
}

/** Runs an external command; resolves with its exit code. Injectable for tests. */
export type CommandRunner = (
  command: string,
  args: string[],
) => Promise<{ code: number | null; stderr: string }>;

/** Retained stderr cap for the default command runner (diagnostics only). */
export const MAX_COMMAND_STDERR_BYTES = 4096;
/** Default per-command timeout; a hung helper must not stall a cycle. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;

/**
 * Default CommandRunner: bounded stderr retention and a timeout.
 * Keep only the first MAX_COMMAND_STDERR_BYTES of stderr (not content
 * redaction). On timeout request SIGKILL for the immediate child and
 * return code null without waiting for exit or descendant cleanup.
 */
export function runCommandBounded(
  command: string,
  args: string[],
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    const stderrBytes = Buffer.allocUnsafe(MAX_COMMAND_STDERR_BYTES);
    let retained = 0;
    let truncated = false;
    let settled = false;
    const finish = (code: number | null, stderr: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null, `command timed out after ${timeoutMs} ms`);
    }, timeoutMs);
    child.stderr.on("data", (chunk: Buffer) => {
      if (retained >= MAX_COMMAND_STDERR_BYTES) {
        truncated = true;
        return;
      }
      const keep = chunk.subarray(0, MAX_COMMAND_STDERR_BYTES - retained);
      if (keep.length < chunk.length) truncated = true;
      stderrBytes.set(keep, retained);
      retained += keep.length;
    });
    child.on("error", (e) => finish(null, e.message));
    child.on("close", (code) => {
      const stderr = stderrBytes.toString("utf8", 0, retained) +
        (truncated ? "\n[stderr truncated]" : "");
      finish(code, stderr);
    });
  });
}

const defaultRunner: CommandRunner = (command, args) =>
  runCommandBounded(command, args);

/**
 * macOS notification sink via osascript. Only use when explicitly
 * selected; on non-macOS hosts osascript is missing and send() fails
 * closed with an error value instead of throwing.
 *
 * Title/body are passed as argv (never interpolated into the script),
 * so warning text cannot inject AppleScript.
 */
export function createMacOsSink(
  runner: CommandRunner = defaultRunner,
): NotificationSink {
  if (typeof runner !== "function") {
    throw new TypeError("runner must be a function");
  }
  return {
    name: "macos",
    destinationId: destinationIdFor("macos"),
    async send(event) {
      if (
        event?.urgency !== undefined &&
        !isNotificationUrgency(event.urgency)
      ) {
        return sinkErr(
          `macOS notification failed: event.urgency must be one of quiet | normal | critical, got ${String(event.urgency)}`,
        );
      }
      // Sound clause is a fixed literal chosen by urgency (quiet and
      // legacy no-urgency events stay silent, as before); title/body
      // still travel as argv, never interpolated into the script.
      const soundClause =
        event.urgency === "critical"
          ? ' sound name "Sosumi"'
          : event.urgency === "normal"
            ? ' sound name "Glass"'
            : "";
      const script =
        "on run argv\n" +
        `display notification (item 2 of argv) with title (item 1 of argv)${soundClause}\n` +
        "end run";
      // Same head/tail contract as every other sink: the macOS
      // body carries places, announced/retrieved times, source
      // attribution, bulletin age / municipality-unknown notes
      // and the disclaimer, not just the event body -- a bare
      // "解除" banner with no times could read as a current
      // all-clear from an old or partial bulletin. A malformed
      // event fails closed as a value, like the other sinks.
      let title: string;
      let body: string;
      try {
        const parts = formatEventMessageParts(event);
        title = parts.title;
        const partial = event.municipalityUnknown !== undefined
          ? event.locale === "en"
            ? "Municipality-level status unknown."
            : event.locale === "easy"
              ? "市や町ごとの警報・注意報は分かりません。"
              : "市町村単位は不明です。"
          : undefined;
        body = [partial, parts.body, parts.tail]
          .filter((line) => line !== undefined).join("\n");
      } catch (e) {
        return sinkErr(
          `macOS notification failed: ${(e as Error)?.message ?? String(e)}`,
        );
      }
      let code: number | null;
      let stderr: string;
      try {
        const result = await runner("osascript", ["-e", script, title, body]);
        if (typeof result !== "object" || result === null) {
          return sinkErr("macOS notification failed: runner returned a malformed result");
        }
        ({ code, stderr } = result);
      } catch {
        return sinkErr("macOS notification failed: runner failed");
      }
      if ((code !== null && !Number.isInteger(code)) || typeof stderr !== "string") {
        return sinkErr("macOS notification failed: runner returned a malformed result");
      }
      if (code !== 0) {
        // Bound the echoed detail: sink errors are logged and stored
        // as lastError in the state file, so an injected runner (or a
        // verbose helper) must not grow them without limit.
        const trimmed = stderr.trim();
        const detail = trimmed.length > 512
          ? trimmed.slice(0, 512) + "…[truncated]"
          : trimmed;
        return sinkErr(
          `macOS notification failed: osascript exited with ${code}` +
            (detail ? `: ${detail}` : ""),
        );
      }
      return sinkOk();
    },
  };
}

export interface TestNotificationResult {
  /** Names of sinks that accepted the test notification. */
  sent: string[];
  /**
   * Names of sinks that skipped it via their minUrgency filter (the
   * test event is "quiet"). A skipped sink was NOT verified — its
   * destination may still be misconfigured — so it is reported
   * separately from `sent`, never counted as delivered.
   */
  skipped: string[];
  /** Per-sink failures; other sinks are still tried. */
  failures: { sink: string; error: string }[];
}

/**
 * Send one clearly-labelled test notification to every sink, so an
 * operator can verify ntfy/Discord/macOS configuration before relying
 * on it. This does not poll, diff, or touch watcher state, and the
 * message states it is not a real warning/quake. Sink failures are
 * collected per sink (a throwing sink counts as a failure) instead of
 * stopping the remaining sinks.
 */
export async function sendTestNotification(
  sinks: NotificationSink[],
  options: { now?: Date; locale?: WarningLocale } = {},
): Promise<Result<TestNotificationResult>> {
  if (!Array.isArray(sinks) || sinks.length === 0) {
    return err("invalid-input", "sinks must be a non-empty array");
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return err("invalid-input", "options must be an object");
  }
  for (const [i, sink] of sinks.entries()) {
    if (
      typeof sink !== "object" || sink === null ||
      typeof sink.name !== "string" || sink.name.length === 0 ||
      typeof sink.send !== "function" ||
      (sink.destinationId !== undefined &&
        !isValidSinkDestinationId(sink.destinationId))
    ) {
      return err("invalid-input", `sinks[${i}] must have a name and a send function`);
    }
    if (sink.minUrgency !== undefined && !isNotificationUrgency(sink.minUrgency)) {
      return err("invalid-input", `sinks[${i}].minUrgency must be a valid notification urgency`);
    }
  }
  if (hasDuplicateSinkIdentity(sinks)) {
    return err("invalid-input", "sinks must not contain duplicate name/destinationId identities");
  }
  const locale = options.locale ?? "ja";
  if (locale !== "ja" && locale !== "easy" && locale !== "en") {
    return err("invalid-input", `locale must be one of ja | easy | en, got ${String(locale)}`);
  }
  const now = options.now ?? new Date();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return err("invalid-input", "now must be a valid Date");
  }
  const texts = {
    ja: {
      title: "【テスト通知】safety-kit-jp watcher",
      body: "これは通知先設定の確認用テスト通知です。実際の警報・地震ではありません。",
    },
    easy: {
      title: "【テストのお知らせ】safety-kit-jp watcher",
      body: "これは、知らせが届くか確かめるためのテストです。本当の警報や地震ではありません。",
    },
    en: {
      title: "[Test notification] safety-kit-jp watcher",
      body: "This is a test to verify your notification destination. It is not a real warning or earthquake.",
    },
  }[locale];
  const event: WatchEvent = {
    kind: "test",
    key: `test|${now.toISOString()}`,
    title: texts.title,
    body: texts.body,
    source: {
      name: "safety-kit-jp watcher（テスト通知）",
      url: "https://github.com/git-ksk/safety-kit-jp",
      retrievedAt: now.toISOString(),
    },
    occurredAt: now.toISOString(),
    locale,
    // A configuration check must never ring like a real alert.
    urgency: "quiet",
  };
  const sent: string[] = [];
  const skipped: string[] = [];
  const failures: { sink: string; error: string }[] = [];
  for (const sink of sinks) {
    try {
      const res = await sink.send(event);
      if (res?.ok && res.skipped === "below-min-urgency") skipped.push(sink.name);
      else if (res?.ok) sent.push(sink.name);
      else failures.push({ sink: sink.name, error: res?.error ?? "sink returned no result" });
    } catch (e) {
      failures.push({ sink: sink.name, error: (e as Error)?.message ?? String(e) });
    }
  }
  return ok({ sent, skipped, failures }, event.source);
}
