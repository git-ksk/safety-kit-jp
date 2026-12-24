import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseQuakes } from "../../core/dist/quakes.js";
import { parseWarningBulletin } from "../../core/dist/warnings.js";
import { getWarnings, getTsunami, getTyphoons } from "@safety-kit-jp/core";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDiscordSink,
  createSlackSink,
  createMacOsSink,
  createNtfySink,
  createStdoutSink,
  DEFAULT_QUAKE_LIMIT,
  isNotificationUrgency,
  URGENCY_RANK,
  diffState,
  formatEventMessage,
  loadStateFile,
  MAX_PENDING_ATTEMPTS,
  MAX_PENDING_ERROR_CHARS,
  MAX_PENDING_NOTIFICATIONS,
  normalizeWatchConfig,
  parseRegisteredPlace,
  parseState,
  pollOnce as pollOnceRaw,
  quakeKey,
  resolveIntervalSec,
  saveStateFile,
  sendTestNotification,
  serializeState,
  snapshotState,
  TYPHOON_POLL_INTERVAL_SEC,
  watchLoop as watchLoopRaw,
  warningKey,
  withMinUrgency,
} from "../dist/index.js";
// Internal helpers, not part of the public API.
import {
  DISCORD_CONTENT_LIMIT,
  MAX_COMMAND_STDERR_BYTES,
  SHORT_DISCLAIMER,
  isValidAttribution,
  runCommandBounded,
} from "../dist/sinks.js";

// All tests are offline: fetchers and sink fetches are injected mocks.

const warnSource = {
  name: "気象庁",
  url: "https://example.invalid/bulletin.xml",
  retrievedAt: "2026-12-09T00:00:00.000Z",
  publishedAt: "2026-12-09T00:00:00+09:00",
};
const quakeSource = {
  name: "P2P地震情報",
  url: "https://api.p2pquake.net/v2/jma/quake?limit=10",
  retrievedAt: "2026-12-09T00:00:00.000Z",
};
const sources = { warnings: warnSource, quakes: quakeSource };
const tsunamiSource = {
  name: "気象庁",
  url: "https://example.invalid/VTSE41.xml",
  retrievedAt: "2026-12-09T00:05:00.000Z",
  publishedAt: "2026-12-09T00:03:00+09:00",
};
const noTsunamiData = {
  state: "no-bulletin-in-feed",
  skippedNonOperational: 0,
  feedCoverage: { entriesChecked: 10 },
};
const okTsunami = (data = noTsunamiData) => async () => ({
  ok: true,
  data,
  source: tsunamiSource,
});
const noTyphoonsData = {
  state: "no-bulletin-in-feed",
  typhoons: [],
  activeCount: 0,
  endedCount: 0,
  cancelledCount: 0,
  staleBulletins: [],
  skippedNonOperational: 0,
  feedCoverage: { entriesChecked: 10, bulletinsFetched: 0, uncheckedSlots: [] },
};
const okTyphoons = (data = noTyphoonsData) => async () => ({
  ok: true,
  data,
  source: {
    name: "気象庁",
    url: "https://example.invalid/extra_l.xml",
    retrievedAt: "2026-12-09T00:05:00.000Z",
  },
});
const noRainData = {
  state: "no-supported-bulletin-in-feed",
  bulletins: [],
  matchingEntries: 0,
  fetched: 0,
  uncheckedEntries: 0,
  legacyBulletins: [],
  legacyMatchingEntries: 0,
  legacyFetched: 0,
  uncheckedLegacyEntries: 0,
  unsupportedLegacyEntries: 0,
  crossGenerationIdentity: { state: "one-or-both-formats-unobserved" },
  interpretation:
    "確認できた随時長期フィードの発表・訂正・取消を表示します。未掲載・取消は安全や降雨の終了を意味しません。",
};
const okShortHeavyRain = (data = noRainData) => async () => ({
  ok: true,
  data,
  source: {
    name: "気象庁防災情報XML（加工）",
    url: "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml",
    retrievedAt: "2026-12-09T00:05:00.000Z",
  },
});
const noVolcanoData = {
  state: "no-bulletin-in-feed",
  feedEntriesChecked: 10,
  matchingDocuments: 0,
  documentsFetched: 0,
  nonOperationalSkipped: 0,
  truncated: false,
  interpretation:
    "最近の配信履歴の一部です。電文未掲載・未取得は現在の警報の有無や安全を示しません。",
  bulletins: [],
};
const okVolcano = (data = noVolcanoData) => async () => ({
  ok: true,
  data,
  source: {
    name: "気象庁",
    url: "https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml",
    retrievedAt: "2026-12-09T00:05:00.000Z",
  },
});
// Stub the operational tsunami/typhoon sources. Historical fixtures
// also inject explicit no-bulletin WX-O diagnostics by default;
// tests of the production defaults call pollOnceRaw/watchLoopRaw.
const pollOnce = (options) =>
  pollOnceRaw({
    fetchTsunami: okTsunami(),
    fetchTyphoons: okTyphoons(),
    fetchShortHeavyRain: okShortHeavyRain(),
    fetchVolcano: okVolcano(),
    ...options,
  });
const watchLoop = (options) =>
  watchLoopRaw({
    fetchTsunami: okTsunami(),
    fetchTyphoons: okTyphoons(),
    fetchShortHeavyRain: okShortHeavyRain(),
    fetchVolcano: okVolcano(),
    ...options,
  });

const heavyRain = {
  kindName: "大雨警報",
  kindCode: "03",
  status: "発表",
  areaName: "神奈川県",
  areaCode: "140000",
  announcedAt: "2026-12-09T00:00:00+09:00",
};
const strongWind = {
  kindName: "強風注意報",
  kindCode: "15",
  status: "継続",
  areaName: "神奈川県",
  areaCode: "140000",
};
const quake1 = {
  time: "2026-12-09 00:01:00",
  hypocenterName: "神奈川県東部",
  magnitude: 4.2,
  depthKm: 30,
  lat: 35.4,
  lon: 139.6,
  maxScale: 30,
  maxScaleLabel: "震度3",
  tsunami: "None",
};
const quake2 = { ...quake1, time: "2026-12-09 01:02:00", maxScale: 40, maxScaleLabel: "震度4" };

test("diff: first run is a silent baseline unless notifyInitial", () => {
  assert.deepEqual(diffState(null, [heavyRain], [quake1], sources), []);
  const events = diffState(null, [heavyRain], [quake1], sources, {
    notifyInitial: true,
  });
  assert.deepEqual(events.map((e) => e.kind), ["warning-new", "quake-new"]);
});

test("diff: new warning, cleared warning, new quake, no change", () => {
  const prev = snapshotState([heavyRain], [quake1]);

  // No change (status 発表 -> 継続 is not a new event).
  const continued = { ...heavyRain, status: "継続" };
  assert.deepEqual(diffState(prev, [continued], [quake1], sources), []);

  // New warning appears alongside the existing one.
  let events = diffState(prev, [heavyRain, strongWind], [quake1], sources);
  assert.deepEqual(events.map((e) => e.kind), ["warning-new"]);
  assert.match(events[0].title, /強風注意報/);

  // Warning clears.
  events = diffState(prev, [], [quake1], sources);
  assert.deepEqual(events.map((e) => e.kind), ["warning-cleared"]);
  assert.match(events[0].title, /解除/);
  assert.match(events[0].title, /大雨警報/);

  // New quake plus a severity-upgrade revision of the known quake
  // （震度3 -> 震度4): both notify; the revision is marked 続報.
  const revised = { ...quake1, magnitude: 4.4, maxScale: 40, maxScaleLabel: "震度4" };
  events = diffState(prev, [heavyRain], [quake2, revised], sources);
  assert.deepEqual(events.map((e) => e.kind), ["quake-new", "quake-new"]);
  assert.match(events[0].title, /震度4/);
  assert.match(events[1].title, /続報・引き上げ/);
});

test("quake metadata does not rebaseline persisted physical keys, replay old alerts, or hide a new one", async () => {
  const historical = { ...quake1, maxScale: 45, maxScaleLabel: "震度5弱", tsunami: "Warning" };
  const oldKey = `${historical.time}|${historical.hypocenterName}|${historical.lat}|${historical.lon}`;
  const legacy = parseState(JSON.stringify({
    version: 1, updatedAt: "2026-12-09T00:00:00.000Z",
    config: {}, warnings: {}, quakes: [oldKey],
  }));
  assert.equal(legacy.ok, true);
  const newReport = { ...historical, time: "2026/12/09 09:01:00", hypocenterName: "相模湾", lat: 35.1,
    issueType: "DetailScale", issuedAt: "2026/12/09 09:02:00" };
  const oldReportWithMetadata = { ...historical, issueType: "DetailScale", issuedAt: undefined };
  const sent = [];
  const run = (prev, fetchQuakes) => pollOnce({
    prev, fetchQuakes, quakeLimit: 2, fetchWarnings: okWarnings([]),
    sinks: [createStdoutSink((line) => sent.push(line))], log: () => {},
  });
  const failed = await run(legacy.data, async () => ({
    ok: false, error: { kind: "network", message: "unavailable" },
  }));
  assert.equal(failed.status, "partial");
  assert.deepEqual(failed.nextState.quakes, [oldKey]);
  const empty = await run(failed.nextState, okQuakes([]));
  assert.deepEqual(empty.nextState.quakes, [oldKey]);
  const recovered = await run(empty.nextState, okQuakes([newReport, oldReportWithMetadata]));
  assert.equal(recovered.quakeWindowGap, false);
  assert.equal(recovered.configChanged, false);
  assert.deepEqual(recovered.events.map(e => e.kind), ["quake-new"]);
  assert.equal(recovered.events[0].urgency, "critical");
  assert.match(recovered.events[0].body, /相模湾.*報告時点の国内津波区分: 津波予報あり/);
  assert.equal(sent.length, 1);
  assert.equal((await run(recovered.nextState, okQuakes([newReport, oldReportWithMetadata]))).events.length, 0);
});

test("state persistence round-trip and fail-closed parsing", async () => {
  const state = snapshotState([heavyRain, strongWind], [quake1, quake2]);
  const parsed = parseState(serializeState(state));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data, state);

  assert.equal(parseState("not json").ok, false);
  assert.equal(parseState('{"version":2}').ok, false);
  assert.equal(
    parseState('{"version":1,"updatedAt":"x","warnings":{"k":{"kindName":1}},"quakes":[]}').ok,
    false,
  );

  // The warning key and the entry identify the same entity.
  const badKey = JSON.parse(serializeState(state));
  badKey.warnings = { "wrong|key": Object.values(badKey.warnings)[0] };
  assert.equal(parseState(JSON.stringify(badKey)).ok, false);
  const legacy = JSON.parse(serializeState(state));
  const areaName = "神奈川県";
  const kindName = "大雨警報";
  legacy.warnings = {
    [areaName + "|" + kindName]: { kindName, areaName },
  };
  // Opaque historic identities and pre-enum severities remain readable.
  legacy.quakes = [
    "2026-12-09T00:00:00+09:00|相模湾\t沖|35|139",
    "2026-12-09T01:00:00+09:00|相模湾\t沖|35|139#rev:15,0",
  ];
  const parsedLegacy = parseState(JSON.stringify(legacy));
  assert.equal(parsedLegacy.ok, true);
  assert.deepEqual(parsedLegacy.data.quakes, legacy.quakes);

  const dir = await mkdtemp(join(tmpdir(), "skj-watcher-"));
  const path = join(dir, "nested", "state.json");
  // Missing file = first run, not an error.
  const missing = await loadStateFile(path);
  assert.equal(missing.ok, true);
  assert.equal(missing.data, null);

  assert.equal((await saveStateFile(path, state)).ok, true);
  const loaded = await loadStateFile(path);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.data, state);
  assert.match(await readFile(path, "utf8"), /大雨警報/);

  // Corrupt file must error, never silently reset to a baseline.
  await writeFile(path, "{broken", "utf8");
  assert.equal((await loadStateFile(path)).ok, false);
});

test("interval floor respects upstream rate limits", () => {
  assert.equal(resolveIntervalSec(undefined).data, 300);
  assert.equal(resolveIntervalSec(60).ok, true);
  assert.equal(resolveIntervalSec(59).ok, false);
  assert.equal(resolveIntervalSec(Number.NaN).ok, false);
  // Upper bound: huge values would overflow setTimeout into ~1ms polling.
  assert.equal(resolveIntervalSec(86_400).ok, true);
  assert.equal(resolveIntervalSec(86_401).ok, false);
  assert.equal(resolveIntervalSec(999_999_999).ok, false);
  assert.equal(resolveIntervalSec(Number.POSITIVE_INFINITY).ok, false);
});

test("formatEventMessage carries source, times and disclaimer", () => {
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  const message = formatEventMessage(event);
  assert.match(message, /大雨警報/);
  assert.match(message, /出典: 気象庁 https:\/\/example\.invalid\/bulletin\.xml/);
  assert.match(message, /取得時刻: 2026-12-09T00:00:00\.000Z/);
  assert.match(message, /発表・発生時刻: 2026-12-09T00:00:00\+09:00/);
  assert.match(message, /公式の緊急速報の代替ではありません/);
});

function recordingFetch(calls, status = 200) {
  return async (url, init) => {
    calls.push({ url, init });
    return new Response("ok", { status });
  };
}

test("ntfy sink posts plain-text message to the topic URL", async () => {
  const calls = [];
  const sinkRes = createNtfySink("https://ntfy.example.invalid/my-topic", {
    fetchFn: recordingFetch(calls),
  });
  assert.equal(sinkRes.ok, true);
  const [event] = diffState(null, [], [quake1], sources, { notifyInitial: true });
  assert.equal((await sinkRes.data.send(event)).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://ntfy.example.invalid/my-topic");
  assert.equal(calls[0].init.method, "POST");
  assert.match(calls[0].init.body, /震度3/);
  assert.match(calls[0].init.body, /出典: P2P地震情報/);
  assert.match(calls[0].init.headers["user-agent"], /safety-kit-jp/);
});

test("discord sink posts JSON content and truncates to the limit", async () => {
  const calls = [];
  const sinkRes = createDiscordSink("https://discord.example.invalid/webhook/secret", {
    fetchFn: recordingFetch(calls),
  });
  assert.equal(sinkRes.ok, true);
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  const long = { ...event, body: "あ".repeat(5000) };
  assert.equal((await sinkRes.data.send(long)).ok, true);
  const payload = JSON.parse(calls[0].init.body);
  assert.ok(payload.content.length <= 2000);
  assert.match(payload.content, /大雨警報/);
  // Truncation cuts the body, never the attribution tail.
  assert.match(payload.content, /本文を省略/);
  assert.match(payload.content, /出典: 気象庁/);
  assert.match(payload.content, /取得時刻: 2026-12-09T00:00:00\.000Z/);
  assert.match(payload.content, /公式の緊急速報の代替ではありません/);
});

test("http sinks refuse redirects instead of re-posting to the target", async () => {
  const [event] = diffState(null, [], [quake1], sources, { notifyInitial: true });
  for (const make of [
    (fetchFn) => createNtfySink("https://ntfy.example.invalid/SECRET-TOPIC", { fetchFn }),
    (fetchFn) =>
      createDiscordSink("https://discord.example.invalid/webhook/SECRET", { fetchFn }),
  ]) {
    for (const status of [301, 302, 303, 307, 308]) {
      const calls = [];
      const sink = make(async (url, init) => {
        calls.push({ url, init });
        // redirect:"manual" surfaces the 3xx instead of following it
        // (or throwing an opaque error the operator cannot act on).
        return new Response(null, {
          status,
          headers: { location: "https://elsewhere.example.invalid/" },
        });
      }).data;
      const res = await sink.send(event);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init.redirect, "manual");
      // A redirect is a delivery failure (retried), never a success
      // reported by some other destination, and the error tells the
      // operator to configure the final URL without leaking it.
      assert.equal(res.ok, false, String(status));
      assert.match(res.error, new RegExp(`HTTP ${status} redirect refused`));
      assert.match(res.error, /リダイレクトしない最終URLを指定/);
      assert.doesNotMatch(res.error, /SECRET/);
    }
  }
});

test("discord truncation boundary: title+marker+tail exactly at the limit", async () => {
  // Regression: the old fail-closed check counted one newline where
  // the truncated form has two, so tail lengths 1990/1991 produced
  // an over-limit message / a title-less one. The minimum form is
  // title + "\n" + marker + "\n" + tail; pin both sides of it.
  const marker = "…（本文を省略）";
  const title = "【重大】題"; // urgency critical adds the prefix
  const url = "https://example.invalid/x";
  const retrievedAt = "2026-12-09T00:00:00.000Z";
  const tailWithName = (name) =>
    [
      `出典: ${name} ${url}`,
      `取得時刻: ${retrievedAt}`,
      // B4 slice 7: no publishedAt on this hand-built event, so
      // the tail names the bulletin freshness as unknown.
      "※電文の発表時刻が不明なため、古さ（鮮度）は不明です。" +
        "個々の警報・注意報の有効期限は判定していません。",
      SHORT_DISCLAIMER,
    ].join("\n");
  const nameForTail = (tailLen) =>
    "あ".repeat(tailLen - tailWithName("").length);
  // Largest tail that still fits with the title, and the first that
  // does not (including the old 1990/1991 failure lengths).
  const maxTail = DISCORD_CONTENT_LIMIT - title.length - 1 - marker.length - 1;
  for (const tailLen of [maxTail, maxTail + 1, 1990, 1991]) {
    const calls = [];
    const sink = createDiscordSink("https://discord.example.invalid/hook", {
      fetchFn: recordingFetch(calls),
    }).data;
    const event = {
      kind: "warning-new",
      key: "k",
      title: "題",
      body: "あ".repeat(5000),
      urgency: "critical",
      source: { name: nameForTail(tailLen), url, retrievedAt },
    };
    assert.equal(tailWithName(event.source.name).length, tailLen);
    const res = await sink.send(event);
    if (tailLen <= maxTail) {
      assert.equal(res.ok, true, String(tailLen));
      const { content } = JSON.parse(calls[0].init.body);
      assert.equal(content.length, DISCORD_CONTENT_LIMIT);
      assert.ok(content.startsWith(`${title}\n${marker}\n`), content.slice(0, 30));
      assert.ok(content.endsWith(SHORT_DISCLAIMER));
    } else {
      // Fail closed: nothing sent, never over-limit or title-less.
      assert.equal(res.ok, false, String(tailLen));
      assert.match(res.error, /title and attribution tail exceed/);
      assert.equal(calls.length, 0, String(tailLen));
    }
  }
});

test("discord truncation summarizes many places, keeps title and attribution", async () => {
  const calls = [];
  const sink = createDiscordSink("https://discord.example.invalid/hook", {
    fetchFn: recordingFetch(calls),
  }).data;
  const [base] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  // 50 places with 50-char names: the uncapped places line alone is
  // ~2550 chars, which used to drop the notification / cut the title.
  const places = Array.from({ length: 50 }, (_, i) =>
    `地点${i}`.padEnd(50, "あ"),
  );
  const event = {
    ...base,
    urgency: "critical",
    body: "あ".repeat(5000),
    places,
  };
  assert.equal((await sink.send(event)).ok, true);
  const { content } = JSON.parse(calls[0].init.body);
  assert.ok(content.length <= DISCORD_CONTENT_LIMIT, String(content.length));
  assert.ok(content.startsWith(`【重大】${base.title}\n`), content.slice(0, 60));
  assert.match(content, /登録地点: 地点0/);
  assert.match(content, /他\d+件/);
  assert.match(content, /出典: 気象庁/);
  assert.match(content, /取得時刻:/);
  assert.match(content, /公式の緊急速報の代替ではありません/);
  // A short event still lists every place (no needless summary).
  const shortCalls = [];
  const shortSink = createDiscordSink("https://discord.example.invalid/hook", {
    fetchFn: recordingFetch(shortCalls),
  }).data;
  await shortSink.send({ ...base, places: ["自宅", "実家"] });
  const short = JSON.parse(shortCalls[0].init.body).content;
  assert.match(short, /登録地点: 自宅・実家/);
  assert.doesNotMatch(short, /他\d+件/);
});

test("sink failures are values and never leak the target URL", async () => {
  const secretUrl = "https://discord.example.invalid/webhook/SECRET-TOKEN";
  const httpFail = createDiscordSink(secretUrl, {
    fetchFn: recordingFetch([], 500),
  }).data;
  const [event] = diffState(null, [], [quake1], sources, { notifyInitial: true });
  const res = await httpFail.send(event);
  assert.equal(res.ok, false);
  assert.match(res.error, /HTTP 500/);
  assert.doesNotMatch(res.error, /SECRET-TOKEN/);

  const netFail = createNtfySink("https://ntfy.example.invalid/SECRET-TOPIC", {
    fetchFn: async () => {
      throw new Error("offline");
    },
  }).data;
  const res2 = await netFail.send(event);
  assert.equal(res2.ok, false);
  assert.doesNotMatch(res2.error, /SECRET-TOPIC/);

  // Some fetch implementations / proxies embed the full request URL
  // in the exception message. That message must never be echoed:
  // the sink error is logged and persisted as the pending entry's
  // lastError, so echoing it would store the credential URL in the
  // state file. Cover both non-Slack HTTP sinks (Slack already
  // returned a bare message).
  for (const [create, url, secret] of [
    [createNtfySink, "https://ntfy.example.invalid/SECRET-TOPIC", /SECRET-TOPIC/],
    [createDiscordSink, secretUrl, /SECRET-TOKEN/],
  ]) {
    const leaky = create(url, {
      fetchFn: async (target) => {
        throw new Error(`request to ${target} failed, reason: offline`);
      },
    }).data;
    const res3 = await leaky.send(event);
    assert.equal(res3.ok, false);
    assert.doesNotMatch(res3.error, secret);
    assert.doesNotMatch(res3.error, /example\.invalid/);
    assert.match(res3.error, /request failed$/);
  }

  // A timeout stays distinguishable without echoing the message.
  const timedOut = createNtfySink("https://ntfy.example.invalid/SECRET-TOPIC", {
    fetchFn: async (target) => {
      const e = new Error(`The operation was aborted for ${target}`);
      e.name = "TimeoutError";
      throw e;
    },
  }).data;
  const res4 = await timedOut.send(event);
  assert.equal(res4.ok, false);
  assert.match(res4.error, /request failed: timeout$/);
  assert.doesNotMatch(res4.error, /SECRET-TOPIC/);

  // Cancellation alone is not evidence of a deadline.
  const aborted = createNtfySink("https://ntfy.example.invalid/SECRET-TOPIC", {
    fetchFn: async () => { throw new DOMException("request aborted", "AbortError"); },
  }).data;
  assert.deepEqual(await aborted.send(event), { ok: false, error: "ntfy request failed" });

  // Invalid targets are rejected at construction, fail-closed.
  assert.equal(createNtfySink("not-a-url").ok, false);
  assert.equal(createDiscordSink("ftp://example.invalid/x").ok, false);
});

test("macOS sink passes title/body as argv, not interpolated script", async () => {
  const calls = [];
  const sink = createMacOsSink(async (command, args) => {
    calls.push({ command, args });
    return { code: 0, stderr: "" };
  });
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  assert.equal((await sink.send(event)).ok, true);
  assert.equal(calls[0].command, "osascript");
  assert.match(calls[0].args[1], /display notification \(item 2 of argv\)/);
  assert.equal(calls[0].args[2], event.title);
  assert.match(calls[0].args[3], /大雨警報/);
  assert.doesNotMatch(calls[0].args[1], /大雨警報/);

  const failing = createMacOsSink(async () => ({ code: 1, stderr: "nope" }));
  assert.equal((await failing.send(event)).ok, false);
});

const okWarnings = (warnings) => async () => ({
  ok: true,
  data: { title: "気象警報・注意報", warnings },
  source: warnSource,
});
const okQuakes = (quakes) => async () => ({ ok: true, data: quakes, source: quakeSource });

test("pollOnce: baseline, then events dispatched to sinks", async () => {
  const printed = [];
  const sinks = [createStdoutSink((line) => printed.push(line))];

  const first = await pollOnce({
    prev: null,
    sinks,
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  assert.equal(first.status, "ok");
  assert.equal(first.baseline, true);
  assert.equal(first.events.length, 0);
  assert.equal(printed.length, 0);
  assert.ok(first.nextState);

  const second = await pollOnce({
    prev: first.nextState,
    sinks,
    fetchWarnings: okWarnings([heavyRain, strongWind]),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: () => {},
  });
  assert.deepEqual(second.events.map((e) => e.kind), ["warning-new", "quake-new"]);
  assert.equal(printed.length, 2);
  assert.match(printed[0], /強風注意報/);
});

const failFetch = (message = "offline") => async () => ({
  ok: false,
  error: { kind: "network", message },
});

test("pollOnce: one source failing is partial; the other still advances", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  const printed = [];
  // Warnings fetch fails, but a new quake must still be notified and
  // recorded; the warning snapshot is kept untouched (no fabricated
  // "cleared" from missing data).
  const outcome = await pollOnce({
    prev,
    sinks: [createStdoutSink((line) => printed.push(line))],
    fetchWarnings: failFetch(),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: () => {},
  });
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.failedSources, ["warnings"]);
  assert.deepEqual(outcome.events.map((e) => e.kind), ["quake-new"]);
  assert.equal(printed.length, 1);
  assert.match(outcome.errors[0], /warnings fetch failed/);
  assert.deepEqual(outcome.nextState.warnings, prev.warnings);
  assert.equal(outcome.nextState.quakes.length, 2);
  assert.equal(outcome.sources.warnings, undefined);
  assert.ok(outcome.sources.quakes);
  assert.equal(outcome.warningsCount, 0);
  assert.equal(outcome.quakesCount, 2);

  // Mirror image: quakes fail, a cleared warning is still notified
  // and the seen-quake set is kept.
  const cleared = await pollOnce({
    prev: outcome.nextState,
    sinks: [createStdoutSink(() => {})],
    fetchWarnings: okWarnings([]),
    fetchQuakes: failFetch(),
    log: () => {},
  });
  assert.equal(cleared.status, "partial");
  assert.deepEqual(cleared.failedSources, ["quakes"]);
  assert.deepEqual(cleared.events.map((e) => e.kind), ["warning-cleared"]);
  assert.deepEqual(cleared.nextState.quakes, outcome.nextState.quakes);
  assert.deepEqual(cleared.nextState.warnings, {});
});

test("pollOnce: all sources failing skips cycle and keeps state", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  const outcome = await pollOnce({
    prev,
    sinks: [createStdoutSink(() => assert.fail("must not notify"))],
    fetchWarnings: failFetch(),
    fetchQuakes: failFetch(),
    fetchTsunami: failFetch(),
    fetchTyphoons: failFetch(),
    fetchShortHeavyRain: failFetch(),
    fetchVolcano: failFetch(),
    log: () => {},
  });
  assert.equal(outcome.status, "fetch-failed");
  assert.deepEqual(outcome.failedSources, [
    "warnings",
    "quakes",
    "tsunami",
    "typhoons",
    "short-heavy-rain",
    "volcano",
  ]);
  assert.equal(outcome.typhoonCheck, "failed");
  assert.equal(outcome.shortHeavyRainCheck, "failed");
  assert.equal(outcome.volcanoCheck, "failed");
  assert.equal(outcome.events.length, 0);
  assert.equal(outcome.nextState, prev);
  assert.equal(outcome.errors.length, 6);
  assert.equal(outcome.warningsBulletin, undefined);
});


test("typed municipality fetch failures keep single-line diagnostics and provenance", async () => {
  const normal = "市町村一覧が利用できません (\u1820\u180b)";
  const unsafe = "市町村一覧\u2029確認不能";
  const opts = { municipality: "横浜市", sinks: [], fetchQuakes: okQuakes([]) };
  const source = {
    ...warnSource, publishedAt: "2026-12-09T08:30:00+09:00", retrievedAt: "2026-12-09T11:00:00+09:00",
  };
  const prev = snapshotState([heavyRain], [], new Date(source.retrievedAt), { municipality: "横浜市" });
  for (const code of ["municipality-unavailable", "area-code-missing", "municipality-code-missing"]) {
    const scope = code !== "municipality-unavailable";
    for (const detail of [normal, unsafe]) {
      const message = scope
        ? code + ": " + detail
        : "municipality-level warnings unavailable: " + detail + "。市町村単位の警報・注意報は不明であり、警報なしではありません";
      const logs = [];
      const result = await pollOnce({
        ...opts,
        prev,
        log: (line) => logs.push(line),
        fetchWarnings: async () => ({
          ok: false, error: { kind: "not-found", code, message }, source, disclaimer: "test",
        }),
      });
      assert.equal(result.status, "partial");
      assert.ok(result.failedSources.includes("warnings"));
      assert.deepEqual(result.nextState.warnings, prev.warnings);
      assert.deepEqual(result.events.filter(({ kind }) => kind.startsWith("warning-")), []);
      assert.equal(result.warningsBulletin.sourceName, source.name);
      assert.equal(result.warningsBulletin.sourceUrl, source.url);
      assert.equal(result.warningsBulletin.reportDateTime, source.publishedAt);
      assert.equal(result.warningsBulletin.retrievedAt, source.retrievedAt);
      assert.equal(result.warningsBulletin.scopeUnconfirmed, scope ? true : undefined);
      const diagnostic = result.errors.find((line) => line.startsWith("warnings fetch failed"));
      assert.ok(diagnostic?.includes(source.url));
      if (detail === normal) {
        assert.ok(diagnostic.includes(message));
        assert.ok(logs.some((line) => line.includes(message)));
      } else {
        assert.ok(!diagnostic.includes("\u2029"), "typed diagnostics must be single-line");
        assert.ok(diagnostic.includes(code));
        assert.ok(logs.some((line) => line.includes(diagnostic)));
        assert.ok(logs.every((line) => !line.includes("\u2029")));
      }
      assert.equal(result.warningsBulletin.municipalityUnknown, scope ? undefined :
        detail === normal ? normal : "集約通報の市町村等ブロックが使えません");
    }
  }
});

test("B4: rejected but fetched warnings retain provenance through full and partial failures", async () => {
  const { nextState: prev } = await pollOnce({
    prev: null, sinks: [], municipality: "横浜市", log: () => {},
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake1]),
    fetchTsunami: failFetch(), fetchTyphoons: failFetch(),
  });
  const reportDateTime = "2026-12-09T08:30:00+09:00";
  const retrievedAt = "2026-12-09T11:00:00+09:00";
  for (const code of ["municipality-unavailable", "area-code-missing", "municipality-code-missing"]) {
    const scope = code !== "municipality-unavailable";
    const logs = [];
    const options = {
      municipality: "横浜市", sinks: [createStdoutSink(() => assert.fail("must not notify"))],
      log: (line) => logs.push(line),
      fetchWarnings: async () => ({
        ok: false, error: { kind: "not-found", code, message: "scope unavailable" },
        source: { ...warnSource, publishedAt: reportDateTime, retrievedAt },
        disclaimer: "test",
      }),
      fetchQuakes: failFetch(), fetchTsunami: failFetch(), fetchTyphoons: failFetch(),
      fetchShortHeavyRain: failFetch(), fetchVolcano: failFetch(),
    };
    const out = await pollOnce({ ...options, prev });
    assert.equal(out.status, "fetch-failed");
    assert.equal(out.nextState, prev);
    assert.equal(out.events.length, 0);
    assert.equal(out.warningsBulletin.reportDateTime, reportDateTime);
    assert.equal(out.warningsBulletin.retrievedAt, retrievedAt);
    assert.equal(out.warningsBulletin.scopeUnconfirmed, scope ? true : undefined);
    assert.equal(out.warningsBulletin.municipalityUnknown !== undefined, !scope);

    const partial = await pollOnce({ ...options, prev, fetchQuakes: okQuakes([quake1]) });
    assert.equal(partial.status, "partial");
    assert.ok(partial.failedSources.includes("warnings"));
    assert.deepEqual(partial.warningsBulletin, out.warningsBulletin);
    assert.ok(partial.events.every((event) => !event.kind.startsWith("warning-")));

    await watchLoop({ ...options, maxCycles: 1, intervalSec: 60 });
    const summary = logs.filter((line) => line.includes("cycle 1:"));
    assert.equal(summary.length, 1);
    assert.match(summary[0], /warnings=unknown warnings-bulletin-age=~2h30m/);
    assert.match(summary[0], /warnings-source="気象庁" https:\/\/example\.invalid\/bulletin\.xml/);
    assert.match(summary[0], /individual warning expiry not determined/);
    assert.equal(summary[0].includes("warning area scope unconfirmed"), scope);
  }
});

test("pollOnce: configuration error suppresses warnings/quakes, tsunami still advances", async () => {
  // An unknown --area (not-found/unknown-area) is a typo, not an outage: advancing
  // quakes would baseline them while warnings silently never work. But
  // the tsunami source has no such configuration and must not be
  // silenced by the typo (PR #12 review B4).
  const outcome = await pollOnce({
    prev: null,
    sinks: [createStdoutSink(() => assert.fail("must not notify"))],
    fetchWarnings: async () => ({
      ok: false,
      error: { kind: "not-found", code: "unknown-area", message: "unknown warning area" },
    }),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.failedSources, ["warnings"]);
  assert.deepEqual(outcome.events, []);
  // Warnings/quakes are not baselined or advanced; tsunami is.
  assert.deepEqual(outcome.nextState.warnings, {});
  assert.deepEqual(outcome.nextState.quakes, []);
  assert.equal(outcome.nextState.baselined.warnings, false);
  assert.equal(outcome.nextState.baselined.quakes, false);
  assert.equal(outcome.nextState.tsunami.state, "no-bulletin-in-feed");
});

test("pollOnce: bulletin-missing is an upstream outage (partial), not config", async () => {
  // Aggregated bulletin absent from the JMA feed: quakes must still
  // advance/notify; halting everything would defeat source decoupling.
  const printed = [];
  const outcome = await pollOnce({
    prev: null,
    sinks: [createStdoutSink((line) => printed.push(line))],
    fetchWarnings: async () => ({
      ok: false,
      error: { kind: "not-found", code: "bulletin-missing", message: "no bulletin in feed" },
    }),
    fetchQuakes: okQuakes([quake1]),
    notifyInitial: true,
    log: () => {},
  });
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.failedSources, ["warnings"]);
  assert.ok(outcome.nextState);
  assert.ok(printed.length >= 1, "quake notification still sent");
});

test("pollOnce: pending retries run during a partial cycle", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  prev.pending = [{
    sink: "stdout",
    sinkDestinationId: createStdoutSink(() => {}).destinationId,
    attempts: 1,
    firstFailedAt: "2026-12-09T00:00:00.000Z",
    lastError: "boom",
    event: {
      kind: "warning-new",
      key: "140000|03",
      title: "警報・注意報: 神奈川県: 大雨警報",
      body: "body",
      source: warnSource,
    },
  }];
  const printed = [];
  const outcome = await pollOnce({
    prev,
    sinks: [createStdoutSink((line) => printed.push(line))],
    fetchWarnings: failFetch(),
    fetchQuakes: okQuakes([quake1]),
    now: () => new Date("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(outcome.status, "partial");
  assert.equal(printed.length, 1);
  assert.equal(outcome.pendingNotifications, 0);
  assert.equal(outcome.nextState.pending, undefined);
});

test("pollOnce: first-run partial baselines the failed source on recovery", async () => {
  const printed = [];
  const sinks = [createStdoutSink((line) => printed.push(line))];
  // First run: warnings down, quakes baseline silently.
  const first = await pollOnce({
    prev: null,
    sinks,
    fetchWarnings: failFetch(),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  assert.equal(first.status, "partial");
  assert.equal(first.baseline, true);
  assert.deepEqual(first.nextState.baselined, { warnings: false, quakes: true, tsunami: true, typhoons: true, shortHeavyRain: true, volcano: true });
  // State round-trips through the file format.
  const parsed = parseState(serializeState(first.nextState));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.baselined, { warnings: false, quakes: true, tsunami: true, typhoons: true, shortHeavyRain: true, volcano: true });
  // Malformed baselined flags are rejected fail-closed.
  const bad = { ...first.nextState, baselined: { warnings: "no", quakes: true } };
  assert.equal(parseState(serializeState(bad)).ok, false);

  // Recovery: active warnings baseline silently (no flood), while a
  // genuinely new quake still notifies.
  const second = await pollOnce({
    prev: first.nextState,
    sinks,
    fetchWarnings: okWarnings([heavyRain, strongWind]),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: () => {},
  });
  assert.equal(second.status, "ok");
  assert.deepEqual(second.events.map((e) => e.kind), ["quake-new"]);
  assert.equal(second.nextState.baselined, undefined);
  assert.equal(Object.keys(second.nextState.warnings).length, 2);

  // From then on warning diffs are normal again.
  const third = await pollOnce({
    prev: second.nextState,
    sinks,
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: () => {},
  });
  assert.deepEqual(third.events.map((e) => e.kind), ["warning-cleared"]);
});

test("pollOnce: config change during a source failure re-baselines on recovery", async () => {
  const prev = snapshotState([heavyRain], [quake1], new Date(), { area: "神奈川" });
  const sinks = [createStdoutSink(() => {})];
  // Area widens while the warnings fetch is down: the old-area
  // snapshot must not be diffed against the new area later.
  const partial = await pollOnce({
    prev,
    sinks,
    area: "東京",
    fetchWarnings: failFetch(),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  assert.equal(partial.status, "partial");
  assert.deepEqual(partial.nextState.baselined, { warnings: false, quakes: true, tsunami: true, typhoons: true, shortHeavyRain: true, volcano: true });
  const recovered = await pollOnce({
    prev: partial.nextState,
    sinks,
    area: "東京",
    fetchWarnings: okWarnings([strongWind]),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  assert.equal(recovered.status, "ok");
  assert.deepEqual(recovered.events, []);
});

test("pollOnce: sink failure is reported, other sinks still receive", async () => {
  const printed = [];
  const broken = {
    name: "broken",
    send: async () => ({ ok: false, error: "boom" }),
  };
  const outcome = await pollOnce({
    prev: snapshotState([], []),
    sinks: [broken, createStdoutSink((line) => printed.push(line))],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.sinkFailures.length, 1);
  assert.equal(outcome.sinkFailures[0].sink, "broken");
  assert.equal(printed.length, 1);
  // State advances so healthy sinks are not re-notified next cycle.
  assert.ok(outcome.nextState.warnings["140000|03"]);
});

test("pollOnce: dry-run logs events, calls no sink, keeps state", async () => {
  const logs = [];
  const prev = snapshotState([], []);
  const outcome = await pollOnce({
    prev,
    sinks: [createStdoutSink(() => assert.fail("dry-run must not send"))],
    dryRun: true,
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake1]),
    log: (line) => logs.push(line),
  });
  assert.equal(outcome.events.length, 2);
  assert.equal(outcome.nextState, prev);
  assert.match(logs.join("\n"), /dry-run.*would notify/s);
});

test("watchLoop: persists state across cycles, rejects bad interval/state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skj-watcher-loop-"));
  const statePath = join(dir, "state.json");
  let warnings = [heavyRain];
  const printed = [];
  const res = await watchLoop({
    statePath,
    intervalSec: 60,
    maxCycles: 2,
    sinks: [createStdoutSink((line) => printed.push(line))],
    fetchWarnings: async () => okWarnings(warnings)(),
    fetchQuakes: okQuakes([quake1]),
    sleep: async () => {
      warnings = []; // warning clears before cycle 2
    },
    log: () => {},
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.cycles, 2);
  // Cycle 1 baseline (silent), cycle 2 cleared event.
  assert.equal(printed.length, 1);
  assert.match(printed[0], /解除/);
  const saved = await loadStateFile(statePath);
  assert.deepEqual(Object.keys(saved.data.warnings), []);

  const badInterval = await watchLoop({
    intervalSec: 10,
    sinks: [],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(badInterval.ok, false);

  await writeFile(statePath, "{broken", "utf8");
  const badState = await watchLoop({
    statePath,
    sinks: [],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(badState.ok, false);
});

test("diff: lang easy/en localizes warning events, ja stays default", () => {
  const en = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
    lang: "en",
  });
  assert.equal(en.length, 1);
  assert.match(en[0].title, /Heavy rain warning \(大雨警報\) in 神奈川県/);
  assert.match(en[0].body, /not an official instruction/);
  assert.equal(en[0].locale, "en");
  const msg = formatEventMessage(en[0]);
  assert.match(msg, /Source: 気象庁/);
  assert.match(msg, /not a substitute for official emergency alerts/);

  const easy = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
    lang: "easy",
  });
  assert.match(easy[0].title, /とても強い雨/);
  assert.match(formatEventMessage(easy[0]), /出どころ: 気象庁/);

  // Cleared events localize too; unknown kinds keep the original
  // Japanese with an untranslated marker (fail-closed).
  const prev = snapshotState([heavyRain], []);
  const cleared = diffState(prev, [], [], sources, { lang: "en" });
  assert.match(cleared[0].title, /^Lifted: /);
  const unknown = { ...heavyRain, kindName: "火山噴火警報", kindCode: "99" };
  const un = diffState(null, [unknown], [], sources, {
    notifyInitial: true,
    lang: "en",
  });
  assert.match(un[0].title, /火山噴火警報 \[untranslated/);
  assert.equal(un[0].body, "Please check official information.");

  // Default (no lang) is unchanged Japanese with no locale field.
  const ja = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  assert.equal(ja[0].title, "警報・注意報: 神奈川県: 大雨警報");
  assert.equal(ja[0].locale, undefined);
  assert.match(formatEventMessage(ja[0]), /出典: 気象庁/);
});

const pendingEntry = (over = {}) => {
  const [event] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
  });
  return {
    sink: "flaky",
    event,
    attempts: 1,
    firstFailedAt: "2026-12-09T00:00:00.000Z",
    lastError: "HTTP 429",
    ...over,
  };
};
test("control characters in pending event text fail closed (Q-09 slice 59)", () => {
  const stateWith = (entry) => ({
    ...snapshotState([heavyRain], []),
    pending: [entry],
  });
  // Normal pending entries, multiline body included, round-trip.
  const normal = pendingEntry();
  normal.event = { ...normal.event, body: normal.event.body + "\n\t補足" };
  assert.equal(parseState(serializeState(stateWith(normal))).ok, true);
  for (const mutate of [
    (e) => { e.event = { ...e.event, title: e.event.title + "\u001b[2K" }; },
    (e) => { e.event = { ...e.event, body: e.event.body + "\u0007" }; },
    (e) => { e.event = { ...e.event, key: e.event.key + "\u007f" }; },
    (e) => { e.sink = "flaky\u001b[2K"; },
    // C1 controls fail closed too (slice 63).
    (e) => { e.event = { ...e.event, title: e.event.title + "\u0085" }; },
    (e) => { e.event = { ...e.event, title: e.event.title + "\u2066" }; },
    (e) => { e.event = { ...e.event, title: e.event.title + "\u061c" }; },
    (e) => { e.event = { ...e.event, title: e.event.title + "\u2060" }; },
    (e) => { e.event = { ...e.event, title: e.event.title + "\ufeff" }; },
  ]) {
    const entry = pendingEntry();
    mutate(entry);
    const res = parseState(serializeState(stateWith(entry)));
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "parse");
  }
  // Hand-built events are rejected at formatting, never sent.
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  assert.throws(
    () => formatEventMessage({ ...event, title: event.title + "\u001b[2K" }),
    TypeError,
  );
  assert.match(formatEventMessage(event), /大雨警報/);
  for (const invalid of [
    { occurredAt: "不明\u0000" },
    { places: ["登録地点\u0000"] },
    { places: ["登録\n地点"] },
  ]) assert.throws(() => formatEventMessage({ ...event, ...invalid }), TypeError);
  assert.match(formatEventMessage({ ...event, places: ["登録地点"], body: "注意\r\n\t補足" }),
    /注意\r\n\t補足[\s\S]*登録地点: 登録地点/);
});

test("control characters in warning snapshot/config fail closed (Q-09 slice 60)", () => {
  const base = snapshotState([heavyRain], []);
  assert.equal(parseState(serializeState(base)).ok, true);
  const [entry] = Object.values(base.warnings);
  for (const badEntry of [
    { ...entry, kindName: entry.kindName + "\u001b[2K" },
    { ...entry, areaName: entry.areaName + "\u0007" },
    { ...entry, status: "発表\u007f" },
    { ...entry, kindName: entry.kindName + "\u009b" },
  ]) {
    const state = {
      ...base,
      warnings: { [warningKey(badEntry)]: badEntry },
    };
    const res = parseState(serializeState(state));
    assert.equal(res.ok, false, JSON.stringify(badEntry));
    assert.equal(res.error.kind, "parse");
  }
  const badConfig = { ...base, config: { area: "神奈\u001b川県" } };
  assert.equal(parseState(serializeState(badConfig)).ok, false);
  const okConfig = { ...base, config: { area: "神奈川県" } };
  assert.equal(parseState(serializeState(okConfig)).ok, true);
});

const at = (iso) => () => new Date(iso);

test("watchLoop preserves v1 Unicode outbox and warning continuity across restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-v1-unicode-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "watch.json");
  // A Mongolian letter and its registered free variation selector.
  // The v1 outbox permits such text and a paragraph separator in
  // free-form bodies. Neither changes the warning or sink identity.
  const label = "\u1820\u180b";
  const destinationId = "local-test";
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  const queuedEvent = { ...event, body: event.body + "\u2029補足", places: [label] };
  const before = {
    ...snapshotState([heavyRain], [], new Date("2026-12-09T00:00:00.000Z"), {}),
    pending: [pendingEntry({ event: queuedEvent, sinkDestinationId: destinationId })],
  };
  // Emulate pre-upgrade disk bytes, without calling the new writer.
  await writeFile(statePath, serializeState(before), { mode: 0o600 });

  const delivered = [];
  let polls = 0;
  const fetchWarnings = okWarnings([heavyRain, strongWind]);
  const options = {
    statePath,
    sinks: [{ name: "flaky", destinationId, send: async (notice) => {
      delivered.push(notice);
      return { ok: true };
    }}],
    maxCycles: 1,
    fetchWarnings: async () => { polls++; return fetchWarnings(); },
    fetchQuakes: okQuakes([]),
    log: () => {},
  };
  const first = await watchLoop({ ...options, now: at("2026-12-09T00:05:00.000Z") });
  assert.equal(first.ok, true, first.error?.message);
  assert.equal(polls, 1);
  assert.equal(first.data.lastOutcome.configChanged, false);
  assert.deepEqual(first.data.lastOutcome.events.map(({ kind, key }) => [kind, key]),
    [["warning-new", warningKey(strongWind)]]);
  assert.equal(delivered.length, 2);
  assert.equal(delivered.filter((notice) => notice.key === event.key).length, 1);
  assert.ok(delivered.some((notice) => notice.body === queuedEvent.body &&
    notice.places?.[0] === label));
  const saved = await loadStateFile(statePath);
  assert.equal(saved.ok, true, saved.error?.message);
  assert.equal(saved.data.warnings[warningKey(heavyRain)].kindName, heavyRain.kindName);
  assert.equal(saved.data.pending, undefined);

  const restarted = await watchLoop({ ...options, now: at("2026-12-09T00:06:00.000Z") });
  assert.equal(restarted.ok, true, restarted.error?.message);
  assert.equal(polls, 2);
  assert.deepEqual(restarted.data.lastOutcome.events, []);
  assert.equal(delivered.length, 2, "neither the retried entry nor new warning is duplicated");
});

test("future pending age survives all-source failure and restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-pending-clock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "watch.json");
  const origin = "2026-12-09T01:00:00.000Z";
  const prev = {
    ...snapshotState([heavyRain], [], new Date("2026-12-08T01:00:00.000Z")),
    pending: [pendingEntry({ firstFailedAt: "2027-01-01T00:00:00.000Z" })],
  };
  assert.equal((await saveStateFile(statePath, prev)).ok, true);
  let sent = 0;
  const sinks = [{ name: "flaky", send: async () => { sent++; return { ok: true }; } }];
  const unavailable = {
    statePath, sinks, maxCycles: 1, now: at(origin),
    fetchWarnings: failFetch(), fetchQuakes: failFetch(),
    fetchTsunami: failFetch(), fetchTyphoons: failFetch(),
    fetchShortHeavyRain: failFetch(), fetchVolcano: failFetch(), log: () => {},
  };
  const preview = await watchLoop({ ...unavailable, dryRun: true });
  assert.equal(preview.data.lastOutcome.status, "fetch-failed");
  assert.deepEqual((await loadStateFile(statePath)).data, prev);
  const outage = await watchLoop(unavailable);
  assert.equal(outage.data.lastOutcome.status, "fetch-failed");
  assert.equal(sent, 0);
  const restored = await loadStateFile(statePath);
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.data, {
    ...prev, pending: [{ ...prev.pending[0], firstFailedAt: origin }],
  });
  const recovered = await watchLoop({
    statePath, sinks, maxCycles: 1, now: at("2026-12-17T01:00:00.000Z"),
    fetchWarnings: okWarnings([heavyRain]), fetchQuakes: okQuakes([]), log: () => {},
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.data.lastOutcome.droppedNotificationsByReason.stale, 1);
  assert.equal(recovered.data.lastOutcome.pendingNotifications, 0);
  assert.equal(sent, 0);
});

// B2: per-reason drop counts must always sum to the total.
const droppedReasonSum = (outcome) =>
  Object.values(outcome.droppedNotificationsByReason).reduce(
    (sum, n) => sum + n,
    0,
  );

test("pollOnce: failed notification is queued and retried only to the failed sink", async () => {
  let down = true;
  const delivered = [];
  const printed = [];
  const flaky = {
    name: "flaky",
    send: async (event) => {
      if (down) return { ok: false, error: "HTTP 429" };
      delivered.push(event.title);
      return { ok: true };
    },
  };
  const sinks = [flaky, createStdoutSink((line) => printed.push(line))];

  const first = await pollOnce({
    prev: snapshotState([], []),
    sinks,
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(first.sinkFailures.length, 1);
  assert.equal(first.pendingNotifications, 1);
  assert.equal(first.nextState.pending.length, 1);
  assert.equal(first.nextState.pending[0].sink, "flaky");
  assert.equal(first.nextState.pending[0].attempts, 1);
  assert.equal(printed.length, 1);
  // The outbox survives a state round-trip; pre-outbox state (no
  // pending field) still parses as an empty outbox.
  const parsed = parseState(serializeState(first.nextState));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.pending, first.nextState.pending);
  assert.equal(parseState(serializeState(snapshotState([], []))).ok, true);

  down = false;
  const second = await pollOnce({
    prev: first.nextState,
    sinks,
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  // No new diff events, the queued one is delivered, and the healthy
  // sink is not re-notified.
  assert.equal(second.events.length, 0);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /大雨警報/);
  assert.equal(printed.length, 1);
  assert.equal(second.pendingNotifications, 0);
  assert.equal(second.nextState.pending, undefined);
});

test("pollOnce: a throwing sink is a failure value, other sinks survive", async () => {
  const printed = [];
  const throwing = {
    name: "throwing",
    send: async () => {
      throw new Error("kaboom");
    },
  };
  const outcome = await pollOnce({
    prev: snapshotState([], []),
    sinks: [throwing, createStdoutSink((line) => printed.push(line))],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.sinkFailures.length, 1);
  assert.match(outcome.sinkFailures[0].error, /sink threw: kaboom/);
  assert.equal(printed.length, 1);
  assert.equal(outcome.pendingNotifications, 1);
});

test("pollOnce: pending gives up after max attempts, stale and unconfigured handling", async () => {
  const failing = {
    name: "flaky",
    send: async () => ({ ok: false, error: "still down" }),
  };
  const prevWith = (entry) => ({
    ...snapshotState([heavyRain], []),
    pending: [entry],
  });

  // Last allowed attempt fails: dropped, counted, logged via outcome.
  const gaveUp = await pollOnce({
    prev: prevWith(pendingEntry({ attempts: MAX_PENDING_ATTEMPTS - 1 })),
    sinks: [failing],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(gaveUp.droppedNotifications, 1);
  assert.equal(gaveUp.droppedNotificationsByReason["attempts-exhausted"], 1);
  assert.equal(droppedReasonSum(gaveUp), gaveUp.droppedNotifications);
  assert.equal(gaveUp.pendingNotifications, 0);
  assert.equal(gaveUp.sinkFailures.length, 1);
  assert.equal(gaveUp.nextState.pending, undefined);

  // Sink not configured this run: kept for a later run, no failure.
  const printed = [];
  const kept = await pollOnce({
    prev: prevWith(pendingEntry()),
    sinks: [createStdoutSink((line) => printed.push(line))],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(kept.pendingNotifications, 1);
  assert.equal(kept.sinkFailures.length, 0);
  assert.equal(printed.length, 0);

  // Older than the staleness bound: dropped even if the sink is back.
  const stale = await pollOnce({
    prev: prevWith(pendingEntry({ firstFailedAt: "2026-12-01T00:00:00.000Z" })),
    sinks: [{ name: "flaky", send: async () => ({ ok: true }) }],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(stale.droppedNotifications, 1);
  assert.equal(stale.droppedNotificationsByReason.stale, 1);
  assert.equal(droppedReasonSum(stale), stale.droppedNotifications);
  assert.equal(stale.pendingNotifications, 0);

  // firstFailedAt in the future (clock moved backwards / corrupt
  // state): the staleness bound must start ticking from first
  // observation instead of retaining the entry until real time
  // passes that future date. Delivery is unaffected.
  const futureKept = await pollOnce({
    prev: prevWith(
      pendingEntry({ firstFailedAt: "2027-01-01T00:00:00.000Z" }),
    ),
    sinks: [createStdoutSink(() => {})],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(futureKept.pendingNotifications, 1);
  assert.equal(
    futureKept.nextState.pending[0].firstFailedAt,
    "2026-12-09T01:00:00.000Z",
  );

  // Queue cap: an over-full outbox (sink unconfigured, so nothing
  // retries) drops the oldest entries, counted as queue-full.
  const overFull = await pollOnce({
    prev: {
      ...snapshotState([heavyRain], []),
      pending: Array.from(
        { length: MAX_PENDING_NOTIFICATIONS + 2 },
        (_, i) => {
          const entry = pendingEntry();
          return { ...entry, event: { ...entry.event, title: `queued-${i}` } };
        },
      ),
    },
    sinks: [createStdoutSink(() => {})],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(overFull.pendingNotifications, MAX_PENDING_NOTIFICATIONS);
  assert.equal(overFull.droppedNotifications, 2);
  assert.equal(overFull.droppedNotificationsByReason["queue-full"], 2);
  assert.equal(droppedReasonSum(overFull), overFull.droppedNotifications);
  assert.equal(overFull.nextState.pending[0].event.title, "queued-2");

  // Malformed outbox entries are a corrupt state file, fail-closed.
  const malformed = (pending) =>
    parseState(
      JSON.stringify({ ...snapshotState([], []), pending }),
    ).ok;
  assert.equal(malformed([{ sink: "flaky" }]), false);
  assert.equal(malformed([pendingEntry({ attempts: -1 })]), false);
  assert.equal(malformed([pendingEntry({ attempts: 0 })]), true);
  assert.equal(malformed([pendingEntry({ attempts: MAX_PENDING_ATTEMPTS })]), true);
  assert.equal(malformed([pendingEntry({ firstFailedAt: "not-a-date" })]), false);
  assert.equal(malformed("nope"), false);
  assert.equal(malformed([pendingEntry(), pendingEntry()]), true);
  // updatedAt is always an ISO timestamp; garbage is corrupt.
  assert.equal(
    parseState(
      JSON.stringify({ ...snapshotState([], []), updatedAt: "not-a-date" }),
    ).ok,
    false,
  );
  assert.equal(parseState(JSON.stringify(snapshotState([], []))).ok, true);
  const other = pendingEntry();
  other.event = { ...other.event, title: "別の通知" };
  assert.equal(malformed([pendingEntry(), other]), true);
});

test("saved duplicate outbox entries retry once without extending age or attempt bounds", async () => {
  const event = pendingEntry();
  const legacy = (entries) => parseState(serializeState({
    ...snapshotState([heavyRain], []), pending: entries,
  })).data;
  let calls = 0;
  const run = (entries) => pollOnce({
    prev: legacy(entries),
    sinks: [{ name: "flaky", send: async () => { calls++; return { ok: true }; } }],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  const duplicate = await run([event, event]);
  assert.equal(calls, 1);
  assert.equal(duplicate.pendingNotifications, 0);
  const exhausted = await run([
    event, { ...event, attempts: MAX_PENDING_ATTEMPTS },
  ]);
  assert.equal(calls, 1);
  assert.equal(exhausted.droppedNotificationsByReason["attempts-exhausted"], 1);
  const aged = await run([
    event, { ...event, firstFailedAt: "2026-12-01T01:00:00.000Z" },
  ]);
  assert.equal(calls, 1);
  assert.equal(aged.droppedNotificationsByReason.stale, 1);
  const distinct = await run([event, {
    ...event, event: { ...event.event, title: "別の通知" },
  }]);
  assert.equal(calls, 3);
  assert.equal(distinct.pendingNotifications, 0);
});

test("pollOnce: dry-run does not retry pending notifications", async () => {
  const prev = { ...snapshotState([heavyRain], []), pending: [pendingEntry()] };
  const outcome = await pollOnce({
    prev,
    sinks: [{ name: "flaky", send: async () => assert.fail("dry-run must not send") }],
    dryRun: true,
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(outcome.pendingNotifications, 1);
  assert.equal(outcome.nextState, prev);
});

test("pending destination identity: changed webhook holds, original delivers once", async () => {
  const urlA = "https://discord.example.invalid/webhook/SECRET-A";
  const urlB = "https://discord.example.invalid/webhook/SECRET-B";
  let status = 500;
  const callsA = [];
  const callsB = [];
  const fetchFor = (calls) => async (url) => {
    calls.push(url);
    return new Response("x", { status });
  };
  const sinkA = createDiscordSink(urlA, { fetchFn: fetchFor(callsA) }).data;
  const sinkB = createDiscordSink(urlB, { fetchFn: fetchFor(callsB) }).data;
  // Opaque sha256 identity: stable per destination, distinct across
  // destinations, and never the raw credential URL.
  assert.match(sinkA.destinationId, /^[0-9a-f]{64}$/);
  assert.equal(
    createDiscordSink(urlA, { fetchFn: fetchFor([]) }).data.destinationId,
    sinkA.destinationId,
  );
  assert.notEqual(sinkB.destinationId, sinkA.destinationId);

  const logs = [];
  const first = await pollOnce({
    prev: snapshotState([], []),
    sinks: [sinkA],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T00:00:00.000Z"),
    log: (line) => logs.push(line),
  });
  assert.equal(first.pendingNotifications, 1);
  assert.equal(first.nextState.pending[0].sink, "discord");
  assert.equal(first.nextState.pending[0].sinkDestinationId, sinkA.destinationId);
  assert.equal(first.nextState.pending[0].attempts, 1);
  // Neither state nor logs carry the webhook URL / secret.
  assert.doesNotMatch(serializeState(first.nextState), /SECRET-A/);
  assert.doesNotMatch(logs.join("\n"), /SECRET-A/);
  const parsed = parseState(serializeState(first.nextState));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.pending, first.nextState.pending);

  // Same sink name, different destination: held, not delivered, no
  // attempt charged, no failure recorded.
  status = 200;
  logs.length = 0;
  const held = await pollOnce({
    prev: first.nextState,
    sinks: [sinkB],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: (line) => logs.push(line),
  });
  assert.equal(callsB.length, 0);
  assert.equal(held.pendingNotifications, 1);
  assert.equal(held.sinkFailures.length, 0);
  assert.equal(held.nextState.pending[0].attempts, 1);
  assert.equal(held.nextState.pending[0].sinkDestinationId, sinkA.destinationId);
  assert.match(logs.join("\n"), /held.*destination changed or identity unproven/);
  assert.doesNotMatch(logs.join("\n"), /SECRET/);

  // Dry-run says would-hold, never would-retry, for a held entry.
  logs.length = 0;
  const dry = await pollOnce({
    prev: held.nextState,
    sinks: [sinkB],
    dryRun: true,
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:30:00.000Z"),
    log: (line) => logs.push(line),
  });
  assert.equal(dry.pendingNotifications, 1);
  assert.match(logs.join("\n"), /would hold pending notification/);
  assert.doesNotMatch(logs.join("\n"), /would retry pending notification/);
  assert.equal(callsB.length, 0);

  // Original destination configured again: delivered exactly once.
  const callsBefore = callsA.length;
  const delivered = await pollOnce({
    prev: held.nextState,
    sinks: [sinkA],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T02:00:00.000Z"),
    log: () => {},
  });
  assert.equal(callsA.length, callsBefore + 1);
  assert.equal(delivered.pendingNotifications, 0);
  assert.equal(delivered.nextState.pending, undefined);
});

test("pending destination identity: legacy queue held, custom sink compat, malformed rejected", async () => {
  const prevWith = (entry) => ({
    ...snapshotState([heavyRain], []),
    pending: [entry],
  });

  // Legacy entry (no sinkDestinationId) against a built-in sink that
  // declares an identity: original destination unproven, so held.
  const calls = [];
  const discord = createDiscordSink(
    "https://discord.example.invalid/webhook/SECRET",
    { fetchFn: recordingFetch(calls) },
  ).data;
  const logs = [];
  const held = await pollOnce({
    prev: prevWith(pendingEntry({ sink: "discord" })),
    sinks: [discord],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: (line) => logs.push(line),
  });
  assert.equal(calls.length, 0);
  assert.equal(held.pendingNotifications, 1);
  assert.equal(held.nextState.pending[0].attempts, 1);
  assert.match(logs.join("\n"), /held.*identity unproven/);

  // Entry with an identity against a same-name sink declaring none:
  // also held (identity cannot be proven).
  let customCalls = 0;
  const unidentified = {
    name: "flaky",
    send: async () => {
      customCalls++;
      return { ok: true };
    },
  };
  const heldCustom = await pollOnce({
    prev: prevWith(pendingEntry({ sinkDestinationId: "a".repeat(64) })),
    sinks: [unidentified],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(customCalls, 0);
  assert.equal(heldCustom.pendingNotifications, 1);

  // Legacy entry + custom sink without identity: name-only matching
  // is preserved for compatibility.
  const delivered = await pollOnce({
    prev: prevWith(pendingEntry()),
    sinks: [unidentified],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(customCalls, 1);
  assert.equal(delivered.pendingNotifications, 0);

  // Malformed sinkDestinationId in state is corrupt, fail-closed;
  // a well-formed one (and its absence) parses.
  const malformed = (pending) =>
    parseState(JSON.stringify({ ...snapshotState([], []), pending })).ok;
  assert.equal(malformed([pendingEntry({ sinkDestinationId: "abc" })]), true);
  assert.equal(malformed([pendingEntry({ sinkDestinationId: "" })]), false);
  assert.equal(malformed([pendingEntry({ sinkDestinationId: "bad\nid" })]), false);
  assert.equal(
    malformed([pendingEntry({ sinkDestinationId: "x".repeat(129) })]),
    false,
  );
  assert.equal(malformed([pendingEntry({ sinkDestinationId: 42 })]), false);

  // withMinUrgency preserves the identity and rejects a malformed one.
  const wrapped = withMinUrgency(discord, "normal");
  assert.equal(wrapped.ok, true);
  assert.equal(wrapped.data.destinationId, discord.destinationId);
  assert.equal(
    withMinUrgency(
      { name: "x", destinationId: "bad\nid", send: async () => ({ ok: true }) },
      "normal",
    ).ok,
    false,
  );

  // Built-in identities: uniform sha256 hex, topic-sensitive for ntfy.
  const ntfyA = createNtfySink("https://ntfy.example.invalid/topic-a", {
    fetchFn: recordingFetch([]),
  }).data;
  const ntfyB = createNtfySink("https://ntfy.example.invalid/topic-b", {
    fetchFn: recordingFetch([]),
  }).data;
  assert.match(ntfyA.destinationId, /^[0-9a-f]{64}$/);
  assert.notEqual(ntfyA.destinationId, ntfyB.destinationId);
  assert.match(createStdoutSink(() => {}).destinationId, /^[0-9a-f]{64}$/);
  assert.match(
    createMacOsSink(async () => ({ code: 0, stderr: "" })).destinationId,
    /^[0-9a-f]{64}$/,
  );
  const slack = createSlackSink(
    "https://hooks.slack.com/services/TMOCK/BMOCK/SECRET-MOCK",
    { fetchFn: recordingFetch([]) },
  ).data;
  assert.match(slack.destinationId, /^[0-9a-f]{64}$/);
});

test("pending destination identity: queued entry for destination A does not suppress B", async () => {
  const idA = "a".repeat(64);
  const idB = "b".repeat(64);
  // The same event is already queued for destination A (held this
  // cycle: only B is configured) and is newly emitted + fails for B.
  // Both entries must coexist; dedupe is per destination.
  const prev = {
    ...snapshotState([], []),
    pending: [
      pendingEntry({ sink: "discord", sinkDestinationId: idA }),
    ],
  };
  const sinkB = {
    name: "discord",
    destinationId: idB,
    send: async () => ({ ok: false, error: "HTTP 500" }),
  };
  const outcome = await pollOnce({
    prev,
    sinks: [sinkB],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(outcome.pendingNotifications, 2);
  assert.deepEqual(
    outcome.nextState.pending.map((entry) => entry.sinkDestinationId),
    [idA, idB],
  );
});

test("config binding: area change re-baselines warnings, quakes still diff", async () => {
  const logs = [];
  // Snapshot taken for 神奈川 with an active warning; next run watches
  // 東京 and sees no warnings. Diffing across configs would fabricate
  // a "解除" (cleared) event; instead warnings re-baseline silently.
  const prev = snapshotState([heavyRain], [quake1], new Date(), {
    area: "神奈川",
  });
  const outcome = await pollOnce({
    prev,
    sinks: [createStdoutSink(() => {})],
    area: "東京",
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: (line) => logs.push(line),
  });
  assert.equal(outcome.configChanged, true);
  assert.deepEqual(outcome.events.map((e) => e.kind), ["quake-new"]);
  assert.deepEqual(outcome.nextState.config, { area: "東京" });
  assert.match(logs.join("\n"), /area configuration changed/);

  // Widening the area must not flood "new" events for warnings that
  // were already active outside the old filter.
  const widened = await pollOnce({
    prev: snapshotState([heavyRain], [], new Date(), { area: "神奈川" }),
    sinks: [createStdoutSink(() => {})],
    fetchWarnings: okWarnings([heavyRain, strongWind]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(widened.configChanged, true);
  assert.deepEqual(widened.events, []);
  assert.deepEqual(widened.nextState.config, {});

  // The cycle after a re-baseline diffs normally under the new config.
  const resumed = await pollOnce({
    prev: outcome.nextState,
    sinks: [createStdoutSink(() => {})],
    area: "東京",
    fetchWarnings: okWarnings([strongWind]),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: () => {},
  });
  assert.equal(resumed.configChanged, false);
  assert.deepEqual(resumed.events.map((e) => e.kind), ["warning-new"]);
});

test("config binding: minScale change re-baselines quakes, warnings still diff", async () => {
  // Lowering the threshold must not flood already-past quakes that
  // were below the old threshold.
  const prev = snapshotState([], [quake1], new Date(), { minScale: 40 });
  const outcome = await pollOnce({
    prev,
    sinks: [createStdoutSink(() => {})],
    minScale: 10,
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: () => {},
  });
  assert.equal(outcome.configChanged, true);
  assert.deepEqual(outcome.events.map((e) => e.kind), ["warning-new"]);
  assert.deepEqual(outcome.nextState.config, { minScale: 10 });

  // Seen-quake tracking covers the full fetched window, including
  // quakes below the notification threshold, and quakesCount counts
  // only those at/above minScale.
  const baseline = await pollOnce({
    prev: null,
    sinks: [createStdoutSink(() => {})],
    minScale: 40,
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: () => {},
  });
  assert.equal(baseline.quakesCount, 1);
  assert.equal(baseline.nextState.quakes.length, 2);
  const again = await pollOnce({
    prev: baseline.nextState,
    sinks: [createStdoutSink(() => {})],
    minScale: 40,
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: () => {},
  });
  assert.deepEqual(again.events, []);
});

test("config binding: legacy state without config re-baselines once", async () => {
  const logs = [];
  const legacy = { ...snapshotState([heavyRain], [quake1]) };
  delete legacy.config;
  const outcome = await pollOnce({
    prev: legacy,
    sinks: [createStdoutSink(() => assert.fail("must not notify"))],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([quake2]),
    log: (line) => logs.push(line),
  });
  assert.equal(outcome.configChanged, true);
  assert.deepEqual(outcome.events, []);
  assert.deepEqual(outcome.nextState.config, {});
  assert.match(logs.join("\n"), /no recorded area\/minScale/);

  // Pending retries still run on a config-change cycle.
  const withPending = {
    ...snapshotState([heavyRain], [], new Date(), { area: "神奈川" }),
    pending: [pendingEntry()],
  };
  const delivered = [];
  const retried = await pollOnce({
    prev: withPending,
    sinks: [
      {
        name: "flaky",
        send: async (event) => {
          delivered.push(event.title);
          return { ok: true };
        },
      },
    ],
    area: "東京",
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.equal(retried.configChanged, true);
  assert.equal(delivered.length, 1);
  assert.equal(retried.pendingNotifications, 0);
});

test("config binding: notifyInitial opts into new-config notifications; state validation", async () => {
  const outcome = await pollOnce({
    prev: snapshotState([], [], new Date(), { area: "神奈川" }),
    sinks: [createStdoutSink(() => {})],
    area: "東京",
    notifyInitial: true,
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(outcome.configChanged, true);
  assert.deepEqual(outcome.events.map((e) => e.kind), ["warning-new"]);

  assert.deepEqual(normalizeWatchConfig({ area: " 神奈川 " }), {
    area: "神奈川",
  });
  // Blank area/municipality is rejected, never silently nationwide.
  assert.throws(() => normalizeWatchConfig({ area: "  " }), /non-empty/);
  assert.throws(() => normalizeWatchConfig({ municipality: "" }), /non-empty/);

  const state = snapshotState([heavyRain], [quake1], new Date(), {
    area: "神奈川",
    minScale: 30,
  });
  const parsed = parseState(serializeState(state));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data, state);
  const malformed = (config) =>
    parseState(JSON.stringify({ ...snapshotState([], []), config })).ok;
  assert.equal(malformed({ area: 1 }), false);
  assert.equal(malformed({ area: "" }), false);
  assert.equal(malformed({ minScale: "30" }), false);
  assert.equal(malformed([]), false);
  assert.equal(malformed({}), true);
});

test("quake window: full window without overlap reports a possible gap", async () => {
  assert.equal(DEFAULT_QUAKE_LIMIT, 100);
  const burst = [3, 4, 5].map((h) => ({
    ...quake1,
    time: `2026-12-09 0${h}:00:00`,
  }));
  const printed = [];
  const outcome = await pollOnce({
    prev: snapshotState([], [quake1]),
    sinks: [createStdoutSink((line) => printed.push(line))],
    quakeLimit: 3,
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes(burst),
    log: () => {},
  });
  assert.equal(outcome.quakeWindowGap, true);
  assert.deepEqual(outcome.events.map((e) => e.kind), [
    "quake-new",
    "quake-new",
    "quake-new",
    "quake-gap",
  ]);
  const gap = outcome.events[3];
  assert.match(gap.title, /取りこぼしの可能性/);
  assert.match(gap.body, /公式情報を確認/);
  // Attribution + disclaimer ride along like every other event.
  assert.match(printed[3], /出典: P2P地震情報/);
  assert.match(printed[3], /公式の緊急速報の代替ではありません/);

  // Next cycle overlaps the new snapshot: no repeated gap notice.
  const next = await pollOnce({
    prev: outcome.nextState,
    sinks: [createStdoutSink(() => {})],
    quakeLimit: 3,
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes(burst),
    log: () => {},
  });
  assert.equal(next.quakeWindowGap, false);
  assert.deepEqual(next.events, []);
});

test("quake window: overlap, non-full window, and baseline are not gaps", async () => {
  const prev = snapshotState([], [quake1]);
  const run = (quakes, extra = {}) =>
    pollOnce({
      prev,
      sinks: [createStdoutSink(() => {})],
      quakeLimit: 3,
      fetchWarnings: okWarnings([]),
      fetchQuakes: okQuakes(quakes),
      log: () => {},
      ...extra,
    });
  // Full window, but a previously seen quake is in it: continuity.
  const overlap = await run([quake2, { ...quake1, time: "2026-12-09 02:00:00" }, quake1]);
  assert.equal(overlap.quakeWindowGap, false);
  // Window not full: the API served everything it has, no slide-past.
  const notFull = await run([quake2]);
  assert.equal(notFull.quakeWindowGap, false);
  assert.deepEqual(notFull.events.map((e) => e.kind), ["quake-new"]);
  // First run cannot judge continuity.
  const baseline = await pollOnce({
    prev: null,
    sinks: [createStdoutSink(() => {})],
    quakeLimit: 2,
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([quake2, quake1]),
    log: () => {},
  });
  assert.equal(baseline.quakeWindowGap, false);
  assert.deepEqual(baseline.events, []);
});

test("pollOnce: invalid minScale/quakeLimit fails closed, state unchanged", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  for (const extra of [{ minScale: Number.NaN }, { quakeLimit: Number.NaN }]) {
    const outcome = await pollOnce({
      prev,
      sinks: [createStdoutSink(() => assert.fail("must not notify"))],
      fetchWarnings: okWarnings([]),
      fetchQuakes: okQuakes([quake2]),
      log: () => {},
      ...extra,
    });
    assert.equal(outcome.status, "fetch-failed");
    assert.equal(outcome.nextState, prev);
    assert.match(outcome.errors[0], /invalid configuration/);
  }
});

test("entry validation: normalizeWatchConfig/resolveIntervalSec reject wrong types", () => {
  assert.throws(() => normalizeWatchConfig(null), TypeError);
  assert.throws(() => normalizeWatchConfig({ area: 123 }), TypeError);
  assert.throws(() => normalizeWatchConfig({ minScale: Number.NaN }), TypeError);
  assert.throws(() => normalizeWatchConfig({ minScale: "30" }), TypeError);
  assert.deepEqual(normalizeWatchConfig({ minScale: 30 }), { minScale: 30 });
  // Explicit null is invalid input, not a silent default.
  assert.equal(resolveIntervalSec(null).ok, false);
  assert.equal(resolveIntervalSec("300").ok, false);
  assert.equal(resolveIntervalSec(undefined).data, 300);
});

test("entry validation: pollOnce rejects malformed options, state untouched", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  const base = {
    prev,
    sinks: [createStdoutSink(() => assert.fail("must not notify"))],
    fetchWarnings: () => assert.fail("must not fetch"),
    fetchQuakes: () => assert.fail("must not fetch"),
    log: () => {},
  };
  const badOptions = [
    null,
    { ...base, sinks: undefined },
    { ...base, sinks: [{ name: "x" }] },
    { ...base, area: 123 },
    { ...base, lang: "fr" },
    { ...base, dryRun: "yes" },
    { ...base, notifyInitial: 1 },
    { ...base, log: "loud" },
    { ...base, prev: { version: 1, warnings: [] } },
    { ...base, prev: "state" },
  ];
  for (const options of badOptions) {
    const outcome = await pollOnce(options);
    assert.equal(outcome.status, "fetch-failed", JSON.stringify(options));
    assert.match(outcome.errors[0], /invalid configuration/);
    assert.deepEqual(outcome.events, []);
  }
  // Malformed fetcher Results are that source's failure (partial),
  // not a crash and not a whole-cycle halt; the healthy sources and
  // tsunami still advance while the malformed source's snapshot is
  // kept. A malformed now() remains a whole-cycle config failure.
  for (const extra of [
    { fetchWarnings: async () => ({ ok: true, data: {}, source: warnSource }),
      fetchQuakes: okQuakes([]) },
    { fetchWarnings: okWarnings([]), fetchQuakes: async () => null },
  ]) {
    const outcome = await pollOnce({ ...base, ...extra });
    assert.equal(outcome.status, "partial");
    assert.equal(outcome.failedSources.length, 1);
    assert.equal(outcome.nextState.tsunami.state, "no-bulletin-in-feed");
  }
  const badNow = await pollOnce({
    ...base,
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    now: () => new Date(Number.NaN),
  });
  assert.equal(badNow.status, "fetch-failed");
  assert.equal(badNow.nextState, prev);
});

test("entry validation: watchLoop rejects NaN maxCycles and empty statePath up front", async () => {
  const base = {
    sinks: [createStdoutSink(() => {})],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    sleep: async () => {},
    log: () => {},
  };
  for (const extra of [
    { maxCycles: Number.NaN },
    { maxCycles: 0 },
    { maxCycles: 1.5 },
    { statePath: "" },
    { statePath: 123 },
    { intervalSec: null },
    { lang: "fr" },
    { sleep: 5 },
  ]) {
    const res = await watchLoop({ ...base, ...extra });
    assert.equal(res.ok, false, JSON.stringify(extra));
    assert.equal(res.error.kind, "invalid-input");
  }
  const okRes = await watchLoop({ ...base, maxCycles: 1 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.data.cycles, 1);
});

test("entry validation: state file paths and malformed state fail closed", async () => {
  assert.equal((await loadStateFile("")).error.kind, "invalid-input");
  assert.equal((await loadStateFile(null)).error.kind, "invalid-input");
  assert.equal(parseState(123).ok, false);
  const dir = await mkdtemp(join(tmpdir(), "skj-watch-"));
  const path = join(dir, "state.json");
  assert.equal((await saveStateFile(path, undefined)).error.kind, "invalid-input");
  assert.equal((await saveStateFile(path, { version: 1 })).error.kind, "invalid-input");
  // Nothing was written: a later load is still a clean first run.
  const loaded = await loadStateFile(path);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.data, null);
});

test("entry validation: sink factories and formatEventMessage reject wrong types", async () => {
  assert.throws(() => createStdoutSink("write"), TypeError);
  assert.throws(() => createMacOsSink("run"), TypeError);
  const throwing = createStdoutSink(() => { throw new Error("disk full"); });
  const event = {
    kind: "quake-new", key: "k", title: "t", body: "b", source: quakeSource,
  };
  assert.equal((await throwing.send(event)).ok, false);
  assert.equal(createNtfySink(123).ok, false);
  assert.equal(createNtfySink("https://ntfy.sh/topic", null).ok, false);
  assert.equal(
    createNtfySink("https://ntfy.sh/topic", { timeoutMs: null }).ok, false);
  assert.equal(
    createDiscordSink("https://example.invalid/hook", { fetchFn: "fetch" }).ok,
    false);
  const badFetch = createNtfySink("https://ntfy.sh/topic", {
    fetchFn: async () => null,
  });
  assert.equal(badFetch.ok, true);
  assert.equal((await badFetch.data.send(event)).ok, false);
  const badRunner = createMacOsSink(async () => null);
  assert.equal((await badRunner.send(event)).ok, false);
  assert.throws(() => formatEventMessage(null), TypeError);
  assert.throws(() => formatEventMessage({ ...event, locale: "fr" }), TypeError);
  assert.throws(
    () => formatEventMessage({ ...event, source: { name: "x", url: "u", retrievedAt: "" } }),
    TypeError);
});

test("garbage attribution never reaches a notification (fail-closed)", async () => {
  const garbageSources = [
    { name: "", url: "", retrievedAt: "garbage" },
    { name: "気象庁", url: "https://example.invalid/", retrievedAt: "garbage" },
    { name: "", url: "https://example.invalid/", retrievedAt: "2026-12-09T00:00:00.000Z" },
    { name: "気象庁", url: "", retrievedAt: "2026-12-09T00:00:00.000Z" },
    { name: "気象庁", url: "https://example.invalid/", retrievedAt: "" },
    null,
    undefined,
  ];
  for (const source of garbageSources) {
    // formatEventMessage refuses to render it.
    assert.throws(
      () => formatEventMessage({ kind: "warning-new", key: "k", title: "t", body: "b", source }),
      TypeError,
      JSON.stringify(source),
    );
    // diffState refuses to build events carrying it.
    assert.throws(
      () => diffState(null, [heavyRain], [], { warnings: source, quakes: quakeSource }, { notifyInitial: true }),
      TypeError,
      JSON.stringify(source),
    );
  }

  // An injected fetcher returning ok with garbage attribution is a
  // malformed Result: that source fails (partial), its snapshot is
  // not advanced, no warning events; tsunami still baselines.
  const outcome = await pollOnce({
    prev: null,
    sinks: [],
    log: () => {},
    fetchWarnings: async () => ({
      ok: true,
      data: { warnings: [heavyRain], areas: [] },
      source: { name: "", url: "", retrievedAt: "garbage" },
      disclaimer: "d",
    }),
    fetchQuakes: async () => ({
      ok: true, data: [], source: quakeSource, disclaimer: "d",
    }),
  });
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.failedSources, ["warnings"]);
  assert.deepEqual(outcome.events, []);
  assert.deepEqual(outcome.nextState.warnings, {});
  assert.equal(outcome.nextState.baselined.warnings, false);
  assert.equal(outcome.nextState.tsunami.state, "no-bulletin-in-feed");

  // A restored pending notification with garbage attribution makes
  // the whole state file malformed instead of being re-sent.
  const state = snapshotState([heavyRain], [quake1]);
  state.pending = [{
    sink: "stdout",
    attempts: 1,
    firstFailedAt: "2026-12-09T00:00:00.000Z",
    lastError: "boom",
    event: {
      kind: "warning-new", key: "k", title: "t", body: "b",
      source: { name: "", url: "", retrievedAt: "garbage" },
    },
  }];
  assert.equal(parseState(serializeState(state)).ok, false);
});

test("Q-01 slice 59: malformed quake elements fail only the quake source", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  const malformed = [
    Array(1),
    [null],
    ["quake"],
    [{ ...quake2, time: "" }],
    [{ ...quake2, time: 123 }],
    [{ ...quake2, maxScale: "40" }],
    [{ ...quake2, maxScale: Infinity }],
    [{ ...quake2, maxScaleLabel: undefined }],
    [{ ...quake2, magnitude: {} }],
    [{ ...quake2, tsunami: 123 }],
    [{ ...quake2, lat: Number.POSITIVE_INFINITY }],
  ];
  for (const quakes of malformed) {
    const outcome = await pollOnce({
      prev, sinks: [], log: () => {},
      fetchWarnings: okWarnings([heavyRain, strongWind]),
      fetchQuakes: okQuakes(quakes),
    });
    // The quake source fails closed: its seen snapshot is kept and
    // no quake event is fabricated, while warnings still notify.
    assert.equal(outcome.status, "partial", JSON.stringify(quakes));
    assert.deepEqual(outcome.failedSources, ["quakes"]);
    assert.deepEqual(outcome.nextState.quakes, prev.quakes);
    assert.deepEqual(outcome.events.map((e) => e.kind), ["warning-new"]);
    assert.match(outcome.errors.join("\n"), /quakes fetcher returned a malformed/);
  }
  // What core and hand-built fetchers legitimately emit still
  // passes: unknown intensity (-1), an unrecognized tsunami string
  // (reads as unknown, never as no-tsunami), a finite non-standard
  // scale (fails upward), slash-format time, missing optionals.
  const unknownScale = {
    time: "2026/12/09 02:00:00", maxScale: -1,
    maxScaleLabel: "震度不明", tsunami: "FutureValue",
  };
  const oddScale = { ...quake2, time: "2026-12-09 03:00:00", maxScale: 35 };
  const outcome = await pollOnce({
    prev, sinks: [], log: () => {},
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([unknownScale, oddScale]),
  });
  assert.deepEqual(outcome.failedSources, []);
  assert.deepEqual(outcome.events.map((e) => e.kind), ["quake-new", "quake-new"]);
  assert.equal(outcome.events[0].urgency, "normal");
  for (const maxScale of [undefined, Number.NaN]) {
    const unknown = { ...unknownScale, maxScale };
    const mixed = await pollOnce({
      prev, sinks: [], log: () => {},
      fetchWarnings: okWarnings([heavyRain]),
      fetchQuakes: okQuakes([unknown, oddScale, quake1]),
    });
    assert.deepEqual(mixed.failedSources, []);
    assert.deepEqual(mixed.events.map((e) => e.kind), ["quake-new", "quake-new"]);
    assert.equal(mixed.events[0].urgency, "normal");
    const saved = parseState(serializeState(mixed.nextState));
    assert.equal(saved.ok, true);
    assert.deepEqual(diffState(saved.data, [heavyRain], [unknown, oddScale, quake1], sources), []);
  }
});

test("Q-01 slice 60: malformed warning elements fail only the warning source", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  const malformed = [
    Array(1),
    [{ ...strongWind, kindName: "" }],
    [{ ...strongWind, areaName: "  " }],
    [{ ...strongWind, status: 123 }],
    [{ ...strongWind, announcedAt: 123 }],
    [{ ...strongWind, kindCode: 3 }],
    [{ ...strongWind, kindCode: "", areaCode: " " }],
  ];
  for (const warnings of malformed) {
    const outcome = await pollOnce({
      prev, sinks: [], log: () => {},
      fetchWarnings: okWarnings(warnings),
      fetchQuakes: okQuakes([quake2, quake1]),
    });
    // Warnings fail closed (snapshot kept, no fabricated new/cleared
    // event) while the quake source still notifies.
    assert.equal(outcome.status, "partial", JSON.stringify(warnings));
    assert.deepEqual(outcome.failedSources, ["warnings"]);
    assert.deepEqual(outcome.nextState.warnings, prev.warnings);
    assert.deepEqual(outcome.events.map((e) => e.kind), ["quake-new"]);
  }
  // A coverage area with a blank name is malformed the same way.
  const blankArea = await pollOnce({
    prev, sinks: [], log: () => {},
    fetchWarnings: async () => ({
      ok: true,
      data: { warnings: [heavyRain], areas: [{ name: "", code: "140000" }] },
      source: warnSource,
    }),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.deepEqual(blankArea.failedSources, ["warnings"]);
  assert.deepEqual(blankArea.nextState.warnings, prev.warnings);
  for (const extra of [{ areas: Array(1) }, { municipalities: Array(1) },
    { municipalityWarnings: Array(1) }, { areaFilter: { matchedAreas: Array(1) } },
    { municipalityFilter: { matchedMunicipalities: Array(1) } }]) {
    const sparse = await pollOnce({
      prev, sinks: [], log: () => {},
      fetchWarnings: async () => ({ ok: true, data: { warnings: [], ...extra }, source: warnSource }),
      fetchQuakes: okQuakes([quake2, quake1]),
    });
    assert.deepEqual(sparse.failedSources, ["warnings"]);
    assert.deepEqual(sparse.nextState.warnings, prev.warnings);
    assert.deepEqual(sparse.events.map((e) => e.kind), ["quake-new"]);
  }
  // Unknown status wording and a non-ISO announcedAt string still
  // pass: they are display/identity fields, never judged here.
  const outcome = await pollOnce({
    prev, sinks: [], log: () => {},
    fetchWarnings: okWarnings([
      heavyRain,
      { ...strongWind, status: "未知の状態", announcedAt: "2026/12/09 01:00" },
    ]),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.deepEqual(outcome.failedSources, []);
  assert.deepEqual(outcome.events.map((e) => e.kind), ["warning-new"]);
});

test("Q-09: rejecting invalid warning text leaves a writable snapshot and allows the next poll", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-warning-text-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const prev = snapshotState([heavyRain], [quake1], new Date("2026-12-09T00:01:00Z"));
  const settings = { sinks: [], log: () => {}, now: at("2026-12-09T01:10:00Z") };
  const invalid = await pollOnce({
    ...settings, prev,
    fetchWarnings: okWarnings([{ ...strongWind, status: "発表\u0000" }]),
    fetchQuakes: okQuakes([quake2, quake1]),
  });
  assert.deepEqual(invalid.failedSources, ["warnings"]);
  assert.deepEqual(invalid.events.map((e) => e.kind), ["quake-new"]);
  assert.deepEqual(invalid.nextState.warnings, prev.warnings);
  assert.equal((await saveStateFile(path, invalid.nextState)).ok, true);
  const restored = await loadStateFile(path);
  assert.equal(restored.ok, true);
  const good = await pollOnce({
    ...settings, prev: restored.data, now: at("2026-12-09T01:12:00Z"),
    fetchWarnings: async () => {
      const publication = "2026-12-09T01:11:00Z";
      const result = await okWarnings([heavyRain, { ...strongWind, status: "発表\r\n\t補足" }])();
      return { ...result, data: { ...result.data, reportDateTime: publication, controlDateTime: publication },
        source: { ...result.source, publishedAt: publication } };
    },
    fetchQuakes: okQuakes([quake2, quake1]),
  });
  assert.deepEqual(good.failedSources, []);
  assert.deepEqual(good.events.map((e) => e.kind), ["warning-new"]);
  assert.match(good.events[0].body, /発表\r\n\t補足/);
  assert.equal((await saveStateFile(path, good.nextState)).ok, true);
});

test("Q-09: invalid warning config and sink names are refused before fetch", async () => {
  for (const config of [{ area: "神奈川\u0000" }, { municipality: "横浜\u0000" }]) {
    assert.throws(() => normalizeWatchConfig(config), TypeError);
  }
  let fetched = 0;
  for (const extra of [
    { area: "神奈川\u0000" }, { municipality: "横浜\u0000" },
    { sinks: [{ name: "fixture\u0000", send: async () => { assert.fail("unexpected send"); } }] },
  ]) {
    const prev = snapshotState([heavyRain], [quake1]);
    const outcome = await pollOnce({
      prev, sinks: [], log: () => {},
      fetchWarnings: async () => { fetched++; return okWarnings([heavyRain])(); },
      ...extra,
    });
    assert.equal(outcome.status, "fetch-failed");
    assert.equal(outcome.nextState, prev);
  }
  assert.equal(fetched, 0);
});

test("Q-09: an opaque quake identity survives failed delivery, persistence and retry", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-quake-identity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "state.json");
  const quake = { ...quake2, hypocenterName: "非表示\u0000地域" };
  const delivered = [];
  let available = false;
  const sink = {
    name: "fixture",
    send: async (event) => {
      if (!available) return { ok: false, error: "offline" };
      delivered.push({ key: event.key, display: formatEventMessage(event) });
      return { ok: true };
    },
  };
  const settings = {
    sinks: [sink], log: () => {}, fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake, quake1]),
  };
  const first = await pollOnce({
    ...settings, prev: snapshotState([heavyRain], [quake1]),
    now: at("2026-12-09T01:00:00Z"),
  });
  const [entry] = first.nextState.pending;
  assert.ok(entry.event.key.startsWith(quakeKey(quake)));
  assert.equal((await saveStateFile(statePath, first.nextState)).ok, true);
  const loaded = await loadStateFile(statePath);
  assert.equal(loaded.ok, true);
  available = true;
  const second = await pollOnce({
    ...settings, prev: loaded.data, now: at("2026-12-09T01:01:00Z"),
  });
  assert.deepEqual(second.events, []);
  assert.equal(second.pendingNotifications, 0);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].key, entry.event.key);
  assert.doesNotMatch(delivered[0].display, /非表示|地域|\u0000/);
  assert.match(delivered[0].display, /震度4|津波/);
});

test("Q-01 slice 61: diffState/snapshotState refuse malformed warning/quake entries", () => {
  // Direct callers get the same fail-closed rule pollOnce applies
  // to injected fetchers (and that diffState/snapshotState already
  // apply to tsunami/typhoon/tornado/rain/volcano data): a malformed
  // entry is a loud TypeError, never a crash deep in the diff or a
  // snapshot under a fabricated identity.
  for (const warnings of [Array(1), [null], [{ ...heavyRain, kindName: "" }], [{ ...heavyRain, status: 1 }]]) {
    assert.throws(() => diffState(null, warnings, [], sources), TypeError);
    assert.throws(() => snapshotState(warnings, []), TypeError);
  }
  for (const quakes of [Array(1), [null], [{ ...quake1, maxScale: "30" }], [{ ...quake1, time: "" }]]) {
    assert.throws(() => diffState(null, [], quakes, sources), TypeError);
    assert.throws(() => snapshotState([], quakes), TypeError);
  }
  assert.throws(() => snapshotState(null, []), TypeError);
  assert.throws(() => diffState(null, [], null, sources), TypeError);
  // diffState's designed unknown-intensity tolerance is preserved:
  // missing/NaN maxScale still notifies at normal urgency, while
  // snapshotState preserves the normalized unknown severity (-1).
  for (const maxScale of [undefined, Number.NaN]) {
    const events = diffState(
      null, [], [{ ...quake1, maxScale, maxScaleLabel: "震度?" }],
      sources, { notifyInitial: true },
    );
    assert.equal(events[0].urgency, "normal");
    assert.match(snapshotState([], [{ ...quake1, maxScale }]).quakes[0], /#rev:-1,/);
  }
  // Well-formed entries, including unknown status/tsunami wording,
  // still diff and snapshot as before.
  const odd = { ...quake1, tsunami: "FutureValue" };
  assert.deepEqual(diffState(null, [heavyRain], [odd], sources), []);
  assert.equal(snapshotState([heavyRain], [odd]).quakes.length, 1);
});

test("legacy custom sink identity can still deliver its persisted pending event", async () => {
  const name = "自宅".repeat(70);
  const prev = snapshotState([heavyRain], [quake1]);
  const fixedNow = new Date("2026-12-09T03:00:00Z");
  const sent = [];
  const sink = { name, send: async () => ({ ok: false, error: "offline" }) };
  const first = await pollOnce({
    prev, sinks: [sink], now: () => fixedNow, log: () => {},
    fetchWarnings: okWarnings([heavyRain, strongWind]), fetchQuakes: okQuakes([quake1]),
  });
  assert.equal(first.nextState.pending.length, 1);
  const loaded = parseState(serializeState(first.nextState));
  assert.equal(loaded.ok, true);
  const good = { ...sink, send: async (event) => { sent.push(event); return { ok: true }; } };
  const second = await pollOnce({
    prev: loaded.data, sinks: [good],
    now: () => new Date(fixedNow.getTime() + 60_000), log: () => {},
    fetchWarnings: okWarnings([heavyRain, strongWind]), fetchQuakes: okQuakes([quake1]),
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "warning-new");
  assert.equal((second.nextState.pending ?? []).length, 0);
  assert.equal(withMinUrgency(good, "normal").ok, true);
  assert.equal((await sendTestNotification([good])).ok, true);
});

test("Q-01 slice 63: a throwing or invalid now() skips the cycle without fetching", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  let fetched = 0;
  for (const now of [
    () => { throw new Error("clock broken"); },
    () => new Date("garbage"),
    () => null,
    () => undefined,
    () => "2026-12-09T01:00:00.000Z",
  ]) {
    const outcome = await pollOnce({
      prev, sinks: [], log: () => {}, now,
      fetchWarnings: async () => { fetched++; return okWarnings([])(); },
      fetchQuakes: async () => { fetched++; return okQuakes([])(); },
    });
    assert.equal(outcome.status, "fetch-failed");
    assert.equal(outcome.nextState, prev);
    assert.deepEqual(outcome.events, []);
    assert.match(outcome.errors.join("\n"), /now\(\) must return a valid Date/);
  }
  assert.equal(fetched, 0);
});

test("Q-01 slice 64: snapshotState refuses malformed tsunami/typhoon data", () => {
  const now = new Date("2026-12-09T01:00:00.000Z");
  // Malformed tsunami data must not become a fabricated "none"
  // snapshot (false all-clear baseline); malformed typhoon data
  // must fail loudly here, not crash inside the snapshot builder.
  for (const tsunami of [
    { state: "none", areas: "x" },
    { state: "no-bulletin-in-feed", areas: [] },
    null,
    "none",
  ]) {
    assert.throws(
      () => snapshotState([], [], now, {}, tsunami),
      /tsunami must carry well-formed TsunamiData/,
      JSON.stringify(tsunami),
    );
  }
  for (const typhoons of [
    { state: "no-bulletin-in-feed", typhoons: "x" },
    { ...noTyphoonsData, activeCount: 1 },
    null,
  ]) {
    assert.throws(
      () => snapshotState([], [], now, {}, undefined, typhoons),
      /typhoons must carry well-formed TyphoonsData/,
      JSON.stringify(typhoons),
    );
  }
  // Well-formed data (the core shapes) still snapshots as before.
  const state = snapshotState([], [], now, {}, noTsunamiData, noTyphoonsData);
  assert.equal(state.tsunami.state, "no-bulletin-in-feed");
  assert.deepEqual(state.typhoons, {});
  assert.equal(state.typhoonsCheckedAt, now.toISOString());
  // Omitting both keeps the legacy snapshot shape.
  const legacy = snapshotState([], [], now);
  assert.equal("tsunami" in legacy, false);
  assert.equal("typhoons" in legacy, false);
});

test("Q-01 slice 65: a throwing log() never crashes the cycle or loop", async () => {
  const throwingLog = () => { throw new Error("EPIPE"); };
  // Invalid-configuration path logs before returning.
  const invalid = await pollOnce({
    prev: null, sinks: [], area: "  ", log: throwingLog,
    fetchWarnings: okWarnings([]), fetchQuakes: okQuakes([]),
  });
  assert.equal(invalid.status, "fetch-failed");
  assert.match(invalid.errors.join("\n"), /invalid configuration/);
  // A normal cycle still diffs and dispatches despite the logger.
  const received = [];
  const sink = { name: "x", send: async (e) => { received.push(e); return { ok: true }; } };
  const prev = snapshotState([], []);
  const outcome = await pollOnce({
    prev, sinks: [sink], log: throwingLog,
    fetchWarnings: okWarnings([heavyRain]), fetchQuakes: okQuakes([]),
  });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.events.length, 1);
  assert.equal(received.length, 1);
  // The loop likewise completes its cycle summary logging.
  const loop = await watchLoop({
    sinks: [], log: throwingLog, maxCycles: 1,
    fetchWarnings: okWarnings([]), fetchQuakes: okQuakes([]),
  });
  assert.equal(loop.ok, true);
  assert.equal(loop.data.cycles, 1);
  // An ordinary logger still receives the lines.
  const lines = [];
  await pollOnce({
    prev: null, sinks: [], area: "  ", log: (line) => lines.push(line),
    fetchWarnings: okWarnings([]), fetchQuakes: okQuakes([]),
  });
  assert.match(lines.join("\n"), /invalid configuration/);
});

test("Q-01 slice 66: fetchDeadlineMs above the setTimeout ceiling is rejected", async () => {
  let fetched = 0;
  const fetchWarnings = async () => { fetched++; return okWarnings([])(); };
  // 2^31 ms would overflow setTimeout into a ~1ms deadline and fail
  // every source; reject it as configuration before fetching.
  for (const fetchDeadlineMs of [2_147_483_648, 99_999_999_999]) {
    const outcome = await pollOnce({
      prev: null, sinks: [], log: () => {}, fetchDeadlineMs,
      fetchWarnings, fetchQuakes: okQuakes([]),
    });
    assert.equal(outcome.status, "fetch-failed");
    assert.match(outcome.errors.join("\n"), /fetchDeadlineMs must be/);
  }
  assert.equal(fetched, 0);
  // The ceiling itself, and ordinary values, still work as before.
  for (const fetchDeadlineMs of [2_147_483_647, 30_000]) {
    const outcome = await pollOnce({
      prev: null, sinks: [], log: () => {}, fetchDeadlineMs,
      fetchWarnings, fetchQuakes: okQuakes([]),
    });
    assert.equal(outcome.status, "ok");
  }
  assert.equal(fetched, 2);
});

test("Q-01 slice 67: a throwing sleep stops watchLoop as an error value", async () => {
  const lines = [];
  let polls = 0;
  const result = await watchLoop({
    sinks: [], intervalSec: 60, maxCycles: 5,
    log: (line) => lines.push(line),
    sleep: async () => { throw new Error("sleep broken"); },
    fetchWarnings: async () => { polls++; return okWarnings([])(); },
    fetchQuakes: okQuakes([]),
  });
  // No raw throw, no tight retry loop: exactly one cycle ran, then
  // the loop stopped loudly.
  assert.equal(result.ok, false);
  assert.match(result.error.message, /sleep failed after 1 cycle/);
  assert.match(result.error.message, /sleep broken/);
  assert.equal(polls, 1);
  assert.match(lines.join("\n"), /sleep failed/);
  // An ordinary sleep still paces the loop as before.
  let slept = 0;
  const okResult = await watchLoop({
    sinks: [], intervalSec: 60, maxCycles: 2, log: () => {},
    sleep: async () => { slept++; },
    fetchWarnings: okWarnings([]), fetchQuakes: okQuakes([]),
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.data.cycles, 2);
  assert.equal(slept, 1);
});

test("Q-01 slice 69: null options and invalid now fail consistently at entry points", async () => {
  // diffState options: clear TypeError, not a property-access crash.
  for (const options of [null, [], "x"]) {
    assert.throws(
      () => diffState(null, [], [], sources, options),
      /options must be an object/,
      JSON.stringify(options),
    );
  }
  assert.deepEqual(diffState(null, [], [], sources, {}), []);
  // snapshotState now: clear TypeError for invalid/non-Date values.
  for (const now of [new Date("garbage"), "2026-12-09T01:00:00.000Z", null, 0]) {
    assert.throws(
      () => snapshotState([], [], now),
      /now must be a valid Date/,
      String(now),
    );
  }
  assert.equal(
    snapshotState([], [], new Date("2026-12-09T01:00:00.000Z")).updatedAt,
    "2026-12-09T01:00:00.000Z",
  );
  // sendTestNotification options: an error value, never a throw;
  // a bogus minUrgency tier is rejected before sending, as in pollOnce.
  let sent = 0;
  const sink = { name: "x", send: async () => { sent++; return { ok: true }; } };
  for (const options of [null, [], "x"]) {
    const result = await sendTestNotification([sink], options);
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.match(result.error.message, /options must be an object/);
  }
  const bogus = await sendTestNotification([{ ...sink, minUrgency: "bogus" }]);
  assert.equal(bogus.ok, false);
  assert.equal(sent, 0);
  const okResult = await sendTestNotification([sink], {});
  assert.equal(okResult.ok, true);
  assert.equal(sent, 1);
});

test("Q-01 slice 70: diffState boolean options must be booleans", () => {
  const prev = snapshotState([heavyRain], [quake1]);
  for (const key of [
    "notifyInitial", "warningsBaseline", "quakesBaseline",
    "tsunamiBaseline", "typhoonsBaseline", "tornadoBaseline",
    "shortHeavyRainBaseline", "volcanoBaseline",
  ]) {
    for (const value of ["false", "true", 0, 1, null]) {
      assert.throws(
        () => diffState(prev, [], [quake1], sources, { [key]: value }),
        new RegExp(`${key} must be a boolean`),
        `${key}=${JSON.stringify(value)}`,
      );
    }
  }
  // Real booleans keep their meaning: baseline suppresses the
  // cleared event, false/absent diffs normally.
  assert.deepEqual(
    diffState(prev, [], [quake1], sources, { warningsBaseline: true }),
    [],
  );
  assert.deepEqual(
    diffState(prev, [], [quake1], sources, { warningsBaseline: false })
      .map((e) => e.kind),
    ["warning-cleared"],
  );
});

test("poll and test notification reject duplicate sink identities before side effects", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  let fetched = 0;
  let sent = 0;
  const sink = (destinationId) => ({
    name: "x",
    ...(destinationId === undefined ? {} : { destinationId }),
    send: async () => { sent++; return { ok: true }; },
  });
  for (const [sinks, expected] of [
    [[sink(), sink()], /duplicate name[/]destinationId/],
    [[sink("a"), sink("a")], /duplicate name[/]destinationId/],
    [Array(1), /sinks/],
  ]) {
    const outcome = await pollOnce({
      prev, sinks,
      fetchWarnings: async () => { fetched++; return okWarnings([])(); },
      fetchQuakes: async () => { fetched++; return okQuakes([])(); },
      log: () => {},
    });
    assert.equal(outcome.status, "fetch-failed");
    assert.match(outcome.errors[0], expected);
    assert.equal(outcome.nextState, prev);
    const testResult = await sendTestNotification(sinks);
    assert.equal(testResult.ok, false);
    assert.equal(testResult.error.kind, "invalid-input");
  }
  assert.equal(fetched, 0);
  assert.equal(sent, 0);
  const sinks = [sink(), sink("a"), sink("b")];
  const outcome = await pollOnce({
    prev, sinks, fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake1]), log: () => {},
  });
  assert.equal(outcome.status, "ok");
  const sentBeforeTest = sent;
  assert.equal((await sendTestNotification(sinks)).ok, true);
  assert.equal(sent - sentBeforeTest, 3);
});

test("sendTestNotification sends a labelled test event to every sink", async () => {
  const received = [];
  const sinks = [
    { name: "a", send: async (e) => { received.push(e); return { ok: true }; } },
    { name: "b", send: async () => ({ ok: false, error: "boom" }) },
    { name: "c", send: async () => { throw new Error("thrown"); } },
  ];
  const res = await sendTestNotification(sinks, {
    now: new Date("2026-12-09T01:00:00.000Z"),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data.sent, ["a"]);
  assert.deepEqual(res.data.failures, [
    { sink: "b", error: "boom" },
    { sink: "c", error: "thrown" },
  ]);
  assert.equal(received[0].kind, "test");
  assert.match(received[0].title, /テスト通知/);
  assert.match(received[0].body, /実際の警報・地震ではありません/);
  assert.match(formatEventMessage(received[0]), /出典: safety-kit-jp watcher/);
});

test("sendTestNotification validates sinks/locale/now fail-closed", async () => {
  for (const bad of [[], null, [{ name: "x" }], [{ send: async () => ({ ok: true }) }]]) {
    const res = await sendTestNotification(bad);
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.error.kind, "invalid-input");
  }
  const sink = [{ name: "a", send: async () => ({ ok: true }) }];
  assert.equal((await sendTestNotification(sink, { locale: "xx" })).ok, false);
  assert.equal((await sendTestNotification(sink, { now: new Date("bad") })).ok, false);
});

test("urgency: warning events map level to tier, cleared is calmer", () => {
  const warn = (kindName) => ({ ...heavyRain, kindName });
  const newUrgency = (kindName) =>
    diffState(null, [warn(kindName)], [], sources, { notifyInitial: true })[0]
      .urgency;
  assert.equal(newUrgency("大雨特別警報"), "critical");
  assert.equal(newUrgency("大津波警報"), "critical");
  assert.equal(newUrgency("大雨警報"), "normal");
  assert.equal(newUrgency("土砂災害警戒情報"), "normal");
  // Unknown phenomenon, known suffix: level still readable.
  assert.equal(newUrgency("火山噴火警報"), "normal");
  assert.equal(newUrgency("未知現象特別警報"), "critical");
  assert.equal(newUrgency("雷注意報"), "quiet");
  // No level basis: normal, never quiet and never critical.
  assert.equal(newUrgency("何か情報"), "normal");

  const clearedUrgency = (kindName) => {
    const prev = snapshotState([warn(kindName)], []);
    return diffState(prev, [], [], sources)[0].urgency;
  };
  assert.equal(clearedUrgency("大雨特別警報"), "normal");
  assert.equal(clearedUrgency("大雨警報"), "quiet");
  assert.equal(clearedUrgency("雷注意報"), "quiet");
  assert.equal(clearedUrgency("何か情報"), "quiet");
});

test("urgency: quake events map maxScale to tier, unknown scale is normal", () => {
  const quakeUrgency = (maxScale) =>
    diffState(
      null,
      [],
      [{ ...quake1, maxScale, maxScaleLabel: "震度?" }],
      sources,
      { notifyInitial: true },
    )[0].urgency;
  assert.equal(quakeUrgency(70), "critical");
  assert.equal(quakeUrgency(45), "critical");
  assert.equal(quakeUrgency(40), "normal");
  assert.equal(quakeUrgency(30), "quiet");
  assert.equal(quakeUrgency(10), "quiet");
  // Outside the known P2P scale set: normal, never quiet.
  assert.equal(quakeUrgency(35), "normal");
  assert.equal(quakeUrgency(Number.NaN), "normal");
  assert.equal(quakeUrgency(undefined), "normal");
});

test("urgency: guard and rank", () => {
  assert.deepEqual(URGENCY_RANK, { quiet: 0, normal: 1, critical: 2 });
  for (const u of ["quiet", "normal", "critical"]) {
    assert.equal(isNotificationUrgency(u), true);
  }
  for (const u of ["loud", "", undefined, null, 2]) {
    assert.equal(isNotificationUrgency(u), false);
  }
});

test("urgency: critical title prefix in formatEventMessage, per locale", () => {
  const [event] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
  });
  assert.doesNotMatch(formatEventMessage(event), /重大/);
  assert.match(
    formatEventMessage({ ...event, urgency: "critical" }),
    /^【重大】/,
  );
  assert.match(
    formatEventMessage({ ...event, urgency: "critical", locale: "easy" }),
    /^【とても大事】/,
  );
  assert.match(
    formatEventMessage({ ...event, urgency: "critical", locale: "en" }),
    /^\[CRITICAL\] /,
  );
  assert.doesNotMatch(
    formatEventMessage({ ...event, urgency: "quiet" }),
    /重大/,
  );
  assert.throws(
    () => formatEventMessage({ ...event, urgency: "loud" }),
    TypeError,
  );
});

test("urgency: ntfy priority header and tags per tier", async () => {
  const calls = [];
  const sink = createNtfySink("https://ntfy.example.invalid/topic", {
    fetchFn: recordingFetch(calls),
  }).data;
  const [event] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
  });
  const expected = {
    quiet: ["2", "information_source"],
    normal: ["4", "warning"],
    critical: ["5", "rotating_light"],
  };
  for (const [urgency, [priority, tags]] of Object.entries(expected)) {
    assert.equal((await sink.send({ ...event, urgency })).ok, true);
    const headers = calls.at(-1).init.headers;
    assert.equal(headers.priority, priority, urgency);
    assert.equal(headers.tags, tags, urgency);
  }
  assert.match(calls.at(-1).init.body, /^【重大】/);
  // Legacy event without urgency: previous expression, no priority.
  const { urgency: _drop, ...legacy } = event;
  assert.equal((await sink.send(legacy)).ok, true);
  assert.equal(calls.at(-1).init.headers.priority, undefined);
  assert.equal(calls.at(-1).init.headers.tags, "warning");
  // Invalid urgency fails closed as a value, nothing is posted.
  const before = calls.length;
  assert.equal((await sink.send({ ...event, urgency: "loud" })).ok, false);
  assert.equal(calls.length, before);
});

test("urgency: macOS sound clause per tier, argv injection safety kept", async () => {
  const calls = [];
  const sink = createMacOsSink(async (command, args) => {
    calls.push({ command, args });
    return { code: 0, stderr: "" };
  });
  const [event] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
  });
  const evil = { ...event, title: 'x" sound name "evil', body: "b" };

  assert.equal((await sink.send({ ...evil, urgency: "quiet" })).ok, true);
  assert.doesNotMatch(calls.at(-1).args[1], /sound name/);
  assert.equal((await sink.send({ ...evil, urgency: "normal" })).ok, true);
  assert.match(calls.at(-1).args[1], /sound name "Glass"$/m);
  assert.equal((await sink.send({ ...evil, urgency: "critical" })).ok, true);
  assert.match(calls.at(-1).args[1], /sound name "Sosumi"$/m);
  assert.match(calls.at(-1).args[2], /^【重大】/);
  // User text stays in argv, never in the script, at every tier.
  for (const call of calls) {
    assert.doesNotMatch(call.args[1], /evil/);
    assert.match(call.args[1], /display notification \(item 2 of argv\)/);
  }
  // Legacy event without urgency: silent, no prefix, as before.
  const { urgency: _drop, ...legacy } = event;
  assert.equal((await sink.send(legacy)).ok, true);
  assert.doesNotMatch(calls.at(-1).args[1], /sound name/);
  assert.equal(calls.at(-1).args[2], event.title);
  // Invalid urgency fails closed as a value.
  assert.equal((await sink.send({ ...event, urgency: "loud" })).ok, false);
});

test("urgency: parseState rejects invalid pending urgency, allows absent", () => {
  const [event] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
  });
  const stateWith = (ev) => ({
    ...snapshotState([], []),
    pending: [
      {
        sink: "ntfy",
        event: ev,
        attempts: 1,
        firstFailedAt: "2026-12-09T00:00:00.000Z",
        lastError: "boom",
      },
    ],
  });
  assert.equal(parseState(serializeState(stateWith(event))).ok, true);
  const { urgency: _drop, ...legacy } = event;
  assert.equal(parseState(serializeState(stateWith(legacy))).ok, true);
  assert.equal(
    parseState(serializeState(stateWith({ ...event, urgency: "loud" }))).ok,
    false,
  );
});

test("urgency: test notification is quiet", async () => {
  const received = [];
  const res = await sendTestNotification(
    [{ name: "a", send: async (e) => { received.push(e); return { ok: true }; } }],
    { now: new Date("2026-12-09T01:00:00.000Z") },
  );
  assert.equal(res.ok, true);
  assert.equal(received[0].urgency, "quiet");
});

test("minUrgency: below-tier events are skipped, at/above delivered", async () => {
  const received = [];
  const inner = { name: "discord", send: async (e) => { received.push(e.urgency); return { ok: true }; } };
  const wrapped = withMinUrgency(inner, "normal");
  assert.equal(wrapped.ok, true);
  assert.equal(wrapped.data.name, "discord");
  assert.equal(wrapped.data.minUrgency, "normal");
  const ev = (urgency) => ({
    kind: "warning-new", key: "k", title: "t", body: "b",
    source: warnSource, ...(urgency === undefined ? {} : { urgency }),
  });
  assert.deepEqual(await wrapped.data.send(ev("quiet")), { ok: true, skipped: "below-min-urgency" });
  assert.deepEqual(await wrapped.data.send(ev("normal")), { ok: true });
  assert.deepEqual(await wrapped.data.send(ev("critical")), { ok: true });
  // Legacy event without urgency: tier unknown, never silenced.
  assert.deepEqual(await wrapped.data.send(ev(undefined)), { ok: true });
  assert.deepEqual(received, ["normal", "critical", undefined]);
  // Invalid urgency fails closed instead of being dropped or delivered.
  const bad = await wrapped.data.send(ev("loud"));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /event\.urgency/);
  assert.equal(received.length, 3);
});

test("minUrgency: invalid sink or tier is invalid-input", () => {
  const sink = { name: "a", send: async () => ({ ok: true }) };
  for (const bad of [null, {}, { name: "a" }, { send: sink.send }]) {
    assert.equal(withMinUrgency(bad, "normal").ok, false);
  }
  assert.equal(withMinUrgency(sink, "loud").ok, false);
  assert.equal(withMinUrgency(sink, undefined).ok, false);
  assert.equal(withMinUrgency(sink, "quiet").ok, true);
});

test("minUrgency: test notification to a filtered sink reports skipped, not sent", async () => {
  const received = [];
  const filtered = withMinUrgency(
    { name: "macos", send: async (e) => { received.push(e); return { ok: true }; } },
    "critical",
  ).data;
  const res = await sendTestNotification([filtered], {
    now: new Date("2026-12-09T01:00:00.000Z"),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data.sent, []);
  assert.deepEqual(res.data.skipped, ["macos"]);
  assert.deepEqual(res.data.failures, []);
  assert.equal(received.length, 0);
});

test("minUrgency: pollOnce does not queue skipped events for retry", async () => {
  const received = [];
  const sink = withMinUrgency(
    { name: "discord", send: async (e) => { received.push(e.title); return { ok: true }; } },
    "critical",
  ).data;
  const logs = [];
  const baseline = await pollOnce({
    prev: null,
    sinks: [sink],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  const outcome = await pollOnce({
    prev: baseline.nextState,
    sinks: [sink],
    fetchWarnings: okWarnings([strongWind]),
    fetchQuakes: okQuakes([]),
    log: (line) => logs.push(line),
  });
  // 強風注意報 is quiet < critical: skipped, not delivered, not pending.
  assert.equal(outcome.events.length, 1);
  assert.deepEqual(received, []);
  assert.equal(outcome.pendingNotifications, 0);
  assert.equal(outcome.nextState.pending, undefined);
  assert.ok(logs.some((l) => /skipped for sink discord/.test(l)), logs.join("\n"));
  // Skipped is in the outcome, not only in the log.
  assert.equal(outcome.skippedCount, 1);
  assert.deepEqual(outcome.skippedNotifications, [
    { sink: "discord", eventTitle: outcome.events[0].title, urgency: "quiet" },
  ]);
});

test("tsunami: assessment floors urgency and is shown in the body", () => {
  const quakeWith = (tsunami, maxScale = 30) =>
    diffState(
      null,
      [],
      [{ ...quake1, maxScale, tsunami }],
      sources,
      { notifyInitial: true },
    )[0];
  const warning = quakeWith("Warning");
  assert.equal(warning.urgency, "critical");
  assert.match(warning.body, /報告時点の国内津波区分: 津波予報あり（種類・対象沿岸・到達予想時刻不明/);
  assert.match(warning.body, /現在の状況は気象庁/);
  assert.equal(quakeWith("Watch").urgency, "normal");
  assert.match(quakeWith("Watch").body, /津波注意報/);
  for (const t of ["Checking", "Unknown", undefined, "SomethingNew"]) {
    const e = quakeWith(t);
    assert.equal(e.urgency, "normal", String(t));
    assert.match(e.body, /津波なしではありません/, String(t));
  }
  assert.equal(quakeWith("None").urgency, "quiet");
  assert.match(quakeWith("None").body, /報告時点の国内津波区分: 津波の心配なしとされた報告/);
  assert.equal(quakeWith("NonEffective").urgency, "quiet");
  assert.match(quakeWith("NonEffective").body, /若干の海面変動/);
  assert.equal(quakeWith("None", 45).urgency, "critical");
});

test("quake presentation does not change persisted or legacy identity", () => {
  const q = { ...quake1, hypocenterName: "制御\n文字", depthKm: 0, tsunami: "None" };
  const prev = snapshotState([], [q]);
  const saved = JSON.parse(JSON.stringify(prev));
  assert.deepEqual(diffState(saved, [], [q], sources), []);
  const legacy = { ...saved, quakes: [quakeKey(q)] };
  assert.deepEqual(diffState(legacy, [], [q], sources), []);
  const upgraded = diffState(saved, [], [{ ...q, tsunami: "Warning" }], sources);
  assert.equal(upgraded.length, 1);
  assert.equal(upgraded[0].urgency, "critical");
  assert.doesNotMatch(upgraded[0].title + upgraded[0].body, /制御|文字|深さ0km/);
  assert.match(upgraded[0].body, /ごく浅い/);
});

test("pending quake with an opaque source identity survives save and retry", async () => {
  const q = { ...quake1, time: "2026/12/09 00:01:00", hypocenterName: "相模湾\t沖" };
  const sink = {
    name: "flaky",
    down: true,
    events: [],
    async send(event) {
      if (this.down) return { ok: false, error: "offline" };
      this.events.push(event);
      return { ok: true };
    },
  };
  const opts = {
    sinks: [sink],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([q]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  };
  const initial = await pollOnce({ ...opts, prev: snapshotState([], []) });
  assert.equal(initial.pendingNotifications, 1);
  const pendingKey = initial.nextState.pending[0].event.key;
  assert.ok(pendingKey.startsWith(`${quakeKey(q)}#rev:`));
  const restored = parseState(serializeState(initial.nextState));
  assert.equal(restored.ok, true);
  assert.equal(restored.data.pending[0].event.occurredAt, q.time);
  sink.down = false;
  const recovered = await pollOnce({ ...opts, prev: restored.data });
  assert.equal(recovered.pendingNotifications, 0);
  assert.equal(sink.events.length, 1);
  assert.equal(sink.events[0].key, pendingKey);
  assert.doesNotMatch(sink.events[0].title + sink.events[0].body, /相模湾\t沖/);
});

test("quake normalization preserves old revisions and recognizes a real upgrade", () => {
  const row = (domesticTsunami) => {
    const result = parseQuakes(JSON.stringify([{ earthquake: {
      time: "2026/12/09 00:00:00", maxScale: 30, domesticTsunami,
      hypocenter: { name: "相模湾" },
    } }]), quakeSource.url);
    assert.equal(result.ok, true);
    return result.data[0];
  };
  for (const value of ["None", "NonEffective", "Watch", "Warning"]) {
    const old = row(value);
    const prev = JSON.parse(JSON.stringify(snapshotState([], [old])));
    assert.deepEqual(diffState(prev, [], [row("\n" + value + "\t")], sources), []);
    if (value !== "Warning") {
      const events = diffState(prev, [], [row("Warning")], sources);
      assert.equal(events.length, 1);
      assert.equal(events[0].urgency, "critical");
    }
  }
});

test("quake partial coordinates still match a saved watcher notice", () => {
  const priorQuake = { ...quake1, time: "2026/12/09 00:01:00", lat: 35.4, lon: undefined, tsunami: "Watch" };
  const raw = (tsunami) => parseQuakes(JSON.stringify([{ earthquake: {
    time: priorQuake.time, maxScale: priorQuake.maxScale, domesticTsunami: tsunami,
    foreignTsunami: "WarningPacificWide",
    hypocenter: { name: priorQuake.hypocenterName, latitude: 35.4, longitude: -200 },
  } }]), quakeSource.url);
  const current = raw("Watch");
  assert.equal(current.ok, true);
  const previous = JSON.parse(JSON.stringify(snapshotState([], [priorQuake])));
  assert.deepEqual(diffState(previous, [], current.data, sources), []);
  const escalation = diffState(previous, [], raw("Warning").data, sources);
  assert.equal(escalation.length, 1);
  assert.equal(escalation[0].urgency, "critical");
});

test("quake revision: upgrade re-notifies, unchanged/downgrade do not", () => {
  const prev = snapshotState([], [quake1]);
  assert.deepEqual(diffState(prev, [], [{ ...quake1, magnitude: 9.9 }], sources), []);
  const tsunamiUp = diffState(prev, [], [{ ...quake1, tsunami: "Warning" }], sources);
  assert.equal(tsunamiUp.length, 1);
  assert.equal(tsunamiUp[0].urgency, "critical");
  assert.match(tsunamiUp[0].title, /続報・引き上げ/);
  const strong = snapshotState([], [{ ...quake1, maxScale: 45, maxScaleLabel: "震度5弱" }]);
  assert.deepEqual(diffState(strong, [], [quake1], sources), []);
  const legacy = { ...prev, quakes: prev.quakes.map((e) => e.split("#rev:")[0]) };
  assert.deepEqual(
    diffState(legacy, [], [{ ...quake1, maxScale: 70, tsunami: "Warning" }], sources),
    [],
  );
});

test("pollOnce: dry-run reflects min-urgency would-skip vs would-notify", async () => {
  const filtered = withMinUrgency(
    { name: "discord", send: async () => assert.fail("dry-run must not send") },
    "normal",
  ).data;
  const open = { name: "stdout", send: async () => assert.fail("dry-run must not send") };
  const logs = [];
  const prev = snapshotState([], []);
  const outcome = await pollOnce({
    prev,
    sinks: [filtered, open],
    dryRun: true,
    fetchWarnings: okWarnings([strongWind]),
    fetchQuakes: okQuakes([]),
    log: (line) => logs.push(line),
  });
  assert.equal(outcome.skippedCount, 1);
  assert.equal(outcome.skippedNotifications[0].sink, "discord");
  assert.ok(logs.some((l) => /would skip notification for sink discord/.test(l)), logs.join("\n"));
  assert.ok(logs.some((l) => /would notify: sink\(s\) stdout/.test(l)), logs.join("\n"));
  assert.equal(outcome.nextState, prev);
});

test("discord sink: malformed event is a value, mentions are disabled", async () => {
  const calls = [];
  const sink = createDiscordSink("https://discord.example.invalid/webhook", {
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 204, text: async () => "" };
    },
  }).data;
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  const bad = await sink.send({ ...event, urgency: "loud" });
  assert.equal(bad.ok, false);
  assert.equal(calls.length, 0);
  const okRes = await sink.send({ ...event, body: "@everyone 大雨" });
  assert.equal(okRes.ok, true);
  const payload = JSON.parse(calls[0].init.body);
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
});

// ------------------------------------------------------------------
// Registered places （登録地点ベース通知）
// ------------------------------------------------------------------

const home = {
  name: "自宅",
  lat: 35.4657,
  lon: 139.6223,
  area: "神奈川",
  radiusKm: 50,
};
const parents = {
  name: "実家",
  lat: 43.0618,
  lon: 141.3545,
  area: "上川地方",
  radiusKm: 50,
};
const hokkaidoWarning = {
  kindName: "大雪警報",
  kindCode: "12",
  status: "発表",
  areaName: "上川地方",
  areaCode: "012010",
};
const tokyoWarning = {
  kindName: "洪水警報",
  kindCode: "04",
  status: "発表",
  areaName: "東京都",
  areaCode: "130000",
};
const farQuake = {
  ...quake1,
  time: "2026-12-09 02:00:00",
  hypocenterName: "北海道地方",
  lat: 43.0,
  lon: 141.3,
};

test("places: warnings match by forecast area, tagged, no-match suppressed", () => {
  const events = diffState(
    null,
    [heavyRain, hokkaidoWarning, tokyoWarning],
    [],
    sources,
    { notifyInitial: true, places: [home, parents] },
  );
  // 東京都 warning matches no place; the other two are tagged.
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].places, ["自宅"]);
  assert.match(events[0].title, /^\[自宅\] 警報・注意報: 神奈川県: 大雨警報$/);
  assert.deepEqual(events[1].places, ["実家"]);
  const message = formatEventMessage(events[0]);
  assert.match(message, /登録地点: 自宅/);
  // Coordinates never enter the notification.
  assert.doesNotMatch(message, /35\.4657|139\.6223/);
});

test("places: one event lists every matched place (no duplicates)", () => {
  const workplace = { ...home, name: "職場", lat: 35.68, lon: 139.69 };
  const events = diffState(null, [heavyRain], [quake1], sources, {
    notifyInitial: true,
    places: [home, workplace],
  });
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].places, ["自宅", "職場"]);
  assert.match(events[0].title, /^\[自宅・職場\] /);
  assert.deepEqual(events[1].places, ["自宅", "職場"]);
  assert.match(formatEventMessage(events[1]), /登録地点: 自宅・職場/);
});

test("places: cleared warning only notified to matched places", () => {
  const prev = snapshotState([heavyRain, tokyoWarning], [], new Date(), {
    places: [home],
  });
  const events = diffState(prev, [], [], sources, { places: [home] });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "warning-cleared");
  assert.deepEqual(events[0].places, ["自宅"]);
});

test("places: quake radius matching, boundary inclusive", () => {
  // 1 degree of latitude = 6371 * pi / 180 km with the same
  // haversine the watcher uses; radius exactly at the distance
  // matches, a hair below suppresses.
  const distanceKm = (6371 * Math.PI) / 180;
  const place = { name: "自宅", lat: 35, lon: 139, area: "神奈川" };
  const quake = { ...quake1, lat: 36, lon: 139 };
  const atBoundary = diffState(null, [], [quake], sources, {
    notifyInitial: true,
    places: [{ ...place, radiusKm: distanceKm }],
  });
  assert.equal(atBoundary.length, 1);
  assert.deepEqual(atBoundary[0].places, ["自宅"]);
  const justOutside = diffState(null, [], [quake], sources, {
    notifyInitial: true,
    places: [{ ...place, radiusKm: distanceKm - 0.001 }],
  });
  assert.deepEqual(justOutside, []);
  // Default radius applies when radiusKm is omitted.
  const near = diffState(null, [], [quake1], sources, {
    notifyInitial: true,
    places: [{ name: "自宅", lat: 35.4657, lon: 139.6223, area: "神奈川" }],
  });
  assert.equal(near.length, 1);
});

test("places: far quake suppressed; unknown hypocenter and tsunami Warning notify all places", () => {
  assert.deepEqual(
    diffState(null, [], [farQuake], sources, {
      notifyInitial: true,
      places: [home],
    }),
    [],
  );
  const unknown = { ...farQuake, lat: undefined, lon: undefined };
  const [unknownEvent] = diffState(null, [], [unknown], sources, {
    notifyInitial: true,
    places: [home, parents],
  });
  assert.deepEqual(unknownEvent.places, ["自宅", "実家"]);
  assert.match(unknownEvent.body, /震源の位置が不明/);
  const tsunami = { ...farQuake, tsunami: "Warning" };
  const [tsunamiEvent] = diffState(null, [], [tsunami], sources, {
    notifyInitial: true,
    places: [home],
  });
  assert.deepEqual(tsunamiEvent.places, ["自宅"]);
  assert.match(tsunamiEvent.body, /距離によらず通知/);
});

test("places: invalid configuration is rejected, never notify-all", async () => {
  const invalidLists = [
    [],
    [{ ...home }, { ...home }],
    [{ ...home, name: " " }],
    [{ ...home, name: "自宅\n悪意" }],
    [{ ...home, lat: 91 }],
    [{ ...home, lat: Number.NaN }],
    [{ ...home, lon: -181 }],
    [{ ...home, area: "" }],
    [{ ...home, radiusKm: 0 }],
    [{ ...home, radiusKm: 2001 }],
    "自宅",
  ];
  for (const places of invalidLists) {
    assert.throws(
      () => diffState(null, [], [], sources, { places }),
      TypeError,
      JSON.stringify(places),
    );
    let fetched = 0;
    const outcome = await pollOnce({
      prev: null,
      sinks: [],
      places,
      fetchWarnings: async () => { fetched++; return okWarnings([])(); },
      fetchQuakes: okQuakes([]),
      log: () => {},
    });
    assert.equal(outcome.status, "fetch-failed");
    assert.match(outcome.errors[0], /invalid configuration/);
    assert.equal(fetched, 0);
  }
  // area + places cannot combine.
  const outcome = await pollOnce({
    prev: null,
    sinks: [],
    area: "神奈川",
    places: [home],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(outcome.status, "fetch-failed");
  assert.match(outcome.errors[0], /cannot be combined/);
});

test("parseRegisteredPlace: CLI spec parsing is strict", () => {
  const okPlace = parseRegisteredPlace("自宅,35.4657,139.6223,神奈川,50");
  assert.equal(okPlace.ok, true);
  assert.deepEqual(okPlace.data, home);
  const withMunicipality = parseRegisteredPlace(
    "自宅,35.4657,139.6223,神奈川,50,横浜市",
  );
  assert.equal(withMunicipality.ok, true);
  assert.deepEqual(withMunicipality.data, { ...home, municipality: "横浜市" });
  const defaulted = parseRegisteredPlace("実家,43.0618,141.3545,上川地方");
  assert.equal(defaulted.ok, true);
  assert.equal(defaulted.data.radiusKm, 100);
  for (const spec of [
    "",
    "自宅,35.4657,139.6223",
    "自宅,35.4657,139.6223,神奈川,50,横浜市,extra",
    "自宅,35.4657,139.6223,神奈川,50,",
    "自宅,abc,139.6223,神奈川",
    "自宅,,139.6223,神奈川",
    "自宅,139.6223,35.4657,神奈川",
    ",35.4657,139.6223,神奈川",
    "自宅,35.4657,139.6223,",
    "自宅,35.4657,139.6223,神奈川,-5",
    "自宅,35.4657,139.6223,神奈川,abc",
  ]) {
    const res = parseRegisteredPlace(spec);
    assert.equal(res.ok, false, spec);
    // Errors never echo the spec (it contains coordinates).
    assert.doesNotMatch(res.error.message, /35\.4657|139\.6223/);
  }
});

const okWarningsWithAreas = (warnings, areas) => async () => ({
  ok: true,
  data: { title: "気象警報・注意報", warnings, areas },
  source: warnSource,
});
const bulletinAreas = [
  { name: "神奈川県", code: "140000" },
  { name: "東京都", code: "130000" },
  { name: "上川地方", code: "012010" },
];

test("pollOnce places: baseline stores hash only, diff suppresses no-match without re-notifying", async () => {
  const first = await pollOnce({
    prev: null,
    sinks: [],
    places: [home],
    fetchWarnings: okWarningsWithAreas([tokyoWarning], bulletinAreas),
    fetchQuakes: okQuakes([farQuake]),
    log: () => {},
  });
  assert.equal(first.status, "ok");
  assert.equal(first.events.length, 0);
  const serialized = serializeState(first.nextState);
  assert.match(first.nextState.config.placesHash, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(serialized, /35\.4657|139\.6223|自宅/);

  // New matched warning + still-active unmatched warning + the same
  // far quake: only the matched warning notifies, once.
  const second = await pollOnce({
    prev: first.nextState,
    sinks: [],
    places: [home],
    fetchWarnings: okWarningsWithAreas(
      [tokyoWarning, heavyRain],
      bulletinAreas,
    ),
    fetchQuakes: okQuakes([farQuake]),
    log: () => {},
  });
  assert.equal(second.events.length, 1);
  assert.deepEqual(second.events[0].places, ["自宅"]);
  const third = await pollOnce({
    prev: second.nextState,
    sinks: [],
    places: [home],
    fetchWarnings: okWarningsWithAreas(
      [tokyoWarning, heavyRain],
      bulletinAreas,
    ),
    fetchQuakes: okQuakes([farQuake]),
    log: () => {},
  });
  assert.deepEqual(third.events, []);
});

test("pollOnce places: config change and old state re-baseline instead of flooding", async () => {
  const first = await pollOnce({
    prev: null,
    sinks: [],
    places: [home],
    fetchWarnings: okWarningsWithAreas([heavyRain], bulletinAreas),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  // Adding a place: active warning/quake must not flood as new.
  const changed = await pollOnce({
    prev: first.nextState,
    sinks: [],
    places: [home, parents],
    fetchWarnings: okWarningsWithAreas([heavyRain], bulletinAreas),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  assert.equal(changed.configChanged, true);
  assert.deepEqual(changed.events, []);
  // Removing places likewise re-baselines.
  const removed = await pollOnce({
    prev: changed.nextState,
    sinks: [],
    fetchWarnings: okWarningsWithAreas([heavyRain], bulletinAreas),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  assert.equal(removed.configChanged, true);
  assert.deepEqual(removed.events, []);
  // Pre-places state (config without placesHash) + places: re-baseline.
  const legacy = snapshotState([heavyRain], [quake1]);
  const upgraded = await pollOnce({
    prev: legacy,
    sinks: [],
    places: [home],
    fetchWarnings: okWarningsWithAreas([heavyRain, strongWind], bulletinAreas),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  assert.equal(upgraded.configChanged, true);
  assert.deepEqual(upgraded.events, []);
  // notifyInitial is the explicit opt-in under the new config.
  const initial = await pollOnce({
    prev: legacy,
    sinks: [],
    places: [home],
    notifyInitial: true,
    fetchWarnings: okWarningsWithAreas([heavyRain], bulletinAreas),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(initial.events.length, 1);
  assert.deepEqual(initial.events[0].places, ["自宅"]);
});

test("pollOnce places: unknown forecast area suppresses warnings/quakes, tsunami advances", async () => {
  const prev = snapshotState([], [], new Date(), { places: [home] });
  const typo = { ...home, area: "神奈県" };
  const outcome = await pollOnce({
    prev,
    sinks: [],
    places: [typo],
    fetchWarnings: okWarningsWithAreas([heavyRain], bulletinAreas),
    fetchQuakes: okQuakes([quake1]),
    log: () => {},
  });
  assert.equal(outcome.status, "partial");
  assert.match(outcome.errors.join("\n"), /matches no forecast area/);
  assert.deepEqual(outcome.nextState.warnings, prev.warnings);
  assert.deepEqual(outcome.nextState.quakes, prev.quakes);
  assert.equal(outcome.nextState.tsunami.state, "no-bulletin-in-feed");
  // A fetcher without an area master cannot verify places: fail closed.
  const noAreas = await pollOnce({
    prev: null,
    sinks: [],
    places: [home],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(noAreas.status, "partial");
  assert.match(noAreas.errors.join("\n"), /no forecast-area list/);
  assert.equal(noAreas.nextState.baselined.warnings, false);
});

test("places: state compatibility (old state loads, raw places rejected, pending places validated)", () => {
  // State written before places existed.
  const legacy =
    '{"version":1,"updatedAt":"2026-12-09T00:00:00.000Z","warnings":{},"quakes":[]}';
  assert.equal(parseState(legacy).ok, true);
  // Raw places (coordinates) in config are malformed, hash-only.
  const withRaw = JSON.stringify({
    version: 1,
    updatedAt: "2026-12-09T00:00:00.000Z",
    config: { places: [home] },
    warnings: {},
    quakes: [],
  });
  assert.equal(parseState(withRaw).ok, false);
  // Pending event carrying place names round-trips; malformed fails.
  const state = snapshotState([], [], new Date(), { places: [home] });
  state.pending = [{
    sink: "stdout",
    event: {
      kind: "warning-new",
      key: "k",
      title: "[自宅] 警報・注意報: 神奈川県: 大雨警報",
      body: "body",
      places: ["自宅"],
      source: warnSource,
    },
    attempts: 1,
    firstFailedAt: "2026-12-09T00:00:00.000Z",
    lastError: "offline",
  }];
  assert.equal(parseState(serializeState(state)).ok, true);
  state.pending[0].event.places = [];
  assert.equal(parseState(serializeState(state)).ok, false);
  state.pending[0].event.places = ["自宅\n悪意"];
  assert.equal(parseState(serializeState(state)).ok, false);
});

// Municipality-level warning matching （市町村等）
// ------------------------------------------------------------------

const yokohamaHome = { ...home, municipality: "横浜市" };
const yokohamaRain = {
  kindName: "大雨警報",
  kindCode: "03",
  status: "発表",
  areaName: "横浜市",
  areaCode: "1410030",
  granularity: "municipality",
};
const kawasakiWind = {
  kindName: "強風注意報",
  kindCode: "15",
  status: "継続",
  areaName: "川崎市",
  areaCode: "1413050",
  granularity: "municipality",
};
const bulletinMunicipalities = [
  { name: "横浜市", code: "1410030" },
  { name: "川崎市", code: "1413050" },
  { name: "相模原市", code: "1415020" },
];
const okWarningsMunicipality = (warnings, municipalityWarnings) => async () => ({
  ok: true,
  data: {
    title: "気象警報・注意報",
    warnings,
    areas: bulletinAreas,
    municipalityWarnings,
    municipalities: bulletinMunicipalities,
  },
  source: warnSource,
});

test("places: municipality place matches only its municipality, forecast place only forecast areas", () => {
  const forecastKanagawa = { ...heavyRain, granularity: "forecast-area" };
  // diffState has no bulletin master: a municipality place must
  // carry its prefecture proof in codes there (name-only area +
  // name-only municipality is rejected, see the B4 slice 6 test).
  // pollOnce keeps accepting the name-only form (yokohamaHome).
  const yokohamaHomeCodedArea = { ...yokohamaHome, area: "140000" };
  const events = diffState(
    null,
    [forecastKanagawa, yokohamaRain, kawasakiWind],
    [],
    sources,
    { notifyInitial: true, places: [yokohamaHomeCodedArea, { ...home, name: "職場" }] },
  );
  // Forecast-area 神奈川県 warning -> 職場 only (not the municipality
  // place: no double notification for the same phenomenon).
  // 横浜市 municipality warning -> 自宅 only. 川崎市 -> nobody.
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].places, ["職場"]);
  assert.match(events[0].title, /神奈川県: 大雨警報/);
  assert.deepEqual(events[1].places, ["自宅"]);
  assert.match(events[1].title, /横浜市（コード 1410030）: 大雨警報/);
  // Cleared municipality warning is told to the municipality place.
  const prev = snapshotState([yokohamaRain, kawasakiWind], [], new Date(), {
    places: [yokohamaHomeCodedArea],
  });
  const cleared = diffState(prev, [], [], sources, {
    places: [yokohamaHomeCodedArea],
  });
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].kind, "warning-cleared");
  assert.deepEqual(cleared[0].places, ["自宅"]);
  // Snapshot keeps granularity; municipality keys cannot collide
  // with forecast-area keys.
  assert.equal(
    Object.values(prev.warnings)[0].granularity,
    "municipality",
  );
  assert.ok(Object.keys(prev.warnings).every((k) => k.startsWith("municipality|")));
  assert.equal(parseState(serializeState(prev)).ok, true);
});

test("pollOnce places: municipality place diffs municipality warnings, unknown municipality is a config error", async () => {
  const first = await pollOnce({
    prev: null,
    sinks: [],
    places: [yokohamaHome],
    fetchWarnings: okWarningsMunicipality([heavyRain], [kawasakiWind]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(first.status, "ok");
  assert.equal(first.events.length, 0);
  // Both granularities are snapshotted (place matching decides).
  assert.equal(Object.keys(first.nextState.warnings).length, 2);

  const second = await pollOnce({
    prev: first.nextState,
    sinks: [],
    places: [yokohamaHome],
    fetchWarnings: okWarningsMunicipality(
      [heavyRain],
      [kawasakiWind, yokohamaRain],
    ),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(second.events.length, 1);
  assert.deepEqual(second.events[0].places, ["自宅"]);
  assert.match(second.events[0].title, /横浜市（コード 1410030）: 大雨警報/);

  // Typo'd municipality: loud config error; warnings/quakes
  // snapshots kept, tsunami still advances.
  const typo = await pollOnce({
    prev: second.nextState,
    sinks: [],
    places: [{ ...yokohamaHome, municipality: "横浜市x" }],
    fetchWarnings: okWarningsMunicipality([heavyRain], [yokohamaRain]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(typo.status, "partial");
  // The error names the same-city bulletin area as a candidate
  // (never silently substituted for the typo'd query).
  assert.match(typo.errors.join("\n"), /横浜市（コード 1410030）があります/);
  assert.deepEqual(typo.nextState.warnings, second.nextState.warnings);
  assert.deepEqual(typo.nextState.quakes, second.nextState.quakes);

  // Bulletin/fetcher without municipality data: config error, never
  // a silent fallback to forecast-area matching.
  const noMuni = await pollOnce({
    prev: null,
    sinks: [],
    places: [yokohamaHome],
    fetchWarnings: okWarningsWithAreas([heavyRain], bulletinAreas),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(noMuni.status, "partial");
  assert.match(noMuni.errors.join("\n"), /no municipality list/);
});

test("pollOnce municipality: single-municipality watch, config binding, conflicts", async () => {
  const first = await pollOnce({
    prev: null,
    sinks: [],
    municipality: "横浜市",
    fetchWarnings: okWarningsMunicipality([heavyRain], [yokohamaRain, kawasakiWind]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(first.status, "ok");
  // Only the municipality-level warning for 横浜市 is snapshotted;
  // the forecast-area and 川崎市 warnings are not watched.
  assert.deepEqual(Object.keys(first.nextState.warnings), [
    "municipality|1410030|03",
  ]);
  assert.equal(first.nextState.config.municipality, "横浜市");
  assert.equal(first.warningsCount, 1);

  const cleared = await pollOnce({
    prev: first.nextState,
    sinks: [],
    municipality: "横浜市",
    fetchWarnings: okWarningsMunicipality([heavyRain], [kawasakiWind]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(cleared.events.length, 1);
  assert.equal(cleared.events[0].kind, "warning-cleared");
  assert.match(cleared.events[0].title, /横浜市（コード 1410030）: 大雨警報/);

  // Switching area -> municipality re-baselines instead of diffing
  // across granularities (no false cleared/new flood).
  const areaState = snapshotState([heavyRain], [], new Date(), {
    area: "神奈川",
  });
  const switched = await pollOnce({
    prev: areaState,
    sinks: [],
    municipality: "横浜市",
    fetchWarnings: okWarningsMunicipality([], [yokohamaRain]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(switched.configChanged, true);
  assert.deepEqual(switched.events, []);

  // Unknown municipality from the core client (error code)
  // suppresses warnings/quakes; tsunami still baselines.
  const unknown = await pollOnce({
    prev: null,
    sinks: [],
    municipality: "横浜市x",
    fetchWarnings: async () => ({
      ok: false,
      error: {
        kind: "not-found",
        code: "unknown-municipality",
        message: "unknown municipality",
      },
      source: warnSource,
    }),
    fetchQuakes: okQuakes([]),
    log: () => {},
  });
  assert.equal(unknown.status, "partial");
  assert.equal(unknown.nextState.baselined.warnings, false);
  assert.equal(unknown.nextState.tsunami.state, "no-bulletin-in-feed");

  // Conflicting combinations are configuration errors.
  for (const opts of [
    { area: "神奈川", municipality: "横浜市" },
    { municipality: "横浜市", places: [home] },
    { municipality: 1410030 },
  ]) {
    const outcome = await pollOnce({
      prev: null,
      sinks: [],
      ...opts,
      fetchWarnings: okWarningsMunicipality([], []),
      fetchQuakes: okQuakes([]),
      log: () => {},
    });
    assert.equal(outcome.status, "fetch-failed", JSON.stringify(opts));
  }
  // normalizeWatchConfig refuses the same combinations loudly.
  assert.throws(
    () => normalizeWatchConfig({ area: "神奈川", municipality: "横浜市" }),
    /cannot be combined/,
  );
  assert.deepEqual(normalizeWatchConfig({ municipality: " 横浜市 " }), {
    municipality: "横浜市",
  });
  // State carrying municipality config round-trips; malformed
  // granularity in a warning entry is rejected.
  const state = snapshotState([yokohamaRain], [], new Date(), {
    municipality: "横浜市",
  });
  assert.equal(parseState(serializeState(state)).ok, true);
  const bad = JSON.parse(serializeState(state));
  Object.values(bad.warnings)[0].granularity = "city";
  assert.equal(parseState(JSON.stringify(bad)).ok, false);
});


test("isValidAttribution fails closed on empty or garbage attribution", () => {
  const good = {
    name: "気象庁",
    url: "https://example.invalid/feed.xml",
    retrievedAt: "2026-12-09T16:00:00.000Z",
  };
  assert.equal(isValidAttribution(good), true);
  assert.equal(
    isValidAttribution({ ...good, publishedAt: "2026-12-09T15:00:00.000Z" }),
    true,
  );
  // Tab/LF/CR in the name stay valid as before (log formatting
  // neutralizes them); only other controls are garbage.
  assert.equal(isValidAttribution({ ...good, name: "気象庁\t\r\n" }), true);
  for (const bad of [
    undefined,
    null,
    "気象庁",
    {},
    { ...good, name: "" },
    { ...good, name: "   " },
    { ...good, url: "" },
    { ...good, retrievedAt: "garbage" },
    { ...good, retrievedAt: 1765350000000 },
    { ...good, publishedAt: "garbage" },
    { ...good, publishedAt: null },
    // Control characters other than tab/LF/CR (Q-09 slice 58).
    { ...good, name: "気象庁\u001b[2K" },
    { ...good, url: "https://example.invalid/\u0007" },
    { ...good, retrievedAt: "2026-12-09T16:00:00.000Z\u007f" },
  ]) {
    assert.equal(isValidAttribution(bad), false, JSON.stringify(bad));
  }
});


test("places: tsunami Watch/Checking bypass radius, minScale still AND", async () => {
  for (const tsunami of ["Warning", "Watch", "Checking"]) {
    const events = diffState(
      null,
      [],
      [{ ...farQuake, tsunami }],
      sources,
      { notifyInitial: true, places: [home] },
    );
    assert.equal(events.length, 1, tsunami);
    assert.deepEqual(events[0].places, ["自宅"], tsunami);
    assert.match(events[0].body, /距離によらず/, tsunami);
  }
  // NonEffective / None far quakes stay suppressed by radius.
  for (const tsunami of ["NonEffective", "None"]) {
    assert.deepEqual(
      diffState(null, [], [{ ...farQuake, tsunami }], sources, {
        notifyInitial: true,
        places: [home],
      }),
      [],
      tsunami,
    );
  }
  // minScale is AND: a below-threshold Watch quake is not notified
  // even though it bypasses the radius.
  const outcome = await pollOnce({
    prev: null,
    sinks: [],
    places: [home],
    minScale: 40,
    notifyInitial: true,
    fetchWarnings: okWarningsWithAreas([], bulletinAreas),
    fetchQuakes: okQuakes([{ ...farQuake, tsunami: "Watch", maxScale: 30 }]),
    log: () => {},
  });
  assert.deepEqual(outcome.events, []);
});

test("pollOnce: blank area/municipality is invalid, never nationwide", async () => {
  for (const opts of [{ area: "  " }, { municipality: "" }, { area: "" }]) {
    let fetched = false;
    const outcome = await pollOnce({
      prev: null,
      sinks: [],
      ...opts,
      fetchWarnings: async () => {
        fetched = true;
        return okWarningsWithAreas([], bulletinAreas)();
      },
      fetchQuakes: okQuakes([]),
      log: () => {},
    });
    assert.equal(outcome.status, "fetch-failed", JSON.stringify(opts));
    assert.match(outcome.errors[0], /non-empty/);
    assert.equal(fetched, false);
  }
});

test("places fingerprint rounds coordinates; state file is 0600", async () => {
  const hash = (place) => normalizeWatchConfig({ places: [place] }).placesHash;
  // Sub-0.01-degree moves share a fingerprint (no exact-coordinate
  // brute force); a larger move changes it.
  assert.equal(hash(home), hash({ ...home, lat: 35.4661, lon: 139.6229 }));
  assert.notEqual(hash(home), hash({ ...home, lat: 35.48 }));
  assert.notEqual(hash(home), hash({ ...home, radiusKm: 60 }));
  const dir = await mkdtemp(join(tmpdir(), "skj-state-"));
  const path = join(dir, "state.json");
  const saved = await saveStateFile(path, snapshotState([], []));
  assert.equal(saved.ok, true);
  const { stat } = await import("node:fs/promises");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

const duplicateMunicipalities = [
  { name: "府中市", code: "1320620" },
  { name: "府中市", code: "3420820" },
  { name: "横浜市", code: "1410030" },
];
const fuchuTokyo = {
  kindName: "大雨警報", kindCode: "03", status: "発表",
  areaName: "府中市", areaCode: "1320620", granularity: "municipality",
};
const fuchuHiroshima = {
  kindName: "洪水警報", kindCode: "04", status: "発表",
  areaName: "府中市", areaCode: "3420820", granularity: "municipality",
};
const okWarningsDuplicate = (municipalityWarnings) => async () => ({
  ok: true,
  data: {
    title: "気象警報・注意報",
    warnings: [],
    areas: [
      { name: "東京都", code: "130000" },
      { name: "広島県", code: "340000" },
      { name: "神奈川県", code: "140000" },
    ],
    municipalityWarnings,
    municipalities: duplicateMunicipalities,
  },
  source: warnSource,
});

test("pollOnce places: municipality scoped by forecast-area prefecture, area validated", async () => {
  const tokyoPlace = {
    name: "自宅", lat: 35.67, lon: 139.48, area: "東京",
    radiusKm: 50, municipality: "府中市",
  };
  const logs = [];
  const first = await pollOnce({
    prev: null, sinks: [], places: [tokyoPlace],
    fetchWarnings: okWarningsDuplicate([fuchuHiroshima]),
    fetchQuakes: okQuakes([]), log: (l) => logs.push(l),
  });
  assert.equal(first.status, "ok");
  // Startup/scope log identifies the matched municipality by code.
  assert.match(logs.join("\n"), /府中市（コード 1320620）/);
  // Hiroshima's 府中市 warning never notifies the Tokyo place; a new
  // Tokyo 府中市 warning does, with its code in the title.
  const second = await pollOnce({
    prev: first.nextState, sinks: [], places: [tokyoPlace],
    fetchWarnings: okWarningsDuplicate([fuchuHiroshima, fuchuTokyo]),
    fetchQuakes: okQuakes([]), log: () => {},
  });
  assert.equal(second.events.length, 1);
  assert.deepEqual(second.events[0].places, ["自宅"]);
  assert.match(second.events[0].title, /府中市（コード 1320620）: 大雨警報/);
  // Forecast area is validated even for municipality places.
  const badArea = await pollOnce({
    prev: null, sinks: [],
    places: [{ ...tokyoPlace, area: "存在しない県" }],
    fetchWarnings: okWarningsDuplicate([]),
    fetchQuakes: okQuakes([]), log: () => {},
  });
  assert.equal(badArea.status, "partial");
  assert.match(badArea.errors.join("\n"), /存在しない県/);
  // Prefecture inconsistency between area and municipality errors.
  const inconsistent = await pollOnce({
    prev: null, sinks: [],
    places: [{ ...tokyoPlace, area: "神奈川" }],
    fetchWarnings: okWarningsDuplicate([]),
    fetchQuakes: okQuakes([]), log: () => {},
  });
  assert.equal(inconsistent.status, "partial");
  assert.match(inconsistent.errors.join("\n"), /範囲にはありません/);
  // Single-municipality mode: ambiguous name and broad query error
  // with matched names/codes instead of matching everything.
  for (const municipality of ["府中市", "市", "13"]) {
    const outcome = await pollOnce({
      prev: null, sinks: [], municipality,
      fetchWarnings: okWarningsDuplicate([]),
      fetchQuakes: okQuakes([]), log: () => {},
    });
    assert.equal(outcome.status, "partial", municipality);
    assert.match(outcome.errors.join("\n"), /府中市|広すぎます|短すぎます/);
  }
});


test("places: unproven municipality scope fails closed (B4 slice 6)", async () => {
  const tokyoPlace = {
    name: "自宅", lat: 35.67, lon: 139.48, area: "東京",
    radiusKm: 50, municipality: "府中市",
  };
  const fetchWith = (areas, municipalityWarnings, municipalities = duplicateMunicipalities) =>
    async () => ({
      ok: true,
      data: {
        title: "気象警報・注意報", warnings: [], areas,
        municipalityWarnings, municipalities,
      },
      source: warnSource,
    });
  const codedAreas = [
    { name: "東京都", code: "130000" },
    { name: "広島県", code: "340000" },
    { name: "神奈川県", code: "140000" },
  ];
  // Forecast area without a usable prefecture code (missing,
  // unrecognizable, or mixed coded/codeless matches): the
  // municipality must never be resolved nationwide. Before this
  // slice, a numeric municipality code from another prefecture
  // and a uniquely named out-of-area municipality both notified
  // the place with status ok.
  const yokohamaWarning = {
    kindName: "大雨警報", kindCode: "03", status: "発表",
    areaName: "横浜市", areaCode: "1410030", granularity: "municipality",
  };
  for (const [label, place, areas, warnings] of [
    ["codeless area, same-name municipality", tokyoPlace,
      [{ name: "東京都" }, ...codedAreas.slice(1)],
      [fuchuTokyo, fuchuHiroshima]],
    ["unrecognizable area code", tokyoPlace,
      [{ name: "東京都", code: "990000" }, ...codedAreas.slice(1)],
      [fuchuTokyo]],
    ["mixed coded/codeless matched areas", tokyoPlace,
      [{ name: "東京都", code: "130000" }, { name: "東京地方" }],
      [fuchuTokyo]],
    ["codeless area, other-prefecture municipality code",
      { ...tokyoPlace, municipality: "34208" },
      [{ name: "東京都" }, ...codedAreas.slice(1)],
      [fuchuHiroshima]],
    ["codeless area, unique out-of-area municipality",
      { ...tokyoPlace, municipality: "横浜市" },
      [{ name: "東京都" }, ...codedAreas.slice(1)],
      [yokohamaWarning]],
  ]) {
    const outcome = await pollOnce({
      prev: null, sinks: [], places: [place], notifyInitial: true,
      fetchWarnings: fetchWith(areas, warnings),
      fetchQuakes: okQuakes([]), log: () => {},
    });
    assert.equal(outcome.status, "partial", label);
    assert.match(outcome.errors.join("\n"), /area-code-missing/, label);
    assert.deepEqual(outcome.events, [], label);
    assert.equal(outcome.nextState.baselined.warnings, false, label);
  }
  const firstWithQuake = await pollOnce({
    prev: null, sinks: [], places: [tokyoPlace], notifyInitial: true,
    fetchWarnings: fetchWith([{ name: "東京都" }], [fuchuTokyo]),
    fetchQuakes: okQuakes([quake1]), log: () => {},
  });
  assert.equal(firstWithQuake.status, "partial");
  assert.deepEqual(firstWithQuake.events.map((e) => e.kind), ["quake-new"]);
  assert.equal(firstWithQuake.nextState.baselined.warnings, false);
  // After a baseline, a codeless-area bulletin degrades to
  // partial and keeps the warnings snapshot (never an all-clear,
  // never a nationwide match).
  const first = await pollOnce({
    prev: null, sinks: [], places: [tokyoPlace],
    fetchWarnings: fetchWith(codedAreas, [fuchuHiroshima]),
    fetchQuakes: okQuakes([]), log: () => {},
  });
  assert.equal(first.status, "ok");
  const degraded = await pollOnce({
    prev: first.nextState, sinks: [], places: [tokyoPlace],
    fetchWarnings: fetchWith(
      [{ name: "東京都" }, ...codedAreas.slice(1)],
      [fuchuHiroshima, fuchuTokyo],
    ),
    fetchQuakes: okQuakes([]), log: () => {},
  });
  assert.equal(degraded.status, "partial");
  assert.match(degraded.errors.join("\n"), /area-code-missing/);
  assert.deepEqual(degraded.events, []);
  assert.deepEqual(degraded.nextState.warnings, first.nextState.warnings);
  // Codeless municipality in the master, valid area: unknown,
  // not matched by name alone.
  const codelessMunicipality = await pollOnce({
    prev: null, sinks: [], places: [tokyoPlace], notifyInitial: true,
    fetchWarnings: fetchWith(
      codedAreas,
      [{ ...fuchuTokyo, areaCode: undefined }],
      [{ name: "府中市" }],
    ),
    fetchQuakes: okQuakes([]), log: () => {},
  });
  assert.equal(codelessMunicipality.status, "partial");
  assert.match(codelessMunicipality.errors.join("\n"), /確認できません/);
  assert.deepEqual(codelessMunicipality.events, []);
  // Coded master, but the warning itself carries no usable code
  // under the resolved name: unknown and loud, snapshot kept.
  // (A same-named warning with a usable other-prefecture code
  // stays proven out-of-scope: the baseline above was ok.)
  const codelessWarning = await pollOnce({
    prev: first.nextState, sinks: [], places: [tokyoPlace],
    fetchWarnings: fetchWith(
      codedAreas,
      [fuchuHiroshima, { ...fuchuTokyo, areaCode: undefined }],
    ),
    fetchQuakes: okQuakes([]), log: () => {},
  });
  assert.equal(codelessWarning.status, "partial");
  assert.match(codelessWarning.errors.join("\n"), /municipality-code-missing/);
  assert.deepEqual(codelessWarning.events, []);
  assert.deepEqual(codelessWarning.nextState.warnings, first.nextState.warnings);

  // Direct diffState (no master): name-only area + name-only
  // municipality cannot tell same-named municipalities apart.
  assert.throws(
    () => diffState(null, [fuchuTokyo, fuchuHiroshima], [], sources, {
      notifyInitial: true, places: [tokyoPlace],
    }),
    /pollOnce/,
  );
  // No potentially matching municipality warning: no rejection,
  // no event (quake/forecast-only diffs stay usable).
  assert.deepEqual(
    diffState(null, [kawasakiWind], [], sources, {
      notifyInitial: true, places: [tokyoPlace],
    }),
    [],
  );
  // Coded area scopes the name query by prefecture; codeless and
  // unrecognizable-code warnings never match by name alone.
  const codedAreaPlace = { ...tokyoPlace, area: "130000" };
  const scoped = diffState(
    null,
    [
      fuchuHiroshima,
      { ...fuchuTokyo, areaCode: undefined },
      { ...fuchuTokyo, areaCode: "9900010" },
      fuchuTokyo,
    ],
    [],
    sources,
    { notifyInitial: true, places: [codedAreaPlace] },
  );
  assert.equal(scoped.length, 1);
  assert.match(scoped[0].title, /府中市（コード 1320620）: 大雨警報/);
  assert.deepEqual(scoped[0].places, ["自宅"]);
  const active = snapshotState([fuchuTokyo], []);
  for (const areaCode of ["9900010", "130000", "340000"]) {
    const next = [{ ...fuchuTokyo, areaCode }];
    assert.deepEqual(
      diffState(active, next, [quake1], sources, { places: [codedAreaPlace] })
        .map((e) => e.kind),
      ["quake-new"],
    );
    const before = await pollOnce({
      prev: null, sinks: [], places: [tokyoPlace],
      fetchWarnings: fetchWith(codedAreas, [fuchuTokyo]),
      fetchQuakes: okQuakes([]), log: () => {},
    });
    const after = await pollOnce({
      prev: before.nextState, sinks: [], places: [tokyoPlace],
      fetchWarnings: fetchWith(codedAreas, next),
      fetchQuakes: okQuakes([quake1]), log: () => {},
    });
    assert.equal(after.status, "partial");
    assert.deepEqual(after.events.map((e) => e.kind), ["quake-new"]);
    assert.deepEqual(after.nextState.warnings, before.nextState.warnings);
  }
  // A numeric municipality code identifies the target even with
  // a name-only area; the other prefecture's same name is out.
  const byCode = diffState(null, [fuchuHiroshima, fuchuTokyo], [], sources, {
    notifyInitial: true,
    places: [{ ...tokyoPlace, municipality: "13206" }],
  });
  assert.equal(byCode.length, 1);
  assert.match(byCode[0].title, /府中市（コード 1320620）/);
  // Broad short code prefixes and disagreeing numeric area /
  // municipality codes are rejected, never widened.
  for (const place of [
    { ...codedAreaPlace, municipality: "13" },
    { ...codedAreaPlace, municipality: "34208" },
    { ...tokyoPlace, area: "990000" },
  ]) {
    assert.throws(
      () => diffState(null, [fuchuTokyo, fuchuHiroshima], [], sources, {
        notifyInitial: true, places: [place],
      }),
      /cannot be scoped/,
      JSON.stringify(place),
    );
  }
});

test("pollOnce: municipality-unavailable and unknown-after-baseline degrade to partial", async () => {
  const first = await pollOnce({
    prev: null, sinks: [], municipality: "横浜市",
    fetchWarnings: okWarningsMunicipality([heavyRain], [yokohamaRain]),
    fetchQuakes: okQuakes([quake1]), log: () => {},
  });
  assert.equal(first.status, "ok");
  // Queue a pending notification to prove retries continue.
  const prev = {
    ...first.nextState,
    pending: [{
      sink: "stdout",
      event: {
        kind: "warning-new", key: "k", title: "保留中の通知", body: "body",
        source: warnSource, urgency: "normal",
      },
      attempts: 1,
      firstFailedAt: new Date().toISOString(),
      lastError: "offline",
    }],
  };
  const delivered = [];
  const sink = {
    name: "stdout",
    send: async (event) => { delivered.push(event.title); return { ok: true }; },
  };
  for (const code of ["municipality-unavailable", "unknown-municipality"]) {
    delivered.length = 0;
    const outcome = await pollOnce({
      prev, sinks: [sink], municipality: "横浜市",
      fetchWarnings: async () => ({
        ok: false,
        error: { kind: "not-found", code, message: `${code} upstream` },
        source: warnSource,
      }),
      fetchQuakes: okQuakes([quake1, quake2]),
      log: () => {},
    });
    // Partial: quake diff + pending retry ran, warnings kept.
    assert.equal(outcome.status, "partial", code);
    assert.deepEqual(outcome.failedSources, ["warnings"], code);
    assert.equal(outcome.events.length, 1, code);
    assert.equal(outcome.events[0].kind, "quake-new", code);
    assert.deepEqual(delivered, ["保留中の通知", outcome.events[0].title], code);
    assert.deepEqual(outcome.nextState.warnings, prev.warnings, code);
    assert.equal(outcome.pendingNotifications, 0, code);
  }
  // Places mode: municipality vanishing from the master after a
  // baseline is partial, not a halt.
  const placeFirst = await pollOnce({
    prev: null, sinks: [], places: [yokohamaHome],
    fetchWarnings: okWarningsMunicipality([heavyRain], [yokohamaRain]),
    fetchQuakes: okQuakes([quake1]), log: () => {},
  });
  const vanished = await pollOnce({
    prev: placeFirst.nextState, sinks: [], places: [yokohamaHome],
    fetchWarnings: async () => ({
      ok: true,
      data: {
        title: "気象警報・注意報", warnings: [heavyRain],
        areas: bulletinAreas, municipalityWarnings: [],
        municipalities: [{ name: "川崎市", code: "1413050" }],
      },
      source: warnSource,
    }),
    fetchQuakes: okQuakes([quake1, quake2]), log: () => {},
  });
  assert.equal(vanished.status, "partial");
  assert.equal(vanished.events.length, 1);
  assert.equal(vanished.events[0].kind, "quake-new");
  assert.deepEqual(vanished.nextState.warnings, placeFirst.nextState.warnings);
});

// --- Tsunami bulletin watcher integration (VTSE41/VTSE42) ---

const tsunamiItem = (overrides = {}) => ({
  areaName: "宮城県",
  areaCode: "210",
  kindName: "津波警報",
  kindCode: "51",
  grade: "warning",
  firstHeight: { arrivalTime: "2026-12-09T00:20:00+09:00" },
  maxHeight: { valueMeters: 3, description: "３ｍ" },
  ...overrides,
});
const tsunamiData = (overrides = {}) => ({
  state: "active",
  bulletin: {
    title: "大津波警報・津波警報・津波注意報・津波予報",
    status: "通常",
    infoType: "発表",
    eventIds: ["20261209000100"],
    reportDateTime: "2026-12-09T00:03:00+09:00",
    items: [tsunamiItem()],
  },
  skippedNonOperational: 0,
  feedCoverage: { entriesChecked: 10 },
  ...overrides,
});
const tsunamiCycle = (prev, data, extra = {}) =>
  pollOnce({
    prev,
    sinks: [],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    fetchTsunami: okTsunami(data),
    log: () => {},
    ...extra,
  });

test("tsunami: new active bulletin notifies once, dedupes on re-poll, qualitative height verbatim", async () => {
  const major = tsunamiData({
    bulletin: {
      ...tsunamiData().bulletin,
      headlineText: "大津波警報を発表しました",
      items: [
        tsunamiItem({
          kindName: "大津波警報：発表",
          kindCode: "52",
          grade: "major-warning",
          firstHeight: { condition: "ただちに津波来襲と予測" },
          // 巨大 is qualitative (NaN upstream): no numeric value.
          maxHeight: { description: "巨大", condition: "不明" },
        }),
      ],
    },
  });
  const first = await tsunamiCycle(null, noTsunamiData);
  assert.deepEqual(first.events, []);
  assert.equal(first.tsunamiState, "no-bulletin-in-feed");

  const second = await tsunamiCycle(first.nextState, major);
  assert.equal(second.events.length, 1);
  const [event] = second.events;
  assert.equal(event.kind, "tsunami");
  assert.equal(event.urgency, "critical");
  assert.match(event.title, /大津波警報: 宮城県/);
  assert.match(event.body, /予想高さ: 巨大（公式表現）/);
  assert.doesNotMatch(event.body, /巨大m|予想高さ: \d/);
  assert.match(event.body, /ただちに津波来襲と予測（公式表現/);
  assert.match(event.body, /予報区内最速/);
  assert.match(event.body, /発表時刻: 2026-12-09T00:03:00\+09:00/);
  assert.match(event.body, /取得時刻: 2026-12-09T00:05:00\.000Z/);
  const message = formatEventMessage(event);
  assert.match(message, /出典: 気象庁 https:\/\/example\.invalid\/VTSE41\.xml/);
  assert.match(message, /公式の緊急速報の代替ではありません/);

  // Same bulletin re-polled: no re-notification.
  const third = await tsunamiCycle(second.nextState, major);
  assert.deepEqual(third.events, []);
  // Identical reissue with only a newer report time also dedupes.
  const reissued = tsunamiData({
    bulletin: {
      ...major.bulletin,
      reportDateTime: "2026-12-09T00:13:00+09:00",
    },
  });
  assert.deepEqual((await tsunamiCycle(second.nextState, reissued)).events, []);
});

test("tsunami: keep over-10m wording; do not infer an upper bound for raw 10", async () => {
  const baseline = await tsunamiCycle(null, noTsunamiData);
  for (const maxHeight of [{ valueMeters: 10, description: "１０ｍ超" }, { valueMeters: 10 }]) {
    const data = tsunamiData();
    data.bulletin.items = [tsunamiItem({
      kindName: "大津波警報：発表", kindCode: "53", grade: "major-warning", maxHeight,
    })];
    const result = await tsunamiCycle(baseline.nextState, data);
    assert.equal(result.events.length, 1);
    const { body } = result.events[0];
    assert.match(body, maxHeight.description
      ? /予想高さ: １０ｍ超（公式表現）/
      : /予想高さ: 不明（公式表現の記載なし）/);
    assert.doesNotMatch(body, /上限|10m/);
  }
});

test("tsunami: escalation re-notifies; advisory is normal, warning critical", async () => {
  const advisory = tsunamiData({
    bulletin: {
      ...tsunamiData().bulletin,
      items: [
        tsunamiItem({
          kindName: "津波注意報",
          kindCode: "62",
          grade: "advisory",
          maxHeight: { valueMeters: 1, description: "１ｍ" },
        }),
      ],
    },
  });
  const base = await tsunamiCycle(null, noTsunamiData);
  const adv = await tsunamiCycle(base.nextState, advisory);
  assert.equal(adv.events.length, 1);
  assert.equal(adv.events[0].urgency, "normal");
  assert.match(adv.events[0].title, /津波注意報: 宮城県/);
  assert.match(adv.events[0].body, /予想高さ: １ｍ（公式表現）/);
  // Arrival time carries the forecast-area-fastest caveat.
  assert.match(adv.events[0].body, /予報区内で最も早い第一波/);

  const escalated = await tsunamiCycle(adv.nextState, tsunamiData({
    bulletin: { ...tsunamiData().bulletin, reportDateTime: "2026-12-09T00:04:00+09:00" },
  }));
  assert.equal(escalated.events.length, 1);
  assert.equal(escalated.events[0].urgency, "critical");
  assert.match(escalated.events[0].title, /津波警報: 宮城県/);
});

test("tsunami: forecast-only, cleared and cancelled transitions notify with distinct wording", async () => {
  const base = await tsunamiCycle(null, tsunamiData(), {
    notifyInitial: true,
  });
  assert.equal(base.events.length, 1);

  const forecast = tsunamiData({
    state: "forecast-only",
    bulletin: {
      ...tsunamiData().bulletin,
      reportDateTime: "2026-12-09T02:03:00+09:00",
      items: [
        tsunamiItem({
          kindName: "津波予報（若干の海面変動）",
          kindCode: "73",
          grade: "forecast",
          firstHeight: undefined,
          maxHeight: { valueMeters: 0.2, description: "０．２ｍ未満" },
        }),
      ],
    },
  });
  const fc = await tsunamiCycle(base.nextState, forecast);
  assert.equal(fc.events.length, 1);
  assert.equal(fc.events[0].urgency, "normal");
  assert.match(fc.events[0].title, /津波予報に切り替え/);
  assert.match(fc.events[0].body, /若干の海面変動/);

  const cleared = tsunamiData({
    state: "cleared",
    bulletin: {
      ...tsunamiData().bulletin,
      reportDateTime: "2026-12-09T03:03:00+09:00",
      items: [
        tsunamiItem({
          kindName: "警報解除",
          kindCode: "50",
          grade: "cleared",
          firstHeight: undefined,
          maxHeight: undefined,
        }),
      ],
    },
  });
  const cl = await tsunamiCycle(fc.nextState, cleared);
  assert.equal(cl.events.length, 1);
  assert.equal(cl.events[0].urgency, "normal");
  assert.match(cl.events[0].title, /^解除: 津波警報・注意報/);
  assert.doesNotMatch(cl.events[0].title, /取消/);

  const cancelled = tsunamiData({
    state: "cancelled",
    bulletin: {
      ...tsunamiData().bulletin,
      infoType: "取消",
      reportDateTime: "2026-12-09T04:03:00+09:00",
      items: [],
    },
  });
  const ca = await tsunamiCycle(cl.nextState, cancelled);
  assert.equal(ca.events.length, 1);
  assert.equal(ca.events[0].urgency, "normal");
  assert.match(ca.events[0].title, /^取消:/);
  assert.match(ca.events[0].body, /解除（警報・注意報の終了）ではありません/);
  assert.doesNotMatch(ca.events[0].title, /解除/);
});

test("tsunami: no-bulletin and unknown never notify as safe; unknown bulletin notifies as unknown", async () => {
  const base = await tsunamiCycle(null, tsunamiData(), {
    notifyInitial: true,
  });
  // Bulletin aging out of the feed window is not an all-clear.
  const gone = await tsunamiCycle(base.nextState, noTsunamiData);
  assert.deepEqual(gone.events, []);
  assert.equal(gone.tsunamiState, "no-bulletin-in-feed");
  assert.deepEqual(gone.nextState.tsunami, base.nextState.tsunami);

  const unknown = tsunamiData({
    state: "unknown",
    bulletin: {
      ...tsunamiData().bulletin,
      reportDateTime: "2026-12-09T00:04:00+09:00",
      items: [
        tsunamiItem({ kindName: "未知の区分", kindCode: "99", grade: "unknown" }),
      ],
    },
  });
  const un = await tsunamiCycle(gone.nextState, unknown);
  assert.equal(un.events.length, 1);
  assert.equal(un.events[0].urgency, "normal");
  assert.match(un.events[0].title, /状態不明/);
  assert.match(un.events[0].body, /津波なし・安全・解除という意味ではありません/);
});

const tsunamiRelease = (reportDateTime) => tsunamiData({
  state: "cleared",
  bulletin: {
    ...tsunamiData().bulletin,
    reportDateTime,
    items: [tsunamiItem({
      kindName: "警報解除", kindCode: "50", grade: "cleared",
      firstHeight: undefined, maxHeight: undefined,
    })],
  },
});

test("tsunami: out-of-order clear cannot overwrite a warning across an empty feed or restart", async () => {
  const active = tsunamiData({
    bulletin: { ...tsunamiData().bulletin, reportDateTime: "2026-12-09T10:03:00+09:00" },
  });
  const base = await tsunamiCycle(null, active);
  const gap = await tsunamiCycle(base.nextState, noTsunamiData);
  const restart = parseState(serializeState(gap.nextState));
  assert.equal(restart.ok, true);
  const older = tsunamiRelease("2026-12-09T10:02:00+09:00");
  const source = {
    ...tsunamiSource, url: "https://example.invalid/20991231_VTSE41_latest.xml",
    publishedAt: older.bulletin.reportDateTime, retrievedAt: "2026-12-09T10:05:00+09:00",
  };
  for (const prev of [base.nextState, restart.data]) {
    assert.deepEqual(diffState(prev, [], [], sources, {
      tsunami: { data: older, source },
    }), []);
    const failed = await tsunamiCycle(prev, older, {
      fetchWarnings: okWarnings([heavyRain]), fetchQuakes: okQuakes([quake1]),
      fetchTsunami: async () => ({ ok: true, data: older, source }),
    });
    assert.equal(failed.status, "partial");
    assert.deepEqual(failed.failedSources, ["tsunami"]);
    assert.equal(failed.tsunamiState, undefined);
    assert.deepEqual(failed.events.map(e => e.kind).sort(), ["quake-new", "warning-new"]);
    assert.deepEqual(failed.nextState.tsunami, base.nextState.tsunami);
    assert.match(failed.errors.join(" "), /predates.*津波の状態は不明/);
    assert.ok(failed.errors.join(" ").includes(source.url));
    assert.ok(failed.errors.join(" ").includes(source.retrievedAt));
  }
  const repeat = await tsunamiCycle(restart.data, active);
  assert.deepEqual(repeat.events, []);
  // Newer in UTC, despite sorting earlier as a string.
  const newer = tsunamiRelease("2026-12-09T01:04:00Z");
  const released = await tsunamiCycle(repeat.nextState, newer);
  assert.equal(released.events.length, 1);
  assert.match(released.events[0].title, /^解除:/);
  assert.equal(released.nextState.tsunami.state, "cleared");
  const oldActive = await tsunamiCycle(released.nextState, active);
  assert.deepEqual(oldActive.events, []);
  assert.deepEqual(oldActive.nextState.tsunami, released.nextState.tsunami);
  const next = await tsunamiCycle(oldActive.nextState, tsunamiData({
    bulletin: { ...active.bulletin, reportDateTime: "2026-12-09T10:05:00+09:00", eventIds: ["20261209020000"] },
  }));
  assert.equal(next.events.length, 1);
  assert.equal(next.nextState.tsunami.state, "active");
});

test("tsunami: silent reissue advances ordering; older, untimed and same-time conflicting reports do not", async () => {
  const first = await tsunamiCycle(null, tsunamiData());
  const later = tsunamiData({
    bulletin: { ...tsunamiData().bulletin, reportDateTime: "2026-12-09T00:05:00+09:00" },
  });
  const reissue = await tsunamiCycle(first.nextState, later);
  assert.deepEqual(reissue.events, []);
  assert.equal(reissue.nextState.tsunami.reportDateTime, later.bulletin.reportDateTime);
  for (const data of [
    tsunamiData(), // even identical older content cannot regress the time
    tsunamiRelease("2026-12-09T00:04:00+09:00"),
    tsunamiRelease("2026-12-08T15:05:00Z"),
    tsunamiRelease(undefined),
    tsunamiData({
      state: "cancelled",
      bulletin: { ...later.bulletin, infoType: "取消", items: [] },
    }),
  ]) {
    const outcome = await tsunamiCycle(reissue.nextState, data);
    assert.equal(outcome.status, "partial");
    assert.deepEqual(outcome.failedSources, ["tsunami"]);
    assert.deepEqual(outcome.nextState.tsunami, reissue.nextState.tsunami);
    assert.deepEqual(outcome.events, []);
    assert.deepEqual(diffState(reissue.nextState, [], [], sources, {
      tsunami: { data, source: tsunamiSource },
    }), []);
  }
});

test("tsunami: untimed legacy snapshot cannot be resolved without a timed baseline", async () => {
  const base = await tsunamiCycle(null, tsunamiData());
  const saved = JSON.parse(serializeState(base.nextState));
  delete saved.tsunami.reportDateTime;
  const legacy = parseState(JSON.stringify(saved));
  assert.equal(legacy.ok, true);
  const release = tsunamiRelease("2026-12-09T00:02:00+09:00");
  for (const data of [
    release,
    tsunamiData({
      state: "cancelled",
      bulletin: { ...release.bulletin, infoType: "取消", items: [] },
    }),
    tsunamiData({
      state: "forecast-only",
      bulletin: { ...release.bulletin, items: [
        tsunamiItem({ kindName: "津波予報", kindCode: "73", grade: "forecast" }),
      ] },
    }),
    { ...tsunamiData(), stale: true },
  ]) {
    const outcome = await tsunamiCycle(legacy.data, data, { notifyInitial: true });
    assert.equal(outcome.status, "partial");
    assert.deepEqual(outcome.failedSources, ["tsunami"]);
    assert.equal(outcome.tsunamiState, undefined);
    assert.deepEqual(outcome.nextState.tsunami, legacy.data.tsunami);
    assert.deepEqual(outcome.events, []);
    assert.deepEqual(diffState(legacy.data, [], [], sources, {
      notifyInitial: true, tsunami: { data, source: tsunamiSource },
    }), []);
  }
  // A timed warning with identical content establishes the ordering
  // baseline without a duplicate alert. A subsequent real release works.
  const recovered = await tsunamiCycle(legacy.data, tsunamiData());
  assert.equal(recovered.tsunamiState, "active");
  assert.deepEqual(recovered.events, []);
  assert.equal(recovered.nextState.tsunami.reportDateTime, tsunamiData().bulletin.reportDateTime);
  const released = await tsunamiCycle(recovered.nextState, tsunamiRelease("2026-12-09T00:04:00+09:00"));
  assert.equal(released.events.length, 1);
  assert.match(released.events[0].title, /^解除:/);

  const newWarning = tsunamiData({
    bulletin: {
      ...tsunamiData().bulletin,
      headlineText: "岩手県の警報を解除しました",
      items: [
        tsunamiItem({ kindName: "津波注意報", kindCode: "62", grade: "advisory" }),
        tsunamiItem({ areaName: "岩手県", areaCode: "211", kindName: "警報解除", kindCode: "50", grade: "cleared" }),
      ],
    },
  });
  const firstTimed = await tsunamiCycle(legacy.data, newWarning);
  assert.equal(firstTimed.events.length, 1);
  assert.deepEqual(firstTimed.events[0].source, tsunamiSource);
  assert.equal(firstTimed.tsunamiState, "active");
  assert.deepEqual(firstTimed.nextState.tsunami.areas.map((a) => a.grade), ["advisory", "cleared"]);
  const initial = diffState(legacy.data, [], [], sources, {
    tsunamiBaseline: true, notifyInitial: true,
    tsunami: { data: newWarning, source: tsunamiSource },
  });
  assert.equal(initial.length, 1);
  for (const [event] of [firstTimed.events, initial]) {
    assert.match(event.title, /津波注意報/);
    assert.match(event.body, /宮城県: 津波注意報/);
    assert.match(event.body, /1件を省略。省略した予報区の状況は不明/);
    assert.doesNotMatch(event.body, /岩手県|引き下げ・一部解除/);
  }
});

test("tsunami: fetch failure preserves previous state and other notifications", async () => {
  const base = await tsunamiCycle(null, noTsunamiData);
  const active = await tsunamiCycle(base.nextState, tsunamiData());
  assert.equal(active.events.length, 1);

  // Tsunami down, but a new warning must still notify; the tsunami
  // snapshot is kept and the failure is surfaced as partial.
  const failed = await pollOnce({
    prev: active.nextState,
    sinks: [],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    fetchTsunami: failFetch("feed down"),
    log: () => {},
  });
  assert.equal(failed.status, "partial");
  assert.deepEqual(failed.failedSources, ["tsunami"]);
  assert.deepEqual(failed.events.map((e) => e.kind), ["warning-new"]);
  assert.deepEqual(failed.nextState.tsunami, active.nextState.tsunami);
  assert.equal(failed.tsunamiState, undefined);
  assert.match(failed.errors[0], /tsunami fetch failed/);
  assert.match(failed.errors[0], /津波なしではありません/);

  // Recovery with the same bulletin does not re-notify.
  const recovered = await tsunamiCycle(failed.nextState, tsunamiData(), {
    fetchWarnings: okWarnings([heavyRain]),
  });
  assert.deepEqual(recovered.events, []);

  // Malformed injected tsunami data degrades the same way.
  const malformed = await pollOnce({
    prev: active.nextState,
    sinks: [],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([quake1]),
    fetchTsunami: async () => ({
      ok: true,
      data: { state: "active" },
      source: tsunamiSource,
    }),
    log: () => {},
  });
  assert.equal(malformed.status, "partial");
  assert.deepEqual(malformed.failedSources, ["tsunami"]);
  assert.deepEqual(malformed.nextState.tsunami, active.nextState.tsunami);
});

test("tsunami: initial baseline silent unless notifyInitial; legacy state baselines once", async () => {
  const silent = await tsunamiCycle(null, tsunamiData());
  assert.deepEqual(silent.events, []);
  assert.equal(silent.nextState.tsunami.state, "active");

  const loud = await tsunamiCycle(null, tsunamiData(), {
    notifyInitial: true,
  });
  assert.equal(loud.events.length, 1);
  assert.equal(loud.events[0].urgency, "critical");

  // State file written before tsunami support: parses, and its first
  // tsunami fetch baselines silently instead of flooding.
  const legacy = snapshotState([heavyRain], [quake1]);
  assert.equal(legacy.tsunami, undefined);
  const parsed = parseState(serializeState(legacy));
  assert.equal(parsed.ok, true);
  const upgraded = await pollOnce({
    prev: parsed.data,
    sinks: [],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake1]),
    fetchTsunami: okTsunami(tsunamiData()),
    log: () => {},
  });
  assert.deepEqual(upgraded.events, []);
  assert.equal(upgraded.nextState.tsunami.state, "active");
  // From then on, changes diff normally.
  const cleared = tsunamiData({
    state: "cleared",
    bulletin: {
      ...tsunamiData().bulletin,
      reportDateTime: "2026-12-09T00:04:00+09:00",
      items: [
        tsunamiItem({
          kindName: "警報解除",
          kindCode: "50",
          grade: "cleared",
          firstHeight: undefined,
          maxHeight: undefined,
        }),
      ],
    },
  });
  const after = await tsunamiCycle(upgraded.nextState, cleared, {
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.equal(after.events.length, 1);
  assert.match(after.events[0].title, /^解除:/);

  // Malformed tsunami snapshot in state is rejected fail-closed.
  const bad = {
    ...upgraded.nextState,
    tsunami: { state: "active", key: "nope", areas: [] },
  };
  assert.equal(parseState(serializeState(bad)).ok, false);
});

test("tsunami: expired bulletin is marked expired, not presented as current", async () => {
  const base = await tsunamiCycle(null, noTsunamiData);
  const expiredForecast = tsunamiData({
    state: "forecast-only",
    expired: true,
    bulletin: {
      ...tsunamiData().bulletin,
      validDateTime: "2026-12-09T01:00:00+09:00",
      items: [
        tsunamiItem({
          kindName: "津波予報（若干の海面変動）",
          kindCode: "73",
          grade: "forecast",
          firstHeight: undefined,
          maxHeight: { description: "０．２ｍ未満" },
        }),
      ],
    },
  });
  const outcome = await tsunamiCycle(base.nextState, expiredForecast);
  assert.equal(outcome.events.length, 1);
  assert.match(outcome.events[0].title, /【期限切れ】/);
  assert.match(outcome.events[0].body, /有効期限（2026-12-09T01:00:00\+09:00）は過ぎています/);
  assert.match(outcome.events[0].body, /現在の状態とは限らないため/);
});

test("tsunami: registered places never filter it out; P2P path coexists", async () => {
  const place = { name: "自宅", lat: 35.4657, lon: 139.6223, area: "神奈川" };
  const warningsWithAreas = okWarningsWithAreas([], bulletinAreas);
  const first = await pollOnce({
    prev: null,
    sinks: [],
    places: [place],
    fetchWarnings: warningsWithAreas,
    fetchQuakes: okQuakes([]),
    fetchTsunami: okTsunami(noTsunamiData),
    log: () => {},
  });
  // Bulletin names 宮城県 only; the place's weather area is 神奈川.
  // Correspondence cannot be judged, so it must still notify, tagged
  // with the place name (never coordinates) plus the caveat. A quake
  // with a P2P tsunami assessment in the same cycle also notifies:
  // neither path suppresses the other.
  const quakeWarning = { ...quake1, tsunami: "Warning" };
  const second = await pollOnce({
    prev: first.nextState,
    sinks: [],
    places: [place],
    fetchWarnings: warningsWithAreas,
    fetchQuakes: okQuakes([quakeWarning]),
    fetchTsunami: okTsunami(tsunamiData()),
    log: () => {},
  });
  const tsunamiEvents = second.events.filter((e) => e.kind === "tsunami");
  assert.equal(tsunamiEvents.length, 1);
  assert.deepEqual(tsunamiEvents[0].places, ["自宅"]);
  assert.match(tsunamiEvents[0].body, /登録地点で絞り込まず通知しています/);
  assert.doesNotMatch(
    JSON.stringify(tsunamiEvents[0]),
    /35\.4657|139\.6223/,
  );
  assert.ok(second.events.some((e) => e.kind === "quake-new"));
  assert.doesNotMatch(serializeState(second.nextState), /35\.4657|139\.6223/);
});

test("tsunami: warnings+quakes failing still advances tsunami (partial)", async () => {
  const base = await tsunamiCycle(null, noTsunamiData);
  const outcome = await pollOnce({
    prev: base.nextState,
    sinks: [],
    fetchWarnings: failFetch(),
    fetchQuakes: failFetch(),
    fetchTsunami: okTsunami(tsunamiData()),
    log: () => {},
  });
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.failedSources, ["warnings", "quakes"]);
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].kind, "tsunami");
  assert.equal(outcome.nextState.tsunami.state, "active");
});

// ---- PR #12 review fixes ----

test("tsunami B4: warnings config error does not stop tsunami diff/notify/advance", async () => {
  const baseline = await tsunamiCycle(null, noTsunamiData);
  // No warnings baseline yet (e.g. first run had the typo): the
  // config error suppresses warnings/quakes, never tsunami.
  const prev = {
    ...baseline.nextState,
    baselined: { warnings: false, quakes: false, tsunami: true },
  };
  const outcome = await pollOnce({
    prev,
    sinks: [],
    fetchWarnings: async () => ({
      ok: false,
      error: { kind: "not-found", code: "unknown-area", message: "unknown warning area" },
      source: warnSource,
    }),
    fetchQuakes: okQuakes([quake1]),
    fetchTsunami: okTsunami(tsunamiData()),
    log: () => {},
  });
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.failedSources, ["warnings"]);
  assert.deepEqual(outcome.events.map((e) => e.kind), ["tsunami"]);
  assert.equal(outcome.nextState.tsunami.state, "active");
  // Quakes were suppressed, not baselined/advanced past quake1.
  assert.deepEqual(outcome.nextState.quakes, baseline.nextState.quakes);
});

test("tsunami B4: place scope failure before baseline still notifies tsunami", async () => {
  const outcome = await pollOnce({
    prev: null,
    sinks: [],
    places: [{ ...home, area: "神奈県" }],
    fetchWarnings: okWarningsWithAreas([heavyRain], bulletinAreas),
    fetchQuakes: okQuakes([quake1]),
    fetchTsunami: okTsunami(tsunamiData()),
    notifyInitial: true,
    log: () => {},
  });
  assert.equal(outcome.status, "partial");
  assert.ok(outcome.events.some((e) => e.kind === "tsunami"));
  assert.equal(outcome.nextState.tsunami.state, "active");
  assert.equal(outcome.nextState.baselined.warnings, false);
  assert.equal(outcome.nextState.baselined.quakes, false);
});

test("fetchers: throw/reject/hang become per-source failures, others notify", async () => {
  const baseline = await tsunamiCycle(null, noTsunamiData);
  const thrown = await pollOnce({
    prev: baseline.nextState,
    sinks: [],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    fetchTsunami: () => { throw new Error("boom"); },
    log: () => {},
  });
  assert.equal(thrown.status, "partial");
  assert.deepEqual(thrown.failedSources, ["tsunami"]);
  assert.deepEqual(thrown.nextState.tsunami, baseline.nextState.tsunami);

  const rejected = await pollOnce({
    prev: baseline.nextState,
    sinks: [],
    fetchWarnings: async () => { throw new Error("warnings down"); },
    fetchQuakes: okQuakes([]),
    fetchTsunami: okTsunami(tsunamiData()),
    log: () => {},
  });
  assert.equal(rejected.status, "partial");
  assert.deepEqual(rejected.events.map((e) => e.kind), ["tsunami"]);

  const hung = await pollOnce({
    prev: baseline.nextState,
    sinks: [],
    fetchWarnings: () => new Promise(() => {}),
    fetchQuakes: okQuakes([]),
    fetchTsunami: okTsunami(tsunamiData()),
    fetchDeadlineMs: 20,
    log: () => {},
  });
  assert.equal(hung.status, "partial");
  assert.deepEqual(hung.failedSources, ["warnings"]);
  assert.deepEqual(hung.events.map((e) => e.kind), ["tsunami"]);
  assert.match(hung.errors.join("\n"), /deadline/);
});

test("isTsunamiData: contradictory payloads are malformed partial, snapshot kept", async () => {
  const baseline = await tsunamiCycle(null, noTsunamiData);
  const bulletin = tsunamiData().bulletin;
  const variants = [
    // cancelled with items
    tsunamiData({ state: "cancelled", bulletin: { ...bulletin, infoType: "取消" } }),
    // cleared state with a warning grade
    tsunamiData({ state: "cleared" }),
    // active with only cleared
    tsunamiData({ bulletin: { ...bulletin, items: [
      tsunamiItem({ kindName: "警報解除", kindCode: "50", grade: "cleared" }) ] } }),
    // forecast-only with unknown mixed in
    tsunamiData({ state: "forecast-only", bulletin: { ...bulletin, items: [
      tsunamiItem({ kindName: "津波予報（若干の海面変動）", kindCode: "71", grade: "forecast" }),
      tsunamiItem({ areaName: "岩手県", areaCode: "211", kindName: "不明な区分", grade: "unknown" }),
    ] } }),
    // infoType mismatch
    tsunamiData({ bulletin: { ...bulletin, infoType: "取消" } }),
    tsunamiData({ bulletin: { ...bulletin, infoType: "訂正" } }),
    tsunamiData({ bulletin: { ...bulletin, serial: "2" } }),
    tsunamiData({ bulletin: { ...bulletin, eventIds: [] } }),
    tsunamiData({ bulletin: { ...bulletin, eventIds: ["202612090001"] } }),
    tsunamiData({ bulletin: { ...bulletin, eventIds: Array(1) } }),
    tsunamiData({ bulletin: { ...bulletin, eventIds: [...bulletin.eventIds, ...bulletin.eventIds] } }),
    // bad dates / types
    tsunamiData({ bulletin: { ...bulletin, reportDateTime: "garbage" } }),
    tsunamiData({ skippedNonOperational: -1 }),
    tsunamiData({ feedCoverage: { entriesChecked: 1.5 } }),
    // qualitative height carrying a numeric value
    tsunamiData({ bulletin: { ...bulletin, items: [
      tsunamiItem({ maxHeight: { description: "巨大", valueMeters: 10 } }) ] } }),
    tsunamiData({ bulletin: { ...bulletin, items: [
      tsunamiItem({ maxHeight: { valueMeters: -1 } }) ] } }),
    // duplicate areas
    tsunamiData({ bulletin: { ...bulletin, items: [tsunamiItem(), tsunamiItem()] } }),
    // gradeCounts mismatch
    tsunamiData({ gradeCounts: { warning: 2 } }),
  ];
  for (const data of variants) {
    const outcome = await tsunamiCycle(baseline.nextState, data);
    assert.equal(outcome.status, "partial", JSON.stringify(data.state));
    assert.deepEqual(outcome.failedSources, ["tsunami"]);
    assert.deepEqual(outcome.events, []);
    assert.deepEqual(outcome.nextState.tsunami, baseline.nextState.tsunami);
  }
});

test("tsunami unknown mixed: active keeps unknown explicit; forecast+unknown is unknown state wording", async () => {
  const baseline = await tsunamiCycle(null, noTsunamiData);
  const bulletin = tsunamiData().bulletin;
  const mixed = await tsunamiCycle(baseline.nextState, tsunamiData({
    hasUnknownGrade: true,
    gradeCounts: { warning: 1, unknown: 1 },
    bulletin: { ...bulletin, items: [
      tsunamiItem(),
      tsunamiItem({ areaName: "岩手県", areaCode: "211", kindName: "未知の区分", grade: "unknown" }),
    ] },
  }));
  assert.equal(mixed.events.length, 1);
  assert.match(mixed.events[0].title, /区分不明の予報区あり/);
  assert.match(mixed.events[0].body, /区分不明の予報区があります/);
  assert.match(mixed.events[0].body, /岩手県（公式区分: 未知の区分）/);
  assert.match(mixed.events[0].body, /津波なし・安全とは言えません/);

  const unknownState = await tsunamiCycle(mixed.nextState, tsunamiData({
    state: "unknown",
    hasUnknownGrade: true,
    bulletin: { ...bulletin, reportDateTime: "2026-12-09T00:04:00+09:00", items: [
      tsunamiItem({ kindName: "津波予報（若干の海面変動）", kindCode: "71", grade: "forecast" }),
      tsunamiItem({ areaName: "岩手県", areaCode: "211", kindName: "未知の区分", grade: "unknown" }),
    ] },
  }));
  assert.equal(unknownState.events.length, 1);
  assert.match(unknownState.events[0].title, /状態不明/);
  assert.match(unknownState.events[0].body, /全体を解除とは断定しません/);
});

test("tsunami 60 areas: severity order, omitted summary survives Discord truncation", async () => {
  const baseline = await tsunamiCycle(null, noTsunamiData);
  const items = [];
  for (let i = 0; i < 59; i++) {
    items.push(tsunamiItem({
      areaName: `予報区${String(i).padStart(2, "0")}`,
      areaCode: String(1000 + i),
      kindName: "警報解除", kindCode: "50", grade: "cleared",
      firstHeight: undefined, maxHeight: undefined,
    }));
  }
  // Major-warning area last in bulletin order must come first.
  items.push(tsunamiItem({
    areaName: "宮城県", areaCode: "220",
    kindName: "大津波警報", kindCode: "52", grade: "major-warning",
    maxHeight: { description: "巨大", condition: "不明" },
  }));
  const sent = [];
  const sinkRes = createDiscordSink("https://discord.example.invalid/hook", {
    fetchFn: async (url, init) => {
      sent.push(JSON.parse(init.body).content);
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(sinkRes.ok, true);
  const outcome = await pollOnce({
    prev: baseline.nextState,
    sinks: [sinkRes.data],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    fetchTsunami: okTsunami(tsunamiData({
      bulletin: { ...tsunamiData().bulletin, items },
    })),
    log: () => {},
  });
  assert.equal(outcome.events.length, 1);
  const body = outcome.events[0].body;
  assert.ok(body.indexOf("宮城県") < body.indexOf("予報区00"), body);
  assert.match(body, /対象予報区は全60件/);
  assert.match(body, /他35件を省略/);
  assert.match(body, /省略区分: 解除 35件/);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].length <= DISCORD_CONTENT_LIMIT, String(sent[0].length));
  assert.match(sent[0], /宮城県/);
  assert.match(sent[0], /他35件/);
  assert.match(sent[0], /出典/);
});

test("tsunami transitions: downgrade/partial release, escalation, removed area worded", async () => {
  const bulletin = tsunamiData().bulletin;
  const first = await tsunamiCycle(null, tsunamiData({
    bulletin: { ...bulletin, items: [
      tsunamiItem(),
      tsunamiItem({ areaName: "岩手県", areaCode: "211", kindName: "津波注意報", kindCode: "62", grade: "advisory" }),
      tsunamiItem({ areaName: "福島県", areaCode: "230", kindName: "津波注意報", kindCode: "62", grade: "advisory" }),
    ] },
  }));
  const second = await tsunamiCycle(first.nextState, tsunamiData({
    bulletin: { ...bulletin, reportDateTime: "2026-12-09T00:04:00+09:00", items: [
      tsunamiItem({ kindName: "大津波警報", kindCode: "52", grade: "major-warning" }),
      tsunamiItem({ areaName: "岩手県", areaCode: "211", kindName: "警報解除", kindCode: "50", grade: "cleared" }),
    ] },
  }));
  assert.equal(second.events.length, 1);
  assert.match(second.events[0].body, /引き上げ: 宮城県（津波警報→大津波警報）/);
  assert.match(second.events[0].body, /引き下げ・一部解除: 岩手県（津波注意報→解除）/);
  assert.match(second.events[0].body, /対象縮小: 前回対象だった 福島県/);
  assert.match(second.events[0].body, /解除の証明ではない/);
});

test("tsunami validDateTime-only extension does not re-notify; expiry flip does", async () => {
  const bulletin = tsunamiData().bulletin;
  const first = await tsunamiCycle(null, tsunamiData({
    bulletin: { ...bulletin, validDateTime: "2026-12-09T12:00:00+09:00" },
    expired: false,
  }));
  const extended = await tsunamiCycle(first.nextState, tsunamiData({
    bulletin: { ...bulletin, validDateTime: "2026-12-09T18:00:00+09:00" },
    expired: false,
  }));
  assert.deepEqual(extended.events, []);
  const expired = await tsunamiCycle(extended.nextState, tsunamiData({
    bulletin: { ...bulletin, validDateTime: "2026-12-09T18:00:00+09:00" },
    expired: true,
  }));
  assert.equal(expired.events.length, 1);
  assert.match(expired.events[0].title, /期限切れ/);
});

test("tsunami: a known clearance or cancellation ageing does not notify again", async () => {
  for (const sourceData of [
    tsunamiData({
      state: "cleared",
      bulletin: { ...tsunamiData().bulletin, items: [
        tsunamiItem({ kindName: "警報解除", kindCode: "50", grade: "cleared" }),
      ] },
    }),
    tsunamiData({
      state: "cancelled",
      bulletin: { ...tsunamiData().bulletin, infoType: "取消", items: [] },
    }),
  ]) {
    const first = await tsunamiCycle(null, sourceData);
    assert.equal(first.nextState.tsunami.state, sourceData.state);
    const aged = await tsunamiCycle(first.nextState, { ...sourceData, stale: true });
    assert.deepEqual(aged.events, []);
    assert.equal(aged.nextState.tsunami.stale, true);
  }
});

test("parseState: contradictory tsunami snapshot rejected; save/load round-trip keeps it", async () => {
  const cycle = await tsunamiCycle(null, tsunamiData({
    hasUnknownGrade: true,
    stale: true,
    bulletin: { ...tsunamiData().bulletin, items: [
      tsunamiItem(),
      tsunamiItem({ areaName: "岩手県", areaCode: "211", kindName: "未知の区分", grade: "unknown" }),
    ] },
  }));
  const state = cycle.nextState;
  assert.equal(state.tsunami.hasUnknownGrade, true);
  assert.equal(state.tsunami.stale, true);
  assert.equal(parseState(serializeState(state)).ok, true);
  const dir = await mkdtemp(join(tmpdir(), "skj-tsunami-state-"));
  const path = join(dir, "state.json");
  assert.equal((await saveStateFile(path, state)).ok, true);
  const loaded = await loadStateFile(path);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.data.tsunami, state.tsunami);
  for (const mutate of [
    (t) => { t.state = "cleared"; },
    (t) => { t.state = "cancelled"; t.infoType = "取消"; },
    (t) => { t.state = "forecast-only"; },
    (t) => { t.reportDateTime = "garbage"; },
    (t) => { t.areas.push({ ...t.areas[0] }); },
    (t) => { t.hasUnknownGrade = false; },
  ]) {
    const bad = JSON.parse(serializeState(state));
    mutate(bad.tsunami);
    assert.equal(parseState(JSON.stringify(bad)).ok, false);
  }
});

const slackTestUrl = "https://hooks.slack.com/services/TMOCK/BMOCK/SECRET-MOCK";

test("slack sink escapes mentions, truncates only body, and retains attribution", async () => {
  const calls = [];
  const sink = createSlackSink(slackTestUrl, {
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return new Response("ok");
    },
  });
  assert.equal(sink.ok, true);
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  assert.equal((await sink.data.send({ ...event, body: "<!channel> @here & " + "😺<".repeat(5000) })).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, slackTestUrl);
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.method, "POST");
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.mrkdwn, false);
  assert.equal(payload.unfurl_links, false);
  assert.equal(payload.unfurl_media, false);
  assert.equal(payload.link_names, undefined);
  assert.match(payload.text, /&lt;!channel&gt; @here &amp;/);
  assert.doesNotMatch(payload.text, /<!channel>/);
  assert.ok(payload.text.length <= 4000);
  assert.match(payload.text, /本文を省略/);
  assert.match(payload.text, /出典: 気象庁/);
  assert.match(payload.text, /公式の緊急速報の代替ではありません/);
});

test("slack refuses nonofficial URLs, redirects, unacknowledged sends and credential leaks", async () => {
  for (const bad of [
    "http://hooks.slack.com/services/T/B/S",
    "https://hooks.slack.com.evil.invalid/services/T/B/S",
    "https://hooks.slack.com/services/T/B/S?secret=S",
    "https://user:pass@hooks.slack.com/services/T/B/S",
    "https://hooks.slack.com/services/T/B",
  ]) assert.equal(createSlackSink(bad).ok, false);
  assert.equal(createSlackSink(slackTestUrl.replace("slack.com", "slack-gov.com")).ok, true);

  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  for (const fetchFn of [
    async () => new Response(null, { status: 307, headers: { location: slackTestUrl } }),
    async () => new Response(slackTestUrl, { status: 400 }),
    async () => new Response(slackTestUrl, { status: 200 }),
    async () => { throw new Error(slackTestUrl); },
  ]) {
    const result = await createSlackSink(slackTestUrl, { fetchFn }).data.send(event);
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error, /SECRET-MOCK/);
  }
  let attempted = 0;
  const sink = createSlackSink(slackTestUrl, {
    fetchFn: async () => { attempted++; return new Response("ok"); },
  });
  assert.equal((await sink.data.send({ ...event, title: "<".repeat(4000) })).ok, false);
  assert.equal(attempted, 0);
});

test("slack honors Retry-After before sending to the same sink again", async (t) => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  const sink = createSlackSink(slackTestUrl, {
    fetchFn: async () => {
      calls++;
      return calls === 1
        ? new Response(null, { status: 429, headers: { "Retry-After": "90" } })
        : new Response("ok");
    },
  });
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  const limited = await sink.data.send(event);
  assert.equal(limited.ok, false);
  assert.match(limited.error, /429/);
  now += 89_999;
  assert.equal((await sink.data.send(event)).ok, false);
  assert.equal(calls, 1);
  now++;
  assert.equal((await sink.data.send(event)).ok, true);
  assert.equal(calls, 2);
});

test("pollOnce: only Slack retries after a transport failure, and its webhook stays out of state and logs", async () => {
  const delivered = [];
  const printed = [];
  const logs = [];
  let attempts = 0;
  const slack = createSlackSink(slackTestUrl, {
    fetchFn: async (url, init) => {
      assert.equal(url, slackTestUrl);
      assert.equal(init.method, "POST");
      if (++attempts === 1) throw new Error("failed to connect to " + url);
      delivered.push(JSON.parse(init.body).text);
      return new Response("ok");
    },
  });
  assert.equal(slack.ok, true);
  const config = {
    sinks: [slack.data, createStdoutSink((line) => printed.push(line))],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    log: (line) => logs.push(line),
  };
  const first = await pollOnce({ ...config, prev: snapshotState([], []) });
  assert.equal(first.events.length, 1);
  assert.equal(attempts, 1);
  assert.equal(printed.length, 1);
  assert.equal(delivered.length, 0);
  assert.equal(first.sinkFailures.length, 1);
  const wire = serializeState(first.nextState);
  assert.doesNotMatch(wire, /SECRET-MOCK|hooks\.slack\.com/);
  assert.doesNotMatch(JSON.stringify(first.sinkFailures), /SECRET-MOCK|hooks\.slack\.com/);
  const disk = parseState(wire);
  assert.equal(disk.ok, true);
  assert.deepEqual(disk.data.pending.map((entry) => [entry.sink, entry.attempts]), [["slack", 1]]);

  const second = await pollOnce({ ...config, prev: disk.data });
  assert.equal(second.events.length, 0);
  assert.equal(second.sinkFailures.length, 0);
  assert.equal(second.pendingNotifications, 0);
  assert.equal(second.nextState.pending, undefined);
  assert.equal(attempts, 2);
  assert.equal(printed.length, 1);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /大雨警報/);
  assert.doesNotMatch(logs.join("\n"), /SECRET-MOCK|hooks\.slack\.com/);
});

test("pollOnce: Slack 429 stops Slack posts for remaining events, not other sink deliveries", async (t) => {
  let now = Date.parse("2026-12-09T12:00:00.000Z");
  t.mock.method(Date, "now", () => now);
  const delivered = [];
  const printed = [];
  let requests = 0;
  const slack = createSlackSink(slackTestUrl, {
    fetchFn: async (_url, init) => {
      if (++requests === 1) {
        return new Response(null, { status: 429, headers: { "Retry-After": "90" } });
      }
      delivered.push(JSON.parse(init.body).text);
      return new Response("ok");
    },
  });
  assert.equal(slack.ok, true);
  const config = {
    sinks: [slack.data, createStdoutSink((line) => printed.push(line))],
    fetchWarnings: okWarnings([heavyRain, strongWind]),
    fetchQuakes: okQuakes([]),
    now: () => new Date(now),
    log: () => {},
  };
  const first = await pollOnce({ ...config, prev: snapshotState([], []) });
  assert.equal(first.events.length, 2);
  assert.equal(first.pendingNotifications, 2);
  assert.ok(first.nextState.pending.every((entry) => entry.sink === "slack"));
  assert.deepEqual(first.sinkFailures.map((failure) => failure.sink), ["slack"]);
  assert.deepEqual(first.nextState.pending.map((entry) => entry.attempts), [1, 0]);
  assert.equal(requests, 1);
  assert.equal(printed.length, 2);
  assert.deepEqual(delivered, []);

  now += 90_000;
  const retry = await pollOnce({ ...config, prev: first.nextState });
  assert.equal(retry.events.length, 0);
  assert.equal(retry.pendingNotifications, 0);
  assert.equal(retry.nextState.pending, undefined);
  assert.equal(requests, 3);
  assert.equal(printed.length, 2);
  assert.equal(delivered.length, 2);
  assert.ok(delivered.some((line) => line.includes(heavyRain.kindName)));
  assert.ok(delivered.some((line) => line.includes(strongWind.kindName)));
});

test("pollOnce keeps active warnings when the JMA parser detects a missing Kind", async () => {
  const { parseWarningBulletin } = await import("../../core/dist/warnings.js");
  const source = "https://example.invalid/bulletin.xml";
  const bulletin = (kind) =>
    '<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title>' +
    '<Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>' +
    '<Head><ReportDateTime>2026-12-13T09:00:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>' +
    '<Body><Warning type="気象警報・注意報（府県予報区等）">' +
    '<Item>' + kind + '<Area><Name>神奈川県</Name><Code>140000</Code></Area></Item></Warning></Body></Report>';
  // B1: the previous snapshot names its (earlier) bulletin, so the
  // explicit all-clear in the newer bulletin may clear it.
  const previous = {
    ...snapshotState([heavyRain], []),
    warningsBulletin: {
      reportDateTime: "2026-12-13T08:00:00+09:00",
      sourceUrl: source,
    },
  };
  const collected = [];
  const options = {
    prev: previous,
    sinks: [createStdoutSink((line) => collected.push(line))],
    fetchQuakes: okQuakes([]),
    log: () => {},
  };
  const unknown = await pollOnce({
    ...options,
    fetchWarnings: async () => parseWarningBulletin(bulletin(""), source),
  });
  assert.equal(unknown.status, "partial");
  assert.deepEqual(unknown.failedSources, ["warnings"]);
  assert.deepEqual(unknown.nextState.warnings, previous.warnings);
  assert.deepEqual(unknown.events, []);
  assert.deepEqual(collected, []);

  const known = await pollOnce({
    ...options,
    fetchWarnings: async () =>
      parseWarningBulletin(bulletin("<Kind><Status>発表警報・注意報はなし</Status></Kind>"), source),
  });
  assert.deepEqual(known.events.map((event) => event.kind), ["warning-cleared"]);
  assert.equal(collected.length, 1);
});

test("pollOnce keeps active warnings if a newer aggregate omits InfoType", async () => {
  const { getWarnings } = await import("../../core/dist/warnings.js");
  const base = "https://example.invalid";
  const feedUrl = base + "/regular.xml";
  const source = base + "/20261213090000_0_VPWS50_010000.xml";
  const aggregate = "気象警報・注意報（Ｒ０６）（集約通報）";
  const previous = {
    ...snapshotState([heavyRain], []),
    warningsBulletin: {
      reportDateTime: "2026-12-13T08:00:00+09:00",
      sourceUrl: base + "/20261213080000_0_VPWS50_010000.xml",
    },
  };
  const sent = [];
  const options = {
    now: () => new Date("2026-12-13T09:05:00+09:00"),
    sinks: [createStdoutSink((line) => sent.push(line))],
    fetchQuakes: okQuakes([]),
    log: () => {},
  };
  const fetchWarnings = (infoType) => () => getWarnings({
    feedUrl,
    fetchFn: async (url) => {
      if (url === feedUrl) {
        return new Response(`<feed><entry><title>${aggregate}</title>` +
          `<updated>2026-12-13T00:00:00Z</updated><link href="${source}"/></entry></feed>`);
      }
      assert.equal(url, source);
      return new Response(`<Report><Control><Title>${aggregate}</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
        `<Head><ReportDateTime>2026-12-13T09:00:00+09:00</ReportDateTime>${infoType}` +
        "<InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>" +
        '<Body><Warning type="気象警報・注意報（府県予報区等）">' +
        '<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>' +
        '<Area><Name>神奈川県</Name><Code>140000</Code></Area></Item></Warning></Body></Report>');
    },
  });

  const unknown = await pollOnce({ ...options, prev: previous, fetchWarnings: fetchWarnings("") });
  assert.equal(unknown.status, "partial");
  assert.deepEqual(unknown.failedSources, ["warnings"]);
  assert.match(unknown.errors[0], /Head\/InfoType/);
  assert.deepEqual(unknown.nextState.warnings, previous.warnings);
  assert.deepEqual(unknown.nextState.warningsBulletin, previous.warningsBulletin);
  assert.deepEqual(unknown.events, []);
  assert.deepEqual(sent, []);

  const known = await pollOnce({
    ...options, prev: unknown.nextState,
    fetchWarnings: fetchWarnings("<InfoType>発表</InfoType>"),
  });
  assert.equal(known.status, "ok");
  assert.deepEqual(known.events.map((event) => event.kind), ["warning-cleared"]);
  assert.equal(sent.length, 1);
});

test("pollOnce: a long Slack Retry-After does not spend the outbox attempts", async (t) => {
  let now = Date.parse("2026-12-10T12:00:00.000Z");
  t.mock.method(Date, "now", () => now);
  const delivered = [];
  const printed = [];
  let requests = 0;
  const slack = createSlackSink(slackTestUrl, {
    fetchFn: async (_url, init) => {
      if (++requests === 1) {
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "7200" },
        });
      }
      delivered.push(JSON.parse(init.body).text);
      return new Response("ok");
    },
  });
  assert.equal(slack.ok, true);
  const wrapped = withMinUrgency(slack.data, "quiet");
  assert.equal(wrapped.ok, true);
  const config = {
    sinks: [wrapped.data, createStdoutSink((line) => printed.push(line))],
    fetchWarnings: okWarnings([heavyRain, strongWind]),
    fetchQuakes: okQuakes([]),
    now: () => new Date(now),
    log: () => {},
  };
  let result = await pollOnce({ ...config, prev: snapshotState([], []) });
  const firstSaved = parseState(serializeState(result.nextState));
  assert.equal(firstSaved.ok, true);
  const pending = firstSaved.data.pending;
  assert.deepEqual(pending.map((entry) => entry.attempts), [1, 0]);
  assert.equal(result.sinkFailures.length, 1);
  assert.equal(requests, 1);
  assert.equal(printed.length, 2);

  // Exercise the actual saved-state parser for every poll (including
  // the event first queued without a send). 23 polls exceed the 12
  // attempt cap but land before the two-hour Retry-After expires.
  for (let i = 0; i < 23; i++) {
    const saved = parseState(serializeState(result.nextState));
    assert.equal(saved.ok, true);
    now += 300_000;
    result = await pollOnce({ ...config, prev: saved.data });
    assert.equal(result.sinkFailures.length, 0);
    assert.equal(result.droppedNotifications, 0);
    assert.deepEqual(result.nextState.pending, pending);
    assert.equal(requests, 1);
  }
  assert.equal(printed.length, 2);
  assert.deepEqual(delivered, []);

  now += 300_000;
  result = await pollOnce({ ...config, prev: result.nextState });
  assert.equal(result.droppedNotifications, 0);
  assert.equal(result.pendingNotifications, 0);
  assert.equal(requests, 3);
  assert.equal(printed.length, 2);
  assert.ok(delivered.some((line) => line.includes(heavyRain.kindName)));
  assert.ok(delivered.some((line) => line.includes(strongWind.kindName)));
});

// --- Typhoon diff layer + pollOnce integration ---
// diffState/snapshotState options.typhoons pin the diff, snapshot,
// and state-file contract; pollOnce fetches typhoons throttled to
// TYPHOON_POLL_INTERVAL_SEC (tests at the end of this section).

const typhoonSource = {
  name: "気象庁",
  url: "https://example.invalid/VPTW60.xml",
  retrievedAt: "2026-12-11T00:05:00.000Z",
  publishedAt: "2026-12-11T00:03:00+09:00",
};
const typhoonBulletin = (overrides = {}) => ({
  title: "台風解析・予報情報",
  status: "通常",
  infoType: "発表",
  eventId: "TC2610",
  serial: "1",
  reportDateTime: "2026-12-11T00:03:00+09:00",
  name: "MORAKOT",
  nameKana: "モラコット",
  number: "2610",
  ended: false,
  analysis: {
    validTime: "2026-12-11T00:00:00+09:00",
    cycloneClass: "台風(TY)",
    intensityClass: "強い",
    center: { lat: 27.4, lon: 127.7 },
    location: "与論島の西北西約80km",
    movementDirection: "北北西",
    movementSpeedKmh: 20,
    centralPressureHpa: 970,
    maxWindSpeedMs: 35,
    maxGustSpeedMs: 50,
    windAreas: [],
  },
  forecasts: [],
  ...overrides,
});
const typhoonsData = (typhoons, overrides = {}) => ({
  state: typhoons.length > 0 ? "bulletins-in-feed" : "no-bulletin-in-feed",
  typhoons,
  activeCount: typhoons.filter((t) => !t.ended).length,
  endedCount: typhoons.filter((t) => t.ended).length,
  cancelledCount: 0,
  staleBulletins: [],
  skippedNonOperational: 0,
  feedCoverage: { entriesChecked: 10, bulletinsFetched: typhoons.length, uncheckedSlots: [] },
  ...overrides,
});
const typhoonOpt = (data) => ({ typhoons: { data, source: typhoonSource } });

test("typhoon diff: baseline is silent unless notifyInitial; snapshot round-trips", () => {
  const data = typhoonsData([typhoonBulletin()]);
  assert.deepEqual(diffState(null, [], [], sources, typhoonOpt(data)), []);
  const events = diffState(null, [], [], sources, {
    notifyInitial: true,
    ...typhoonOpt(data),
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "typhoon");
  assert.equal(events[0].urgency, "normal");
  assert.match(events[0].title, /台風第10号（MORAKOT／モラコット）/);
  assert.match(events[0].body, /予報円は中心が入る確率70%/);
  assert.match(events[0].body, /中心気圧: 970hPa/);

  const state = snapshotState([], [], new Date(), {}, undefined, data);
  assert.equal(state.typhoons["tc:TC2610"].number, "2610");
  assert.equal(state.typhoons["tc:TC2610"].intensityClass, "強い");
  const parsed = parseState(serializeState(state));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.typhoons, state.typhoons);
  // Same bulletin again: no re-notification.
  assert.deepEqual(diffState(state, [], [], sources, typhoonOpt(data)), []);
});

test("typhoon diff: new, escalation, ended; disappearance never notifies", () => {
  const empty = snapshotState([], [], new Date(), {}, undefined, typhoonsData([]));
  assert.deepEqual(empty.typhoons, {});

  let events = diffState(empty, [], [], sources, typhoonOpt(typhoonsData([typhoonBulletin()])));
  assert.deepEqual(events.map((e) => e.kind), ["typhoon"]);
  assert.match(events[0].title, /を確認/);

  const active = snapshotState([], [], new Date(), {}, undefined, typhoonsData([typhoonBulletin()]));
  // Routine reissue and downgrade: silent.
  const reissue = typhoonBulletin({ serial: "2", reportDateTime: "2026-12-11T03:03:00+09:00" });
  assert.deepEqual(diffState(active, [], [], sources, typhoonOpt(typhoonsData([reissue]))), []);
  const weaker = typhoonBulletin({
    serial: "2",
    analysis: { ...typhoonBulletin().analysis, intensityClass: undefined },
  });
  assert.deepEqual(diffState(active, [], [], sources, typhoonOpt(typhoonsData([weaker]))), []);
  // Intensity escalation notifies once.
  const stronger = typhoonBulletin({
    serial: "2", reportDateTime: "2026-12-11T03:03:00+09:00",
    analysis: { ...typhoonBulletin().analysis, intensityClass: "非常に強い" },
  });
  events = diffState(active, [], [], sources, typhoonOpt(typhoonsData([stronger])));
  assert.equal(events.length, 1);
  assert.match(events[0].title, /勢力が強まりました/);
  // Disappearance from the feed is not an ended event.
  assert.deepEqual(diffState(active, [], [], sources, typhoonOpt(typhoonsData([]))), []);
  // Explicit ended bulletin notifies, worded as 消滅等, quiet.
  const ended = typhoonBulletin({ serial: "9", reportDateTime: "2026-12-11T03:03:00+09:00", ended: true, remark: "台風消滅（温帯低気圧化）" });
  events = diffState(active, [], [], sources, typhoonOpt(typhoonsData([ended])));
  assert.equal(events.length, 1);
  assert.equal(events[0].urgency, "quiet");
  assert.match(events[0].title, /消滅等/);
  assert.match(events[0].body, /危険がないことを意味しません/);
  // First seen already ended: silent.
  assert.deepEqual(diffState(empty, [], [], sources, typhoonOpt(typhoonsData([ended]))), []);
});

test("typhoon diff: places are tagged with centre distance, never filtered", () => {
  const empty = snapshotState([], [], new Date(), {}, undefined, typhoonsData([]));
  const places = [{ name: "自宅", lat: 35.44, lon: 139.64, area: "神奈川" }];
  const events = diffState(empty, [], [], sources, {
    places,
    ...typhoonOpt(typhoonsData([typhoonBulletin()])),
  });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].places, ["自宅"]);
  assert.match(events[0].body, /自宅: 実況の中心まで直線で約\d+km/);
  assert.match(events[0].body, /暴風域に入るかどうかは判定していません/);
  assert.doesNotMatch(events[0].body, /35\.44|139\.64/);
});

test("typhoon diff: malformed data and malformed state fail closed", () => {
  const training = typhoonsData([typhoonBulletin({ status: "訓練" })]);
  assert.throws(
    () => diffState(null, [], [], sources, typhoonOpt(training)),
    TypeError,
  );
  const badCounts = typhoonsData([typhoonBulletin()], { activeCount: 0 });
  assert.throws(
    () => diffState(null, [], [], sources, typhoonOpt(badCounts)),
    TypeError,
  );
  // Q-01 slice 9: direct input must carry the official identity
  // core guarantees (EventID TC+YYNN, Serial n(1..)).
  for (const overrides of [
    { eventId: undefined }, { eventId: "2610" }, { eventId: "TC261" },
    { serial: undefined }, { serial: "0" }, { serial: "01" },
  ]) {
    assert.throws(
      () => diffState(null, [], [], sources,
        typhoonOpt(typhoonsData([typhoonBulletin(overrides)]))),
      TypeError,
      JSON.stringify(overrides),
    );
  }
  const state = snapshotState([], [], new Date(), {}, undefined, typhoonsData([typhoonBulletin()]));
  const tampered = JSON.parse(serializeState(state));
  tampered.typhoons["tc:TC2610"].eventId = "TC9999";
  assert.equal(parseState(JSON.stringify(tampered)).ok, false);
  // A pending typhoon event survives the state round-trip.
  const withPending = {
    ...state,
    pending: [{
      sink: "stdout",
      attempts: 1,
      firstFailedAt: "2026-12-11T00:10:00.000Z",
      lastError: "boom",
      event: {
        kind: "typhoon",
        key: "tc:TC2610|new|1",
        title: "台風情報",
        body: "本文",
        source: typhoonSource,
        urgency: "normal",
      },
    }],
  };
  assert.equal(parseState(serializeState(withPending)).ok, true);
});

test("typhoon diff: stale summary keeps identity without notifying", () => {
  const staleOnly = typhoonsData([], {
    state: "bulletins-in-feed",
    stale: true,
    staleBulletins: [{ eventId: "TC2610", number: "2610", ended: false, reportDateTime: "2026-12-10T12:03:00+09:00" }],
  });
  const state = snapshotState([], [], new Date(), {}, undefined, staleOnly);
  assert.equal(state.typhoons["tc:TC2610"].stale, true);
  assert.equal(parseState(serializeState(state)).ok, true);
  // Fresh bulletin for the stale-known cyclone is not "new".
  assert.deepEqual(
    diffState(state, [], [], sources, typhoonOpt(typhoonsData([typhoonBulletin()]))),
    [],
  );
});

test("typhoon poll: baseline, throttle, then due fetch notifies new cyclone", async () => {
  assert.equal(TYPHOON_POLL_INTERVAL_SEC, 1800);
  const t0 = new Date("2026-12-11T00:00:00.000Z");
  let fetches = 0;
  let data = typhoonsData([]);
  const fetchTyphoons = async () => {
    fetches++;
    return { ok: true, data, source: typhoonSource };
  };
  const base = {
    sinks: [createStdoutSink(() => {})],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    fetchTyphoons,
    log: () => {},
  };
  // First cycle: fetched and baselined silently (no bulletin in
  // feed is a real baseline, never worded as no typhoon).
  const first = await pollOnce({ ...base, prev: null, now: () => t0 });
  assert.equal(first.status, "ok");
  assert.equal(first.typhoonCheck, "fetched");
  assert.equal(first.typhoonsState, "no-bulletin-in-feed");
  assert.equal(first.typhoonsActiveCount, 0);
  assert.deepEqual(first.nextState.typhoons, {});
  assert.equal(first.nextState.typhoonsCheckedAt, t0.toISOString());
  assert.equal(fetches, 1);

  // 29 minutes later: throttled -- fetcher not called, no failure,
  // snapshot and checked-at carried over, state still round-trips.
  data = typhoonsData([typhoonBulletin()]);
  const throttled = await pollOnce({
    ...base,
    prev: first.nextState,
    now: () => new Date(t0.getTime() + 29 * 60 * 1000),
  });
  assert.equal(throttled.status, "ok");
  assert.equal(throttled.typhoonCheck, "throttled");
  assert.equal(throttled.typhoonsState, undefined);
  assert.deepEqual(throttled.events, []);
  assert.equal(fetches, 1);
  assert.deepEqual(throttled.nextState.typhoons, {});
  assert.equal(throttled.nextState.typhoonsCheckedAt, t0.toISOString());
  assert.equal(parseState(serializeState(throttled.nextState)).ok, true);

  // Exactly at the interval: due again; the new cyclone notifies.
  const due = await pollOnce({
    ...base,
    prev: throttled.nextState,
    now: () => new Date(t0.getTime() + TYPHOON_POLL_INTERVAL_SEC * 1000),
  });
  assert.equal(due.typhoonCheck, "fetched");
  assert.equal(due.typhoonsState, "bulletins-in-feed");
  assert.equal(due.typhoonsActiveCount, 1);
  assert.deepEqual(due.events.map((e) => e.kind), ["typhoon"]);
  assert.equal(fetches, 2);
  assert.ok(due.sources.typhoons);
});

test("typhoon poll: failure is partial, keeps snapshot, throttles retry, recovers", async () => {
  const t0 = new Date("2026-12-11T00:00:00.000Z");
  const base = {
    sinks: [createStdoutSink(() => {})],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    log: () => {},
  };
  // First cycle with the typhoon feed down: partial, other sources
  // baseline, typhoons stay unbaselined (never "no typhoon"), and
  // the attempt time is recorded so the retry is throttled.
  const first = await pollOnce({
    ...base,
    prev: null,
    fetchTyphoons: failFetch("extra_l down"),
    now: () => t0,
  });
  assert.equal(first.status, "partial");
  assert.deepEqual(first.failedSources, ["typhoons"]);
  assert.equal(first.typhoonCheck, "failed");
  assert.match(first.errors[0], /typhoons fetch failed/);
  assert.match(first.errors[0], /台風なし／接近なしではありません/);
  assert.equal(first.nextState.typhoons, undefined);
  assert.equal(first.nextState.baselined.typhoons, false);
  assert.equal(first.nextState.typhoonsCheckedAt, t0.toISOString());

  // Throttled cycle: no fetch, no failure, unbaselined flag kept.
  let fetches = 0;
  const counting = async () => {
    fetches++;
    return { ok: true, data: typhoonsData([typhoonBulletin()]), source: typhoonSource };
  };
  const throttled = await pollOnce({
    ...base,
    prev: first.nextState,
    fetchTyphoons: counting,
    now: () => new Date(t0.getTime() + 5 * 60 * 1000),
  });
  assert.equal(throttled.status, "ok");
  assert.equal(throttled.typhoonCheck, "throttled");
  assert.equal(fetches, 0);
  assert.equal(throttled.nextState.baselined.typhoons, false);

  // Due again: recovery baselines silently (the already-active
  // cyclone does not flood as new), flag clears.
  const recovered = await pollOnce({
    ...base,
    prev: throttled.nextState,
    fetchTyphoons: counting,
    now: () => new Date(t0.getTime() + TYPHOON_POLL_INTERVAL_SEC * 1000),
  });
  assert.equal(recovered.status, "ok");
  assert.equal(recovered.typhoonCheck, "fetched");
  assert.deepEqual(recovered.events, []);
  assert.equal(recovered.nextState.baselined, undefined);
  assert.equal(
    recovered.nextState.typhoons["tc:TC2610"].number,
    "2610",
  );
});

test("typhoon poll: config error and malformed result never silence or fabricate", async () => {
  const t0 = new Date("2026-12-11T00:00:00.000Z");
  // Unknown --area suppresses warnings/quakes only; typhoons still
  // baseline (like tsunami).
  const outcome = await pollOnce({
    prev: null,
    sinks: [createStdoutSink(() => assert.fail("must not notify"))],
    fetchWarnings: async () => ({
      ok: false,
      error: { kind: "not-found", code: "unknown-area", message: "unknown warning area" },
    }),
    fetchQuakes: okQuakes([quake1]),
    fetchTyphoons: okTyphoons(typhoonsData([typhoonBulletin()])),
    now: () => t0,
    log: () => {},
  });
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.failedSources, ["warnings"]);
  assert.equal(outcome.typhoonCheck, "fetched");
  assert.equal(outcome.nextState.typhoons["tc:TC2610"].number, "2610");

  // Malformed typhoon Result (training bulletin): typhoon source
  // failure, previous snapshot kept, others still advance.
  const prev = outcome.nextState;
  const malformed = await pollOnce({
    prev,
    sinks: [createStdoutSink(() => {})],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    fetchTyphoons: okTyphoons(
      typhoonsData([typhoonBulletin({ status: "訓練" })]),
    ),
    now: () => new Date(t0.getTime() + TYPHOON_POLL_INTERVAL_SEC * 1000),
    log: () => {},
  });
  assert.equal(malformed.status, "partial");
  assert.deepEqual(malformed.failedSources, ["typhoons"]);
  assert.deepEqual(malformed.nextState.typhoons, prev.typhoons);

  // A malformed checked-at time in the state file fails closed.
  const tampered = JSON.parse(serializeState(prev));
  tampered.typhoonsCheckedAt = "not-a-date";
  assert.equal(parseState(JSON.stringify(tampered)).ok, false);
  // snapshotState stamps the checked-at time it was taken at.
  const snap = snapshotState([], [], t0, {}, undefined, typhoonsData([]));
  assert.equal(snap.typhoonsCheckedAt, t0.toISOString());
});

test("typhoon poll: preserve unseen cyclones across incomplete coverage and diff on recovery", async () => {
  const t0 = new Date("2026-12-11T00:00:00.000Z");
  const a = typhoonBulletin();
  const b = typhoonBulletin({ eventId: "TC2611", number: "2611" });
  const c = typhoonBulletin({ eventId: "TC2612", number: "2612" });
  const prev = snapshotState([], [], t0, {}, undefined, typhoonsData([a, b, c]));
  const reportDateTime = "2026-12-11T03:03:00+09:00";
  const stronger = (bulletin) => ({
    ...bulletin, serial: "2", reportDateTime,
    analysis: { ...bulletin.analysis, intensityClass: "非常に強い" },
  });
  const base = {
    sinks: [createStdoutSink(() => {})],
    fetchWarnings: okWarnings([]), fetchQuakes: okQuakes([]), log: () => {},
  };
  const intervalMs = TYPHOON_POLL_INTERVAL_SEC * 1000;
  const partialData = typhoonsData([stronger(a)], {
    feedCoverage: { entriesChecked: 20, bulletinsFetched: 12, uncheckedSlots: ["VPTW61"] },
  });
  const partial = await pollOnce({
    ...base, prev, fetchTyphoons: okTyphoons(partialData),
    now: () => new Date(t0.getTime() + intervalMs),
  });
  assert.equal(partial.typhoonCheck, "fetched");
  assert.equal(partial.typhoonsActiveCount, 1);
  assert.deepEqual(partial.typhoonsUncheckedSlots, ["VPTW61"]);
  assert.deepEqual(partial.nextState.typhoons["tc:TC2611"], prev.typhoons["tc:TC2611"]);
  assert.deepEqual(partial.nextState.typhoons["tc:TC2612"], prev.typhoons["tc:TC2612"]);
  assert.deepEqual(partial.events.filter((e) => e.kind === "typhoon").map((e) => e.key), ["tc:TC2610|escalated|2"]);
  const saved = parseState(serializeState(partial.nextState));
  assert.equal(saved.ok, true);

  const ended = { ...c, ended: true, serial: "2", reportDateTime };
  const fullData = typhoonsData([stronger(a), stronger(b), ended]);
  const recovered = await pollOnce({
    ...base, prev: saved.data, fetchTyphoons: okTyphoons(fullData),
    now: () => new Date(t0.getTime() + 2 * intervalMs),
  });
  assert.deepEqual(recovered.typhoonsUncheckedSlots, []);
  assert.deepEqual(recovered.events.filter((e) => e.kind === "typhoon").map((e) => e.key), [
    "tc:TC2611|escalated|2", "tc:TC2612|ended|2",
  ]);

  const expired = await pollOnce({
    ...base, prev: recovered.nextState, fetchTyphoons: okTyphoons(typhoonsData([])),
    now: () => new Date(t0.getTime() + 4 * intervalMs),
  });
  assert.deepEqual(expired.nextState.typhoons, {});
  assert.deepEqual(expired.events.filter((e) => e.kind === "typhoon"), []);
});

// B2 slice 7: typhoon transitions in the outbox carry per-cyclone
// identity + generation; superseded entries expire and a queued
// 消滅等 is held while the current state is unknown.
const b2TyphoonCycle = (prev, sink, data, now, over = {}) =>
  pollOnce({
    prev,
    sinks: [sink],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    fetchTyphoons:
      data === null ? failFetch("extra_l down") : okTyphoons(data),
    now: () => now,
    log: () => {},
    ...over,
  });
const b2TyphoonT0 = new Date("2026-12-10T18:30:00.000Z");
const b2TyphoonAt = (n) =>
  new Date(b2TyphoonT0.getTime() + n * TYPHOON_POLL_INTERVAL_SEC * 1000);
const b2EndedBulletin = (serial = "2") =>
  typhoonBulletin({
    ended: true,
    serial,
    reportDateTime: "2026-12-11T03:03:00+09:00",
    remark: "温帯低気圧に変わりました",
  });

test("B2 typhoon: queued new expires when the cyclone ends before delivery", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TyphoonCycle(null, sink, typhoonsData([]), b2TyphoonAt(0));
  sink.down = true;
  const issued = await b2TyphoonCycle(
    base.nextState, sink, typhoonsData([typhoonBulletin()]), b2TyphoonAt(1),
  );
  assert.equal(issued.pendingNotifications, 1);
  assert.deepEqual(issued.nextState.pending[0].transition, {
    source: "typhoon",
    key: "tc:TC2610",
    direction: "issued",
    generation: 1,
    change: "new",
  });
  assert.equal(issued.nextState.typhoonTransitionSeq, 1);
  assert.equal(parseState(serializeState(issued.nextState)).ok, true);

  // Tampered identity / sequence is corrupt state, fail-closed.
  const tamper = (mutate) => {
    const state = JSON.parse(serializeState(issued.nextState));
    mutate(state);
    return parseState(JSON.stringify(state)).ok;
  };
  assert.equal(tamper((st) => { st.pending[0].transition.direction = "cleared"; }), false);
  assert.equal(tamper((st) => { st.pending[0].transition.change = "ended"; }), false);
  assert.equal(tamper((st) => { st.pending[0].transition.key = "tc:TC9999"; }), false);
  assert.equal(tamper((st) => { st.pending[0].transition.generation = 2; }), false);
  assert.equal(tamper((st) => { delete st.typhoonTransitionSeq; }), false);
  assert.equal(tamper((st) => { st.typhoonTransitionSeq = -1; }), false);

  // The cyclone ends before the queued new notice is delivered:
  // only the 消滅等 notice arrives, the stale new one is dropped
  // as superseded without a delivery attempt.
  sink.down = false;
  const ended = await b2TyphoonCycle(
    issued.nextState, sink, typhoonsData([b2EndedBulletin()]), b2TyphoonAt(2),
  );
  assert.deepEqual(delivered, [
    "台風情報: 台風第10号（MORAKOT／モラコット）は消滅等",
  ]);
  assert.equal(ended.pendingNotifications, 0);
  assert.equal(ended.droppedNotifications, 1);
  assert.equal(ended.droppedNotificationsByReason.superseded, 1);
  assert.equal(ended.nextState.typhoonTransitionSeq, 2);
});

test("B2 typhoon: queued ended held while unknown, dropped on re-activation", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TyphoonCycle(
    null, sink, typhoonsData([typhoonBulletin()]), b2TyphoonAt(0),
  );
  sink.down = true;
  const ended = await b2TyphoonCycle(
    base.nextState, sink, typhoonsData([b2EndedBulletin()]), b2TyphoonAt(1),
  );
  assert.equal(ended.nextState.pending[0].transition.direction, "cleared");
  assert.equal(ended.nextState.pending[0].attempts, 1);

  // Fetch fails: held -- not sent, not dropped, no attempt charged.
  sink.down = false;
  const logs = [];
  const unknown = await b2TyphoonCycle(
    ended.nextState, sink, null, b2TyphoonAt(2),
    { log: (line) => logs.push(line) },
  );
  assert.deepEqual(delivered, []);
  assert.equal(unknown.pendingNotifications, 1);
  assert.equal(unknown.nextState.pending[0].attempts, 1);
  assert.equal(unknown.droppedNotifications, 0);
  assert.match(logs.join("\n"), /held.*typhoon state unknown/);

  // Cyclone absent from the feed proves neither direction: held.
  const absent = await b2TyphoonCycle(
    unknown.nextState, sink, typhoonsData([]), b2TyphoonAt(3),
  );
  assert.deepEqual(delivered, []);
  assert.equal(absent.pendingNotifications, 1);
  assert.equal(absent.nextState.pending[0].attempts, 1);

  // Active again under the same identity: the stale 消滅等 is
  // dropped and only the fresh confirmation is delivered.
  const back = await b2TyphoonCycle(
    absent.nextState, sink,
    typhoonsData([typhoonBulletin({ serial: "3", reportDateTime: "2026-12-11T04:03:00+09:00" })]), b2TyphoonAt(4),
  );
  assert.deepEqual(delivered, [
    "台風情報: 台風第10号（MORAKOT／モラコット）を確認",
  ]);
  assert.equal(back.pendingNotifications, 0);
  assert.equal(back.droppedNotificationsByReason.superseded, 1);
});

test("B2 typhoon: queued ended delivered once the same ended bulletin is current", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TyphoonCycle(
    null, sink, typhoonsData([typhoonBulletin()]), b2TyphoonAt(0),
  );
  sink.down = true;
  const ended = await b2TyphoonCycle(
    base.nextState, sink, typhoonsData([b2EndedBulletin()]), b2TyphoonAt(1),
  );
  sink.down = false;
  const retry = await b2TyphoonCycle(
    ended.nextState, sink, typhoonsData([b2EndedBulletin()]), b2TyphoonAt(2),
  );
  assert.deepEqual(delivered, [
    "台風情報: 台風第10号（MORAKOT／モラコット）は消滅等",
  ]);
  assert.equal(retry.pendingNotifications, 0);
  assert.equal(retry.droppedNotifications, 0);
});

test("B2 typhoon: queued escalation expires when intensity falls back", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TyphoonCycle(
    null, sink, typhoonsData([typhoonBulletin()]), b2TyphoonAt(0),
  );
  const stronger = typhoonBulletin({
    serial: "2", reportDateTime: "2026-12-11T03:03:00+09:00",
    analysis: { ...typhoonBulletin().analysis, intensityClass: "非常に強い" },
  });
  sink.down = true;
  const escalated = await b2TyphoonCycle(
    base.nextState, sink, typhoonsData([stronger]), b2TyphoonAt(1),
  );
  assert.equal(escalated.nextState.pending[0].transition.change, "escalated");
  assert.equal(
    escalated.nextState.pending[0].transition.intensityClass, "非常に強い",
  );
  // Back to 強い with no new transition event: the queued
  // escalation assertion is stale and expires undelivered.
  sink.down = false;
  const fell = await b2TyphoonCycle(
    escalated.nextState, sink,
    typhoonsData([typhoonBulletin({ serial: "3", reportDateTime: "2026-12-11T04:03:00+09:00" })]), b2TyphoonAt(2),
  );
  assert.deepEqual(delivered, []);
  assert.equal(fell.pendingNotifications, 0);
  assert.equal(fell.droppedNotificationsByReason.superseded, 1);
});

test("B2 typhoon: legacy entries keep historical retry, legacy ended held", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TyphoonCycle(
    null, sink, typhoonsData([typhoonBulletin()]), b2TyphoonAt(0),
  );
  sink.down = true;
  const ended = await b2TyphoonCycle(
    base.nextState, sink, typhoonsData([b2EndedBulletin()]), b2TyphoonAt(1),
  );
  // Simulate an entry queued before transition identity existed.
  const legacy = JSON.parse(serializeState(ended.nextState));
  delete legacy.pending[0].transition;
  delete legacy.typhoonTransitionSeq;
  const legacyState = parseState(JSON.stringify(legacy));
  assert.equal(legacyState.ok, true);
  sink.down = false;
  // Even with the ended bulletin current, a legacy 消滅等 cannot
  // prove its place in the transition order: held, not delivered.
  const held = await b2TyphoonCycle(
    legacyState.data, sink, typhoonsData([b2EndedBulletin()]), b2TyphoonAt(2),
  );
  assert.deepEqual(delivered, []);
  assert.equal(held.pendingNotifications, 1);
  // Proven active again drops it; only the fresh notice arrives.
  const back = await b2TyphoonCycle(
    held.nextState, sink,
    typhoonsData([typhoonBulletin({ serial: "3", reportDateTime: "2026-12-11T04:03:00+09:00" })]), b2TyphoonAt(3),
  );
  assert.deepEqual(delivered, [
    "台風情報: 台風第10号（MORAKOT／モラコット）を確認",
  ]);
  assert.equal(back.pendingNotifications, 0);
  assert.equal(back.droppedNotificationsByReason.superseded, 1);
});

test("B2 typhoon: reverse and same-time conflicts do not replace order or retry an end", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TyphoonCycle(null, sink, typhoonsData([typhoonBulletin()]), b2TyphoonAt(0));
  sink.down = true;
  const endedBulletin = b2EndedBulletin();
  const ended = await b2TyphoonCycle(base.nextState, sink, typhoonsData([endedBulletin]), b2TyphoonAt(1));
  assert.equal(ended.pendingNotifications, 1);
  sink.down = false;
  const empty = await b2TyphoonCycle(ended.nextState, sink, typhoonsData([]), b2TyphoonAt(2));
  const saved = parseState(serializeState(empty.nextState));
  assert.equal(saved.ok, true);
  const other = typhoonBulletin({ eventId: "TC2611", number: "2611", reportDateTime: "2026-12-11T04:03:00+09:00" });
  const reverse = await b2TyphoonCycle(saved.data, sink, typhoonsData([typhoonBulletin(), other]), b2TyphoonAt(3));
  assert.deepEqual(reverse.events.map((e) => e.key), ["tc:TC2611|new|1"]);
  assert.equal(reverse.pendingNotifications, 1);
  assert.equal(reverse.droppedNotifications, 0);
  assert.equal(reverse.nextState.typhoons["tc:TC2610"].ended, true);
  const conflict = await b2TyphoonCycle(reverse.nextState, sink, typhoonsData([
    { ...endedBulletin, remark: "同時刻だが内容が異なる" }, other,
  ]), b2TyphoonAt(4));
  assert.equal(conflict.pendingNotifications, 1);
  assert.equal(conflict.events.length, 0);
  const incomplete = await b2TyphoonCycle(conflict.nextState, sink, typhoonsData([endedBulletin, other], {
    feedCoverage: { entriesChecked: 2, bulletinsFetched: 2, uncheckedSlots: ["VPTW61"] },
  }), b2TyphoonAt(5));
  assert.equal(incomplete.pendingNotifications, 1);
  const exact = await b2TyphoonCycle(incomplete.nextState, sink, typhoonsData([endedBulletin, other]), b2TyphoonAt(6));
  assert.equal(exact.pendingNotifications, 0);
  assert.deepEqual(delivered, [
    "台風情報: 台風第11号（MORAKOT／モラコット）を確認",
    "台風情報: 台風第10号（MORAKOT／モラコット）は消滅等",
  ]);
  const newerActive = typhoonBulletin({ serial: "3", reportDateTime: "2026-12-11T04:03:00+09:00" });
  const active = await b2TyphoonCycle(exact.nextState, sink, typhoonsData([newerActive, other]), b2TyphoonAt(7));
  const oldEnd = await b2TyphoonCycle(active.nextState, sink, typhoonsData([endedBulletin, other]), b2TyphoonAt(8));
  assert.equal(oldEnd.events.length, 0);
  assert.equal(oldEnd.nextState.typhoons["tc:TC2610"].ended, false);
});

test("B2 typhoon: missing or unknown intensity does not prove a downgrade", async () => {
  for (const intensityClass of [undefined, "未知の区分"]) {
    const { sink, delivered } = b2Sink();
    const baseline = typhoonBulletin();
    const base = await b2TyphoonCycle(null, sink, typhoonsData([baseline]), b2TyphoonAt(0));
    const stronger = typhoonBulletin({
      serial: "2", reportDateTime: "2026-12-11T03:03:00+09:00",
      analysis: { ...baseline.analysis, intensityClass: "非常に強い" },
    });
    sink.down = true;
    const pending = await b2TyphoonCycle(base.nextState, sink, typhoonsData([stronger]), b2TyphoonAt(1));
    sink.down = false;
    const unknown = typhoonBulletin({
      serial: "3", reportDateTime: "2026-12-11T04:03:00+09:00",
      analysis: { ...baseline.analysis, intensityClass },
    });
    const next = await b2TyphoonCycle(pending.nextState, sink, typhoonsData([unknown]), b2TyphoonAt(2));
    assert.equal(next.droppedNotificationsByReason.superseded, 0);
    assert.deepEqual(delivered, ["台風情報: 台風第10号（MORAKOT／モラコット）の勢力が強まりました"]);
  }
});

test("B2 typhoon: partial ended and older stale summaries cannot replace accepted proof", async () => {
  const { sink, delivered } = b2Sink();
  const baseline = typhoonBulletin();
  const base = await b2TyphoonCycle(null, sink, typhoonsData([baseline]), b2TyphoonAt(0));
  const ended = b2EndedBulletin();
  const partial = await b2TyphoonCycle(base.nextState, sink, typhoonsData([ended], {
    feedCoverage: { entriesChecked: 2, bulletinsFetched: 1, uncheckedSlots: ["VPTW61"] },
  }), b2TyphoonAt(1));
  assert.deepEqual(delivered, []);
  assert.equal(partial.nextState.typhoons["tc:TC2610"].ended, false);
  const complete = await b2TyphoonCycle(partial.nextState, sink, typhoonsData([ended]), b2TyphoonAt(2));
  assert.equal(delivered.length, 1);
  const stale = await b2TyphoonCycle(complete.nextState, sink, typhoonsData([], {
    state: "bulletins-in-feed",
    staleBulletins: [{ eventId: "TC2610", number: "2610", reportDateTime: baseline.reportDateTime, ended: false }],
  }), b2TyphoonAt(3));
  assert.equal(stale.nextState.typhoons["tc:TC2610"].ended, true);
  const reversed = await b2TyphoonCycle(stale.nextState, sink, typhoonsData([baseline]), b2TyphoonAt(4));
  assert.equal(reversed.nextState.typhoons["tc:TC2610"].ended, true);
  const future = await b2TyphoonCycle(reversed.nextState, sink, typhoonsData([
    { ...baseline, reportDateTime: "2026-12-11T12:03:00+09:00" },
  ]), b2TyphoonAt(5));
  assert.equal(future.nextState.typhoons["tc:TC2610"].ended, true);
  assert.equal(delivered.length, 1);
});

test("B2 typhoon: newer withdrawal or conflict blocks old cleared text across restart", async () => {
  for (const reason of ["cancelled", "conflict"]) {
    for (const eventId of ["TC2610", undefined]) {
      const { sink, delivered } = b2Sink();
      const baseline = typhoonBulletin();
      const base = await b2TyphoonCycle(null, sink, typhoonsData([baseline]), b2TyphoonAt(0));
      const ended = b2EndedBulletin();
      sink.down = true;
      const pending = await b2TyphoonCycle(base.nextState, sink, typhoonsData([ended]), b2TyphoonAt(1));
      sink.down = false;
      const receipt = { eventId, reason, reportDateTime: "2026-12-11T04:03:00+09:00",
        sourceUrls: ["https://example.invalid/data/0001_VPTW60_01.xml"] };
      const receiptData = typhoonsData([], {
        state: reason === "cancelled" ? "cancelled" : "unverified",
        cancelledCount: reason === "cancelled" ? 1 : 0,
        orderExclusions: [receipt],
        feedCoverage: { entriesChecked: 1, bulletinsFetched: 1,
          uncheckedSlots: reason === "conflict" ? ["VPTW60"] : [] },
      });
      const received = await b2TyphoonCycle(pending.nextState, sink, receiptData, b2TyphoonAt(2));
      assert.equal(received.pendingNotifications, 1);
      assert.deepEqual(received.events, []);
      const saved = parseState(serializeState(received.nextState));
      assert.equal(saved.ok, true);
      assert.equal(saved.data.typhoonOrderExclusions[eventId ? "tc:TC2610" : "*"].reason, reason);
      const replay = await b2TyphoonCycle(saved.data, sink, typhoonsData([ended]), b2TyphoonAt(3));
      assert.equal(replay.pendingNotifications, 1);
      assert.equal(replay.nextState.pending[0].attempts, 1);
      assert.deepEqual(replay.events, []);
      assert.deepEqual(delivered, []);
    }
  }
});

test("B2 typhoon: unread same-slot peers fence older ends across restart without silencing other alerts", async () => {
  const { sink, delivered } = b2Sink();
  const active = typhoonBulletin();
  const baseline = await b2TyphoonCycle(null, sink, typhoonsData([active]), b2TyphoonAt(0));
  const unknown = await b2TyphoonCycle(baseline.nextState, sink, typhoonsData([], {
    state: "unverified",
    feedCoverage: { entriesChecked: 2, bulletinsFetched: 0, uncheckedSlots: ["VPTW60"], orderingGapSlots: ["VPTW60"] },
  }), b2TyphoonAt(1));
  const restored = parseState(serializeState(unknown.nextState));
  assert.equal(restored.ok, true);
  assert.equal(restored.data.typhoonUnknownOrderObservedAt, b2TyphoonAt(1).toISOString());
  const other = { ...active, eventId: "TC2611", number: "2611", reportDateTime: "2026-12-11T04:03:00+09:00" };
  const old = await b2TyphoonCycle(restored.data, sink, typhoonsData([b2EndedBulletin(), other]), b2TyphoonAt(2));
  assert.deepEqual(old.events.map((e) => e.key), ["tc:TC2611|new|1"]);
  assert.equal(old.nextState.typhoons["tc:TC2610"].ended, false);
  const better = { ...b2EndedBulletin("3"), reportDateTime: "2026-12-11T04:03:00+09:00" };
  const forward = await b2TyphoonCycle(old.nextState, sink, typhoonsData([better, other]), b2TyphoonAt(3));
  assert.deepEqual(forward.events.map((e) => e.key), ["tc:TC2610|ended|3"]);
  assert.equal(delivered.length, 2);
});

test("B2 typhoon: keyed withdrawal holds queued issuance only for the withdrawn cyclone", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TyphoonCycle(null, sink, typhoonsData([]), b2TyphoonAt(0));
  const a = typhoonBulletin();
  const b = typhoonBulletin({ eventId: "TC2611", number: "2611" });
  sink.down = true;
  const issued = await b2TyphoonCycle(base.nextState, sink, typhoonsData([a, b]), b2TyphoonAt(1));
  assert.equal(issued.pendingNotifications, 2);
  sink.down = false;
  const withdrawal = await b2TyphoonCycle(issued.nextState, sink, typhoonsData([b], {
    cancelledCount: 1,
    orderExclusions: [{ eventId: "TC2610", reportDateTime: "2026-12-11T03:30:00+09:00",
      reason: "cancelled", sourceUrls: ["https://example.invalid/data/0001_VPTW60_01.xml"] }],
  }), b2TyphoonAt(2));
  assert.equal(withdrawal.pendingNotifications, 1);
  assert.equal(withdrawal.nextState.pending[0].event.key, "tc:TC2610|new|1");
  assert.deepEqual(delivered, ["台風情報: 台風第11号（MORAKOT／モラコット）を確認"]);
  const saved = parseState(serializeState(withdrawal.nextState));
  assert.equal(saved.ok, true);
  const overdue = await b2TyphoonCycle(saved.data, sink, null, b2TyphoonAt(18));
  assert.equal(overdue.pendingNotifications, 1);
  assert.equal(overdue.nextState.pending[0].attempts, 1);
  assert.equal(delivered.length, 1);
  const boundary = await b2TyphoonCycle(overdue.nextState, sink, null, new Date("2026-12-18T03:31:00+09:00"));
  assert.equal(boundary.pendingNotifications, 1);
  assert.equal(delivered.length, 1);
  const expired = await b2TyphoonCycle(boundary.nextState, sink, null, new Date("2026-12-18T04:02:00+09:00"));
  assert.equal(expired.pendingNotifications, 0);
  assert.equal(expired.droppedNotificationsByReason.stale, 1);
  assert.equal(delivered.length, 1);
});

test("B2 typhoon: queued new still retries on a throttled cycle", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TyphoonCycle(null, sink, typhoonsData([]), b2TyphoonAt(0));
  sink.down = true;
  const issued = await b2TyphoonCycle(
    base.nextState, sink, typhoonsData([typhoonBulletin()]), b2TyphoonAt(1),
  );
  sink.down = false;
  // Five minutes later the typhoon fetch is throttled (current
  // state unconfirmed); an issued entry keeps the historical
  // retry instead of waiting for the next fetch.
  const retry = await b2TyphoonCycle(
    issued.nextState, sink, typhoonsData([]),
    new Date(b2TyphoonAt(1).getTime() + 5 * 60 * 1000),
  );
  assert.equal(retry.typhoonCheck, "throttled");
  assert.deepEqual(delivered, [
    "台風情報: 台風第10号（MORAKOT／モラコット）を確認",
  ]);
  assert.equal(retry.pendingNotifications, 0);
  // The generation sequence survives cycles with no typhoon event.
  assert.equal(retry.nextState.typhoonTransitionSeq, 1);
});

// --- Tornado diff layer (pollOnce/CLI integration is a later slice) ---
// diffState/snapshotState tornado options pin the diff, snapshot,
// and state-file contract. Identity is the bulletin source URL: a
// correction arrives under a new URL and notifies once as a
// correction; re-fetching the same URL never re-notifies.

const tornadoFeedSource = {
  name: "気象庁防災情報XML（加工）",
  url: "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml",
  retrievedAt: "2026-12-12T03:05:00.000Z",
};
const tornadoBulletin = (overrides = {}) => {
  const issuedAt = overrides.issuedAt ?? "2026-12-12T12:00:00+09:00";
  const code = overrides.code ?? "VPHW50";
  const variant = overrides.variant ?? "advisory";
  return {
    code,
    title:
      variant === "sighting"
        ? "神奈川県気象防災速報（竜巻目撃）"
        : "神奈川県気象防災速報（竜巻注意）",
    variant,
    kind: "published",
    disposition: "unexpired",
    issuedAt,
    validUntil: "2026-12-12T13:00:00+09:00",
    serial: "1",
    issuanceAreas: [{ name: "神奈川県東部", code: "140010" }],
    source: {
      name: "気象庁防災情報XML（加工）",
      url: `https://www.data.jma.go.jp/developer/xml/data/20261212120000_0_${code}_140000.xml`,
      retrievedAt: "2026-12-12T03:05:00.000Z",
      publishedAt: issuedAt,
    },
    ...overrides,
  };
};
const tornadoData = (bulletins, overrides = {}) => ({
  state: bulletins.length > 0 ? "bulletins-in-feed" : "no-bulletin-in-feed",
  bulletins,
  matchingEntries: bulletins.length,
  fetched: bulletins.length,
  uncheckedEntries: 0,
  skippedNonOperational: 0,
  interpretation:
    "随時長期フィードで確認できた電文です。未掲載・未取得・期限切れは危険がないことを意味しません。",
  ...overrides,
});
const tornadoOpt = (data) => ({ tornado: { data, source: tornadoFeedSource } });
const tornadoNow = new Date("2026-12-12T03:05:00.000Z");
const snapshotTornadoState = (data, prevTornado, now = tornadoNow) =>
  snapshotState([], [], now, {}, undefined, undefined, data, prevTornado);

test("tornado diff: baseline is silent unless notifyInitial; snapshot round-trips", () => {
  const advisory = tornadoBulletin();
  const sighting = tornadoBulletin({
    code: "VPHW51",
    variant: "sighting",
    source: {
      name: "気象庁防災情報XML（加工）",
      url: "https://www.data.jma.go.jp/developer/xml/data/20261212120100_0_VPHW51_140000.xml",
      retrievedAt: "2026-12-12T03:05:00.000Z",
      publishedAt: "2026-12-12T12:00:00+09:00",
    },
  });
  const expired = tornadoBulletin({
    disposition: "expired",
    issuedAt: "2026-12-12T10:00:00+09:00",
    validUntil: "2026-12-12T11:00:00+09:00",
    source: {
      name: "気象庁防災情報XML（加工）",
      url: "https://www.data.jma.go.jp/developer/xml/data/20261212100000_0_VPHW50_140000.xml",
      retrievedAt: "2026-12-12T03:05:00.000Z",
      publishedAt: "2026-12-12T10:00:00+09:00",
    },
  });
  const data = tornadoData([advisory, sighting, expired]);
  assert.deepEqual(diffState(null, [], [], sources, tornadoOpt(data)), []);
  const events = diffState(null, [], [], sources, {
    notifyInitial: true,
    ...tornadoOpt(data),
  });
  // Expired first-seen never notifies, even with notifyInitial.
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.kind), ["tornado", "tornado"]);
  assert.equal(events[0].urgency, "normal");
  assert.equal(events[1].urgency, "critical");
  assert.match(events[0].title, /気象防災速報（竜巻注意）: 神奈川県東部/);
  assert.match(events[1].title, /気象防災速報（竜巻目撃）/);
  assert.match(events[0].body, /発表細分区域: 神奈川県東部（140010）/);
  assert.match(events[0].body, /発生地点そのものではありません/);
  assert.match(events[0].body, /発表時刻: 2026-12-12T12:00:00\+09:00/);
  assert.match(events[0].body, /有効期限: 2026-12-12T13:00:00\+09:00/);
  assert.equal(events[0].source.url, advisory.source.url);
  assert.equal(events[0].occurredAt, advisory.issuedAt);

  const state = snapshotTornadoState(data);
  // Only unexpired bulletins are stored, keyed by source URL.
  assert.deepEqual(
    Object.keys(state.tornado).sort(),
    [advisory.source.url, sighting.source.url].sort(),
  );
  const parsed = parseState(serializeState(state));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.tornado, state.tornado);
  // Same bulletins again: no re-notification.
  assert.deepEqual(diffState(state, [], [], sources, tornadoOpt(data)), []);
});

test("tornado diff: new and correction notify once; absence never does", () => {
  const empty = snapshotTornadoState(tornadoData([]));
  assert.deepEqual(empty.tornado, {});
  const advisory = tornadoBulletin();
  let events = diffState(empty, [], [], sources, tornadoOpt(tornadoData([advisory])));
  assert.equal(events.length, 1);
  assert.match(events[0].title, /竜巻注意/);

  const active = snapshotTornadoState(tornadoData([advisory]), empty.tornado);
  // Disappearance, empty feed, all-non-operational, and unchecked
  // entries never notify and are never an all-clear.
  assert.deepEqual(diffState(active, [], [], sources, tornadoOpt(tornadoData([]))), []);
  const noOperational = tornadoData([], {
    state: "no-operational-bulletin-inspected",
    matchingEntries: 2,
    fetched: 2,
    skippedNonOperational: 2,
  });
  assert.deepEqual(diffState(active, [], [], sources, tornadoOpt(noOperational)), []);
  const uncheckedOnly = tornadoData([], {
    state: "no-operational-bulletin-inspected",
    matchingEntries: 3,
    fetched: 1,
    uncheckedEntries: 2,
    skippedNonOperational: 1,
  });
  assert.deepEqual(diffState(active, [], [], sources, tornadoOpt(uncheckedOnly)), []);

  // A correction is a new bulletin URL: it notifies once, worded
  // as a correction, and re-fetching it does not re-notify.
  const correction = tornadoBulletin({
    kind: "correction",
    issuedAt: "2026-12-12T12:10:00+09:00",
    issuanceAreas: [
      { name: "神奈川県東部", code: "140010" },
      { name: "神奈川県西部", code: "140020" },
    ],
    source: {
      name: "気象庁防災情報XML（加工）",
      url: "https://www.data.jma.go.jp/developer/xml/data/20261212121000_0_VPHW50_140000.xml",
      retrievedAt: "2026-12-12T03:15:00.000Z",
      publishedAt: "2026-12-12T12:10:00+09:00",
    },
  });
  events = diffState(active, [], [], sources, tornadoOpt(tornadoData([correction])));
  assert.equal(events.length, 1);
  assert.match(events[0].title, /^訂正: 気象防災速報（竜巻注意）/);
  assert.match(events[0].body, /訂正電文を確認しました/);
  const corrected = snapshotTornadoState(
    tornadoData([correction]),
    active.tornado,
    new Date("2026-12-12T03:15:00.000Z"),
  );
  assert.deepEqual(
    diffState(corrected, [], [], sources, tornadoOpt(tornadoData([correction]))),
    [],
  );
  // First seen already expired after a baseline: silent.
  const expired = tornadoBulletin({
    disposition: "expired",
    issuedAt: "2026-12-12T10:00:00+09:00",
    validUntil: "2026-12-12T11:00:00+09:00",
    source: {
      name: "気象庁防災情報XML（加工）",
      url: "https://www.data.jma.go.jp/developer/xml/data/20261212100000_0_VPHW50_140000.xml",
      retrievedAt: "2026-12-12T03:05:00.000Z",
      publishedAt: "2026-12-12T10:00:00+09:00",
    },
  });
  assert.deepEqual(
    diffState(empty, [], [], sources, tornadoOpt(tornadoData([expired]))),
    [],
  );
});

test("tornado snapshot: incomplete reads preserve unexpired entries until expiry", () => {
  const advisory = tornadoBulletin();
  const active = snapshotTornadoState(tornadoData([advisory]));
  // Empty / no-operational / unchecked reads keep the entry.
  for (const data of [
    tornadoData([]),
    tornadoData([], {
      state: "no-operational-bulletin-inspected",
      matchingEntries: 1,
      fetched: 1,
      skippedNonOperational: 1,
    }),
    tornadoData([], {
      state: "no-operational-bulletin-inspected",
      matchingEntries: 4,
      fetched: 1,
      uncheckedEntries: 3,
      skippedNonOperational: 1,
    }),
  ]) {
    const next = snapshotTornadoState(data, active.tornado);
    assert.deepEqual(next.tornado, active.tornado);
  }
  // A partial read adds the fresh bulletin and keeps the unseen one,
  // so the unseen bulletin does not re-notify when it reappears.
  const other = tornadoBulletin({
    source: {
      name: "気象庁防災情報XML（加工）",
      url: "https://www.data.jma.go.jp/developer/xml/data/20261212120500_0_VPHW50_130000.xml",
      retrievedAt: "2026-12-12T03:05:00.000Z",
      publishedAt: "2026-12-12T12:00:00+09:00",
    },
  });
  const partial = tornadoData([other], {
    matchingEntries: 5,
    fetched: 1,
    uncheckedEntries: 4,
  });
  const merged = snapshotTornadoState(partial, active.tornado);
  assert.deepEqual(
    Object.keys(merged.tornado).sort(),
    [advisory.source.url, other.source.url].sort(),
  );
  assert.deepEqual(
    diffState(merged, [], [], sources, tornadoOpt(tornadoData([advisory, other]))),
    [],
  );
  // Unchecked coverage is disclosed on the event itself.
  const events = diffState(active, [], [], sources, tornadoOpt(partial));
  assert.equal(events.length, 1);
  assert.match(events[0].body, /4件は未確認です/);
  assert.match(events[0].body, /発表がないとは言えません/);
  // Once validUntil has passed the entry is pruned; a fresh expired
  // confirmation of the same bulletin prunes it immediately.
  const afterExpiry = snapshotTornadoState(
    tornadoData([]),
    active.tornado,
    new Date("2026-12-12T04:00:01.000Z"),
  );
  assert.deepEqual(afterExpiry.tornado, {});
  const expiredSame = tornadoBulletin({
    disposition: "expired",
    source: {
      ...advisory.source,
      retrievedAt: "2026-12-12T04:05:00.000Z",
    },
  });
  const pruned = snapshotTornadoState(
    tornadoData([expiredSame]),
    active.tornado,
    new Date("2026-12-12T03:30:00.000Z"),
  );
  assert.deepEqual(pruned.tornado, {});
});

test("tornado diff: places are tagged, never filtered", () => {
  const empty = snapshotTornadoState(tornadoData([]));
  const places = [{ name: "自宅", lat: 35.44, lon: 139.64, area: "神奈川" }];
  const events = diffState(empty, [], [], sources, {
    places,
    ...tornadoOpt(tornadoData([tornadoBulletin()])),
  });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].places, ["自宅"]);
  assert.match(events[0].body, /登録地点で絞り込まず通知しています/);
  assert.doesNotMatch(events[0].body, /35\.44|139\.64/);
});

test("tornado diff: legacy state baselines; malformed data/state fail closed", () => {
  const advisory = tornadoBulletin();
  const data = tornadoData([advisory]);
  // State written before tornado support: silent baseline.
  const legacy = snapshotState([], [], tornadoNow);
  assert.equal(legacy.tornado, undefined);
  assert.deepEqual(diffState(legacy, [], [], sources, tornadoOpt(data)), []);
  assert.equal(
    diffState(legacy, [], [], sources, { notifyInitial: true, ...tornadoOpt(data) })
      .length,
    1,
  );
  const unbaselined = {
    ...snapshotTornadoState(tornadoData([])),
    baselined: { warnings: true, quakes: true, tornado: false },
  };
  assert.deepEqual(diffState(unbaselined, [], [], sources, tornadoOpt(data)), []);
  assert.equal(parseState(serializeState(unbaselined)).ok, true);

  const malformed = [
    tornadoData([advisory], { matchingEntries: 2 }), // counts disagree
    tornadoData([advisory], { state: "no-bulletin-in-feed" }), // state disagrees
    tornadoData([], { state: "bulletins-in-feed" }),
    tornadoData([{ ...advisory, status: "訓練" }]), // training bulletin
    tornadoData([{ ...advisory, status: "試験" }]),
    // Unexpired claim already past validUntil at retrieval.
    tornadoData([{ ...advisory, validUntil: "2026-12-12T12:04:00+09:00" }]),
    // Expired claim while still valid long after retrieval.
    tornadoData([{ ...advisory, disposition: "expired" }]),
    // Variant relabeled against the title wording.
    tornadoData([{ ...advisory, variant: "sighting" }]),
    // Code disagrees with the bulletin URL.
    tornadoData([{ ...advisory, code: "VPHW51" }]),
    // Duplicate bulletin URL.
    tornadoData([advisory, advisory]),
    // Duplicate issuance area code.
    tornadoData([
      {
        ...advisory,
        issuanceAreas: [
          { name: "神奈川県東部", code: "140010" },
          { name: "神奈川県東部", code: "140010" },
        ],
      },
    ]),
    // Source publishedAt disagrees with issuedAt.
    tornadoData([
      {
        ...advisory,
        source: { ...advisory.source, publishedAt: "2026-12-12T12:01:00+09:00" },
      },
    ]),
  ];
  for (const bad of malformed) {
    assert.throws(() => diffState(null, [], [], sources, tornadoOpt(bad)), TypeError);
    assert.throws(() => snapshotTornadoState(bad), TypeError);
  }
  // Tampered snapshot key / entry fails the state-file check.
  const state = snapshotTornadoState(data);
  const tampered = JSON.parse(serializeState(state));
  tampered.tornado[advisory.source.url].validUntil = "not-a-date";
  assert.equal(parseState(JSON.stringify(tampered)).ok, false);
  const rekeyed = JSON.parse(serializeState(state));
  rekeyed.tornado = { "https://example.invalid/x.xml": state.tornado[advisory.source.url] };
  assert.equal(parseState(JSON.stringify(rekeyed)).ok, false);
  // A pending tornado event survives the state round-trip.
  const withPending = {
    ...state,
    pending: [{
      sink: "stdout",
      attempts: 1,
      firstFailedAt: "2026-12-12T03:10:00.000Z",
      lastError: "boom",
      event: {
        kind: "tornado",
        key: `tornado|${advisory.source.url}`,
        title: "気象防災速報（竜巻注意）",
        body: "本文",
        source: advisory.source,
        urgency: "normal",
      },
    }],
  };
  assert.equal(parseState(serializeState(withPending)).ok, true);
});

// --- Record short-heavy-rain diff layer ---
// diffState/snapshotState shortHeavyRain options pin the diff,
// snapshot, and state-file contract; pollOnce wiring is covered
// by the WX-O integration tests below. Identity is the
// bulletin source URL per generation:
// modern VPBS50 and legacy VPOA50 are never paired or merged, a
// correction/cancellation is a new URL and notifies once as such,
// and re-fetching the same URL never re-notifies.

const rainFeedSource = {
  name: "気象庁防災情報XML（加工）",
  url: "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml",
  retrievedAt: "2026-12-12T03:05:00.000Z",
};
const rainSource = (url, issuedAt, retrievedAt = "2026-12-12T03:05:00.000Z") => ({
  name: "気象庁防災情報XML（加工）",
  url,
  retrievedAt,
  publishedAt: issuedAt,
});
const modernRainBulletin = (overrides = {}) => {
  const issuedAt = overrides.issuedAt ?? "2026-12-12T12:00:00+09:00";
  const base = {
    title: "神奈川県気象防災速報（記録的短時間大雨）",
    eventId: "JPSB202612121200_202612121200",
    serial: "1",
    issuedAt,
    transmittedAt: "2026-12-12T03:01:00Z",
    editorialOffice: "横浜地方気象台",
    kind: "published",
    issuanceAreas: [{ name: "神奈川県東部", code: "140010" }],
    observations: [
      {
        kind: "analyzed",
        endedAt: "2026-12-12T11:50:00+09:00",
        millimeters: 110,
        qualifier: "about",
        description: "約110ミリ",
        location: { name: "横浜市", code: "1410030", vicinity: true },
      },
      {
        kind: "measured",
        endedAt: "2026-12-12T11:50:00+09:00",
        millimeters: 102.5,
        qualifier: "exact",
        description: "102.5ミリ",
        location: { name: "横浜", code: "46106", prefecture: "神奈川県" },
      },
    ],
    source: rainSource(
      "https://www.data.jma.go.jp/developer/xml/data/20261212120100_0_VPBS50_140000.xml",
      issuedAt,
    ),
  };
  const merged = { ...base, ...overrides };
  if (merged.kind === "cancellation" && overrides.issuanceAreas === undefined) {
    delete merged.issuanceAreas;
    delete merged.observations;
  }
  return merged;
};
const legacyRainBulletin = (overrides = {}) => {
  const issuedAt = overrides.issuedAt ?? "2026-12-12T12:00:00+09:00";
  const base = {
    title: "神奈川県記録的短時間大雨情報",
    eventId: "JPOA202612121200_202612121200",
    serial: "1",
    issuedAt,
    transmittedAt: "2026-12-12T03:01:00Z",
    editorialOffice: "横浜地方気象台",
    kind: "published",
    issuanceAreas: [{ name: "神奈川県東部", code: "140010" }],
    officialHeadline: "神奈川県東部では、記録的短時間大雨が観測されました。",
    source: rainSource(
      "https://www.data.jma.go.jp/developer/xml/data/20261212120100_0_VPOA50_140000.xml",
      issuedAt,
    ),
  };
  const merged = { ...base, ...overrides };
  if (merged.kind === "cancellation" && overrides.issuanceAreas === undefined) {
    delete merged.issuanceAreas;
    delete merged.officialHeadline;
  }
  return merged;
};
const rainData = (bulletins = [], legacyBulletins = [], overrides = {}) => ({
  state:
    bulletins.length + legacyBulletins.length > 0
      ? "bulletins-in-feed"
      : "no-supported-bulletin-in-feed",
  bulletins,
  matchingEntries: bulletins.length,
  fetched: bulletins.length,
  uncheckedEntries: 0,
  legacyBulletins,
  legacyMatchingEntries: legacyBulletins.length,
  legacyFetched: legacyBulletins.length,
  uncheckedLegacyEntries: 0,
  unsupportedLegacyEntries: 0,
  crossGenerationIdentity:
    bulletins.length && legacyBulletins.length
      ? { state: "unresolved", sharedMetadata: [] }
      : { state: "one-or-both-formats-unobserved" },
  interpretation:
    "確認できた随時長期フィードの発表・訂正・取消を表示します。未掲載・取消は安全や降雨の終了を意味しません。",
  ...overrides,
});
const rainOpt = (data) => ({ shortHeavyRain: { data, source: rainFeedSource } });
const rainNow = new Date("2026-12-12T03:05:00.000Z");
const snapshotRainState = (data, prevRain, now = rainNow) =>
  snapshotState(
    [], [], now, {}, undefined, undefined, undefined, undefined, data, prevRain,
  );

test("short-heavy-rain diff: baseline silent unless notifyInitial; generations separate", () => {
  const modern = modernRainBulletin();
  const legacy = legacyRainBulletin();
  const data = rainData([modern], [legacy]);
  assert.deepEqual(diffState(null, [], [], sources, rainOpt(data)), []);
  const events = diffState(null, [], [], sources, {
    notifyInitial: true,
    ...rainOpt(data),
  });
  // Parallel generations each notify once, labelled, never merged
  // or suppressed by crossGenerationIdentity clues.
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.kind), [
    "short-heavy-rain",
    "short-heavy-rain",
  ]);
  assert.deepEqual(events.map((e) => e.urgency), ["normal", "normal"]);
  assert.match(events[0].title, /気象防災速報（記録的短時間大雨）: 神奈川県東部/);
  assert.match(events[1].title, /記録的短時間大雨情報（旧形式VPOA50）: 神奈川県東部/);
  assert.match(events[0].body, /発表細分区域: 神奈川県東部（140010）/);
  assert.match(events[0].body, /解析雨量: 横浜市付近で.*約110mm/);
  assert.match(events[0].body, /観測値: 神奈川県 横浜（アメダス46106）で.*102\.5mm/);
  assert.match(events[1].body, /公式発表文: 神奈川県東部では/);
  assert.match(events[0].body, /同一事象かどうかは照合せず別電文として通知/);
  assert.match(events[0].body, /未掲載・取消・未取得は安全や降雨の終了を意味しません/);
  assert.equal(events[0].source.url, modern.source.url);
  assert.equal(events[0].occurredAt, modern.issuedAt);
  assert.notEqual(events[0].key, events[1].key);

  const state = snapshotRainState(data);
  assert.deepEqual(
    Object.keys(state.shortHeavyRain).sort(),
    [modern.source.url, legacy.source.url].sort(),
  );
  assert.equal(state.shortHeavyRain[modern.source.url].generation, "modern");
  assert.equal(state.shortHeavyRain[legacy.source.url].code, "VPOA50");
  const parsed = parseState(serializeState(state));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.shortHeavyRain, state.shortHeavyRain);
  // Same bulletins again: no re-notification.
  assert.deepEqual(diffState(state, [], [], sources, rainOpt(data)), []);
});

test("short-heavy-rain diff: new, correction, cancellation notify once; absence never does", () => {
  const empty = snapshotRainState(rainData());
  assert.deepEqual(empty.shortHeavyRain, {});
  const modern = modernRainBulletin();
  let events = diffState(empty, [], [], sources, rainOpt(rainData([modern])));
  assert.equal(events.length, 1);

  const active = snapshotRainState(rainData([modern]), empty.shortHeavyRain);
  // Disappearance, no-supported, and no-record reads never notify
  // and are never an all-clear.
  assert.deepEqual(diffState(active, [], [], sources, rainOpt(rainData())), []);
  const noRecord = rainData([], [], {
    state: "no-record-rain-in-inspected-documents",
    matchingEntries: 3,
    fetched: 3,
    legacyMatchingEntries: 1,
    legacyFetched: 1,
  });
  assert.deepEqual(diffState(active, [], [], sources, rainOpt(noRecord)), []);

  // A correction is a new bulletin URL: it notifies once, worded
  // as a correction, and re-fetching it does not re-notify.
  const correction = modernRainBulletin({
    kind: "correction",
    serial: "2",
    issuedAt: "2026-12-12T12:20:00+09:00",
    transmittedAt: "2026-12-12T03:21:00Z",
    source: rainSource(
      "https://www.data.jma.go.jp/developer/xml/data/20261212122100_0_VPBS50_140000.xml",
      "2026-12-12T12:20:00+09:00",
      "2026-12-12T03:25:00.000Z",
    ),
  });
  events = diffState(active, [], [], sources, rainOpt(rainData([correction])));
  assert.equal(events.length, 1);
  assert.match(events[0].title, /^【全国取得・地点該当未判定】訂正: 気象防災速報（記録的短時間大雨）/);
  assert.match(events[0].body, /訂正電文を確認しました/);
  const corrected = snapshotRainState(
    rainData([correction]),
    active.shortHeavyRain,
    new Date("2026-12-12T03:25:00.000Z"),
  );
  assert.deepEqual(
    diffState(corrected, [], [], sources, rainOpt(rainData([correction]))),
    [],
  );

  // A cancellation notifies once, quiet, and is never worded as
  // safe / all-clear / rain ended.
  const cancellation = modernRainBulletin({
    kind: "cancellation",
    serial: "3",
    issuedAt: "2026-12-12T12:40:00+09:00",
    transmittedAt: "2026-12-12T03:41:00Z",
    source: rainSource(
      "https://www.data.jma.go.jp/developer/xml/data/20261212124100_0_VPBS50_140000.xml",
      "2026-12-12T12:40:00+09:00",
      "2026-12-12T03:45:00.000Z",
    ),
  });
  events = diffState(
    corrected, [], [], sources, rainOpt(rainData([cancellation])),
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].urgency, "quiet");
  assert.match(events[0].title, /^【全国取得・地点該当未判定】取消: 気象防災速報（記録的短時間大雨）$/);
  assert.match(events[0].body, /取消は安全・降雨の終了・警報の解除を意味しません/);
  assert.doesNotMatch(events[0].body, /安全です|降雨は終了しました|解除されました/);
  const cancelled = snapshotRainState(
    rainData([cancellation]),
    corrected.shortHeavyRain,
    new Date("2026-12-12T03:45:00.000Z"),
  );
  assert.deepEqual(
    diffState(cancelled, [], [], sources, rainOpt(rainData([cancellation]))),
    [],
  );
  // The cancellation entry is stored without issuance areas.
  assert.equal(
    cancelled.shortHeavyRain[cancellation.source.url].issuanceAreas,
    undefined,
  );
  assert.equal(parseState(serializeState(cancelled)).ok, true);
});

test("short-heavy-rain snapshot: incomplete reads retain; bounded pruning cannot re-notify", () => {
  const modern = modernRainBulletin();
  const active = snapshotRainState(rainData([modern]));
  // Empty / no-record / unchecked reads keep the seen entry.
  for (const data of [
    rainData(),
    rainData([], [], {
      state: "no-record-rain-in-inspected-documents",
      matchingEntries: 2,
      fetched: 2,
    }),
    rainData([], [], {
      state: "no-record-rain-in-inspected-documents",
      matchingEntries: 5,
      fetched: 1,
      uncheckedEntries: 4,
      legacyMatchingEntries: 2,
      legacyFetched: 0,
      uncheckedLegacyEntries: 2,
      unsupportedLegacyEntries: 2,
    }),
  ]) {
    const next = snapshotRainState(data, active.shortHeavyRain);
    assert.deepEqual(next.shortHeavyRain, active.shortHeavyRain);
  }
  // Unchecked coverage (both generations) is disclosed on events.
  const legacy = legacyRainBulletin();
  const partial = rainData([], [legacy], {
    matchingEntries: 4,
    fetched: 0,
    uncheckedEntries: 4,
    legacyMatchingEntries: 3,
    legacyFetched: 1,
    uncheckedLegacyEntries: 2,
    unsupportedLegacyEntries: 2,
  });
  const events = diffState(active, [], [], sources, rainOpt(partial));
  assert.equal(events.length, 1);
  assert.match(events[0].body, /6件は未確認です/);
  assert.match(events[0].body, /発表がないとは言えません/);

  // Retention window: an entry issued over 30 days ago and not
  // confirmed by the current read is pruned...
  const later = new Date("2027-01-20T03:05:00.000Z");
  assert.deepEqual(
    snapshotRainState(rainData(), active.shortHeavyRain, later).shortHeavyRain,
    {},
  );
  // ...but a bulletin still confirmed by the current read is kept
  // however old, so it can never re-notify in a loop.
  const staleRead = rainData([
    modernRainBulletin({
      source: rainSource(modern.source.url, modern.issuedAt, later.toISOString()),
    }),
  ]);
  assert.deepEqual(
    Object.keys(
      snapshotRainState(staleRead, active.shortHeavyRain, later).shortHeavyRain,
    ),
    [modern.source.url],
  );
  // First seen long after issuance (feed residue) never notifies,
  // not even with notifyInitial at baseline.
  const empty = snapshotRainState(rainData());
  assert.deepEqual(diffState(empty, [], [], sources, rainOpt(staleRead)), []);
  assert.deepEqual(
    diffState(null, [], [], sources, { notifyInitial: true, ...rainOpt(staleRead) }),
    [],
  );

  // Cap: 501 seen entries prune to the 500 most recent, and a
  // fresh-confirmed entry is kept even when it is the oldest.
  const prev = {};
  for (let i = 0; i < 501; i++) {
    const issuedAt = new Date(Date.parse("2026-12-01T00:00:00Z") + i * 60_000)
      .toISOString()
      .replace("Z", "+00:00");
    const url =
      `https://www.data.jma.go.jp/developer/xml/data/20261201${String(i).padStart(6, "0")}_0_VPBS50_140000.xml`;
    prev[url] = {
      generation: "modern",
      code: "VPBS50",
      title: "神奈川県気象防災速報（記録的短時間大雨）",
      kind: "published",
      eventId: `JPSB-${i}`,
      serial: "1",
      issuedAt,
      transmittedAt: issuedAt.replace("+00:00", "Z"),
      editorialOffice: "横浜地方気象台",
      issuanceAreas: [{ name: "神奈川県東部", code: "140010" }],
      sourceUrl: url,
    };
  }
  const capped = snapshotRainState(rainData(), prev);
  assert.equal(Object.keys(capped.shortHeavyRain).length, 500);
  assert.equal(
    capped.shortHeavyRain[
      "https://www.data.jma.go.jp/developer/xml/data/20261201000000_0_VPBS50_140000.xml"
    ],
    undefined,
  );
  const freshOldest = modernRainBulletin({
    issuedAt: "2026-11-20T12:00:00+09:00",
    transmittedAt: "2026-11-20T03:01:00Z",
    observations: [
      {
        kind: "analyzed",
        endedAt: "2026-11-20T11:50:00+09:00",
        millimeters: 110,
        qualifier: "about",
        description: "約110ミリ",
        location: { name: "横浜市", code: "1410030", vicinity: true },
      },
    ],
    source: rainSource(
      "https://www.data.jma.go.jp/developer/xml/data/20261120120100_0_VPBS50_140000.xml",
      "2026-11-20T12:00:00+09:00",
    ),
  });
  const cappedFresh = snapshotRainState(rainData([freshOldest]), prev);
  assert.equal(Object.keys(cappedFresh.shortHeavyRain).length, 500);
  assert.ok(cappedFresh.shortHeavyRain[freshOldest.source.url]);
});

test("short-heavy-rain diff: nationwide notice does not imply place applicability", () => {
  const empty = snapshotRainState(rainData());
  const places = [{ name: "自宅", lat: 35.44, lon: 139.64, area: "神奈川" }];
  const events = diffState(empty, [], [], sources, {
    places,
    ...rainOpt(rainData([modernRainBulletin()])),
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].places, undefined);
  assert.match(events[0].title, /^【全国取得・地点該当未判定】/);
  assert.doesNotMatch(events[0].title + events[0].body, /自宅/);
  assert.match(events[0].body, /登録地点で絞り込まず通知しています/);
  assert.doesNotMatch(events[0].body, /35\.44|139\.64/);
});

test("short-heavy-rain diff: legacy state baselines; malformed data/state fail closed", () => {
  const modern = modernRainBulletin();
  const legacy = legacyRainBulletin();
  const data = rainData([modern], [legacy]);
  // State written before short-heavy-rain support: silent baseline.
  const legacyState = snapshotState([], [], rainNow);
  assert.equal(legacyState.shortHeavyRain, undefined);
  assert.deepEqual(diffState(legacyState, [], [], sources, rainOpt(data)), []);
  assert.equal(
    diffState(legacyState, [], [], sources, {
      notifyInitial: true,
      ...rainOpt(data),
    }).length,
    2,
  );
  const unbaselined = {
    ...snapshotRainState(rainData()),
    baselined: { warnings: true, quakes: true, shortHeavyRain: false },
  };
  assert.deepEqual(diffState(unbaselined, [], [], sources, rainOpt(data)), []);
  assert.equal(parseState(serializeState(unbaselined)).ok, true);

  const malformed = [
    rainData([modern], [], { matchingEntries: 2 }), // counts disagree
    rainData([modern], [], { state: "no-supported-bulletin-in-feed" }),
    rainData([], [], { state: "bulletins-in-feed" }),
    rainData([], [], {
      state: "no-record-rain-in-inspected-documents",
      matchingEntries: 1,
      fetched: 0,
      uncheckedEntries: 1,
    }), // nothing inspected is not no-record
    rainData([modern], [legacy], { unsupportedLegacyEntries: 1 }), // alias
    rainData([modern], [], { matchingEntries: 9, fetched: 9 }), // budget
    rainData([{ ...modern, status: "訓練" }]), // training bulletin
    rainData([{ ...modern, status: "試験" }]),
    rainData([{ ...modern, dataStatus: "訓練" }]),
    // Other VPBS50 product / other generation relabelled by title.
    rainData([{ ...modern, title: "神奈川県気象防災速報（線状降水帯）" }]),
    rainData([{ ...modern, title: "神奈川県記録的短時間大雨情報" }]),
    // Legacy bulletin presented as modern (URL generation mismatch).
    rainData([legacy]),
    rainData([], [modern]),
    // Duplicate bulletin URL.
    rainData([modern, modern]),
    // Cancellation carrying areas/observations.
    rainData([
      {
        ...modernRainBulletin({ kind: "cancellation" }),
        issuanceAreas: [{ name: "神奈川県東部", code: "140010" }],
      },
    ]),
    // Published modern bulletin without observations.
    rainData([{ ...modern, observations: [] }]),
    // Analyzed rainfall claimed exact; measured claimed approximate.
    rainData([
      {
        ...modern,
        observations: [{ ...modern.observations[0], qualifier: "exact" }],
      },
    ]),
    rainData([
      {
        ...modern,
        observations: [{ ...modern.observations[1], qualifier: "about" }],
      },
    ]),
    // Observation ending after issuance.
    rainData([
      {
        ...modern,
        observations: [
          { ...modern.observations[0], endedAt: "2026-12-12T12:10:00+09:00" },
        ],
      },
    ]),
    // Legacy published bulletin without its official headline.
    rainData([], [{ ...legacy, officialHeadline: "  " }]),
    // Serial / transmission / attribution inconsistencies.
    rainData([{ ...modern, serial: "0" }]),
    rainData([{ ...modern, transmittedAt: "2026-12-12T12:01:00+09:00" }]),
    rainData([
      {
        ...modern,
        source: { ...modern.source, publishedAt: "2026-12-12T12:01:00+09:00" },
      },
    ]),
    // crossGenerationIdentity disagreeing with observed generations.
    rainData([modern], [], {
      crossGenerationIdentity: { state: "unresolved", sharedMetadata: [] },
    }),
    rainData([modern], [legacy], {
      crossGenerationIdentity: {
        state: "unresolved",
        sharedMetadata: [
          { modernUrl: modern.source.url, legacyUrl: modern.source.url },
        ],
      },
    }),
  ];
  for (const bad of malformed) {
    assert.throws(() => diffState(null, [], [], sources, rainOpt(bad)), TypeError);
    assert.throws(() => snapshotRainState(bad), TypeError);
  }
  // Tampered snapshot entry / key fails the state-file check.
  const state = snapshotRainState(data);
  const tampered = JSON.parse(serializeState(state));
  tampered.shortHeavyRain[modern.source.url].kind = "cancellation";
  assert.equal(parseState(JSON.stringify(tampered)).ok, false);
  const rekeyed = JSON.parse(serializeState(state));
  rekeyed.shortHeavyRain = {
    "https://example.invalid/x.xml": state.shortHeavyRain[modern.source.url],
  };
  assert.equal(parseState(JSON.stringify(rekeyed)).ok, false);
  // A pending short-heavy-rain event survives the state round-trip.
  const withPending = {
    ...state,
    pending: [{
      sink: "stdout",
      attempts: 1,
      firstFailedAt: "2026-12-12T03:10:00.000Z",
      lastError: "boom",
      event: {
        kind: "short-heavy-rain",
        key: `short-heavy-rain|${modern.source.url}`,
        title: "気象防災速報（記録的短時間大雨）",
        body: "本文",
        source: modern.source,
        urgency: "normal",
      },
    }],
  };
  assert.equal(parseState(serializeState(withPending)).ok, true);
});

test("normal poll blocks pending rain and tornado but retries other alerts", async () => {
  const tornado = tornadoData([tornadoBulletin()]);
  const rain = rainData([modernRainBulletin()]);
  const [tornadoEvent] = diffState(null, [], [], sources, {
    notifyInitial: true, ...tornadoOpt(tornado),
  });
  const [rainEvent] = diffState(null, [], [], sources, {
    notifyInitial: true, ...rainOpt(rain),
  });
  const [ordinaryEvent] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
  });
  assert.ok(tornadoEvent && rainEvent && ordinaryEvent);
  const prev = {
    ...snapshotTornadoState(tornado),
    shortHeavyRain: snapshotRainState(rain).shortHeavyRain,
    pending: [tornadoEvent, rainEvent, ordinaryEvent].map((event) => ({
      sink: "stdout",
      sinkDestinationId: createStdoutSink(() => {}).destinationId,
      event, attempts: 1, lastError: "not sent",
      firstFailedAt: tornadoNow.toISOString(),
    })),
  };
  for (const dryRun of [true, false]) {
    const sent = [];
    const logs = [];
    const outcome = await pollOnce({
      prev, dryRun, notifyInitial: true, now: () => tornadoNow,
      sinks: [createStdoutSink((line) => sent.push(line))],
      fetchWarnings: okWarnings([]), fetchQuakes: okQuakes([]),
      log: (line) => logs.push(line),
    });
    assert.ok(outcome.events.every((e) => e.kind !== "tornado" && e.kind !== "short-heavy-rain"));
    assert.deepEqual(outcome.nextState.tornado, prev.tornado);
    assert.deepEqual(outcome.nextState.shortHeavyRain, prev.shortHeavyRain);
    assert.equal(logs.filter((line) => line.includes("pending notification for disabled source")).length, 2);
    assert.equal(logs.filter((line) => line.includes("would retry pending notification")).length, dryRun ? 1 : 0);
    if (dryRun) assert.equal(sent.length, 0);
    else {
      assert.ok(sent.some((line) => line.includes(ordinaryEvent.title)));
      assert.ok(sent.every((line) => !line.includes(rainEvent.title)));
      assert.ok(sent.every((line) => !line.includes(tornadoEvent.title)));
      assert.equal(outcome.droppedNotifications, 2);
      assert.equal(outcome.droppedNotificationsByReason["disabled-source"], 2);
      assert.equal(droppedReasonSum(outcome), outcome.droppedNotifications);
    }
    if (dryRun) {
      // Dry-run would-drop is logged only; nothing is counted.
      assert.equal(outcome.droppedNotifications, 0);
      assert.equal(droppedReasonSum(outcome), 0);
    }
  }
});

// --- Volcano diff layer ---
// diffState/snapshotState volcano options pin the diff,
// snapshot, and state-file contract; pollOnce wiring is covered
// by the WX-O integration tests below.
// Identity is the bulletin source URL: a correction/withdrawal
// is a new URL and notifies once as such, and re-fetching the
// same URL never re-notifies. The layer observes issuances
// only; it never asserts the current warning state.

const volcanoFeedSource = {
  name: "気象庁",
  url: "https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml",
  retrievedAt: "2026-12-12T03:05:00.000Z",
};
const volcanoEntry = (overrides = {}) => {
  const status = overrides.status ?? "issued";
  const reportDateTime =
    overrides.reportDateTime ?? "2026-12-12T12:00:00+09:00";
  const issuedAt = overrides.issuedAt ?? "2026-12-12T03:00:25Z";
  const url =
    overrides.url ??
    "https://www.data.jma.go.jp/developer/xml/data/20261212030025_0_VFVO50_010000.xml";
  const bulletin = {
    status,
    eventId: overrides.eventId ?? "306",
    title: overrides.title ?? "火山名  浅間山  噴火警報（火口周辺）",
    issuedAt,
  };
  if (status !== "withdrawn") {
    bulletin.reportDateTime = reportDateTime;
    bulletin.editorialOffice = overrides.editorialOffice ?? "気象庁本庁";
    bulletin.volcano = overrides.volcano ?? {
      area: { name: "浅間山", code: "306" },
      kind: {
        name: overrides.kindName ?? "レベル３（入山規制）",
        code: overrides.kindCode ?? "13",
      },
      ...(overrides.lastKind === null
        ? {}
        : {
            lastKind: overrides.lastKind ?? {
              name: "レベル２（火口周辺規制）",
              code: "12",
            },
          }),
    };
    bulletin.municipalities = overrides.municipalities ?? [
      {
        area: { name: "群馬県嬬恋村", code: "1042500" },
        kind: { name: "火口周辺警報：入山規制等", code: "43" },
      },
      {
        area: { name: "長野県小諸市", code: "2020800" },
        kind: { name: "噴火予報", code: "05" },
      },
    ];
  }
  return {
    bulletin,
    feedUpdatedAt: overrides.feedUpdatedAt ?? issuedAt,
    source: {
      name: "気象庁",
      url,
      retrievedAt: overrides.retrievedAt ?? "2026-12-12T03:05:00.000Z",
      ...(status === "withdrawn" ? {} : { publishedAt: reportDateTime }),
    },
  };
};
const volcanoData = (bulletins = [], overrides = {}) => ({
  state: bulletins.length ? "bulletins-observed" : "no-bulletin-in-feed",
  feedEntriesChecked: 10,
  matchingDocuments: bulletins.length,
  documentsFetched: bulletins.length,
  nonOperationalSkipped: 0,
  truncated: false,
  interpretation:
    "最近の配信履歴の一部です。電文未掲載・未取得は現在の警報の有無や安全を示しません。",
  bulletins,
  ...overrides,
});
const volcanoOpt = (data) => ({ volcano: { data, source: volcanoFeedSource } });
const volcanoNow = new Date("2026-12-12T03:05:00.000Z");
const snapshotVolcanoState = (data, prevVolcano, now = volcanoNow) =>
  snapshotState(
    [], [], now, {},
    undefined, undefined, undefined, undefined, undefined, undefined,
    data, prevVolcano,
  );

test("volcano diff: baseline silent unless notifyInitial; snapshot round-trips", () => {
  const entry = volcanoEntry();
  const data = volcanoData([entry]);
  assert.deepEqual(diffState(null, [], [], sources, volcanoOpt(data)), []);
  const events = diffState(null, [], [], sources, {
    notifyInitial: true,
    ...volcanoOpt(data),
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "volcano");
  assert.equal(events[0].urgency, "normal");
  assert.match(events[0].title, /^【全国取得・地点該当未判定】噴火警報・予報: 浅間山 レベル３（入山規制）$/);
  assert.match(events[0].body, /対象火山: 浅間山（306） \/ 区分: レベル３（入山規制）（コード13）/);
  assert.match(events[0].body, /前回区分: レベル２（火口周辺規制）（コード12）/);
  assert.match(events[0].body, /対象市町村等（2件）: 群馬県嬬恋村（火口周辺警報：入山規制等）、長野県小諸市（噴火予報）/);
  assert.match(events[0].body, /市町村全域が警戒範囲とは限りません/);
  assert.match(events[0].body, /発表時刻: 2026-12-12T12:00:00\+09:00（気象庁本庁） \/ 電文送信時刻: 2026-12-12T03:00:25Z/);
  assert.match(events[0].body, /現在の警戒状態や安全を示すものではありません/);
  assert.match(
    events[0].body,
    /出典: 気象庁 https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/20261212030025_0_VFVO50_010000\.xml/,
  );
  assert.equal(events[0].source.url, entry.source.url);
  assert.equal(events[0].occurredAt, "2026-12-12T12:00:00+09:00");

  const state = snapshotVolcanoState(data);
  assert.deepEqual(Object.keys(state.volcano), [entry.source.url]);
  assert.equal(state.volcano[entry.source.url].status, "issued");
  assert.equal(state.volcano[entry.source.url].municipalityCount, 2);
  const parsed = parseState(serializeState(state));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.volcano, state.volcano);
  // Same bulletin again: no re-notification.
  assert.deepEqual(diffState(state, [], [], sources, volcanoOpt(data)), []);
});

test("volcano diff: new, correction, withdrawal notify once; absence never does", () => {
  const empty = snapshotVolcanoState(volcanoData());
  assert.deepEqual(empty.volcano, {});
  const issued = volcanoEntry();
  let events = diffState(empty, [], [], sources, volcanoOpt(volcanoData([issued])));
  assert.equal(events.length, 1);

  const active = snapshotVolcanoState(volcanoData([issued]), empty.volcano);
  // Disappearance, no-bulletin, all-non-operational, and
  // truncated reads never notify and are never an all-clear.
  assert.deepEqual(diffState(active, [], [], sources, volcanoOpt(volcanoData())), []);
  const noOperational = volcanoData([], {
    state: "no-operational-bulletin-in-sample",
    matchingDocuments: 2,
    documentsFetched: 2,
    nonOperationalSkipped: 2,
  });
  assert.deepEqual(diffState(active, [], [], sources, volcanoOpt(noOperational)), []);
  const truncated = volcanoData([issued], {
    matchingDocuments: 5,
    documentsFetched: 1,
    truncated: true,
  });
  assert.deepEqual(diffState(active, [], [], sources, volcanoOpt(truncated)), []);

  // A correction is a new bulletin URL: it notifies once,
  // marked 訂正, and re-fetching it does not re-notify.
  const correction = volcanoEntry({
    status: "corrected",
    reportDateTime: "2026-12-12T12:20:00+09:00",
    issuedAt: "2026-12-12T03:20:25Z",
    retrievedAt: "2026-12-12T03:25:00.000Z",
    url: "https://www.data.jma.go.jp/developer/xml/data/20261212032025_0_VFVO50_010000.xml",
  });
  events = diffState(active, [], [], sources, volcanoOpt(volcanoData([correction])));
  assert.equal(events.length, 1);
  assert.match(events[0].title, /^【全国取得・地点該当未判定】訂正: 噴火警報・予報: 浅間山/);
  assert.match(events[0].body, /訂正電文を確認しました/);
  const corrected = snapshotVolcanoState(
    volcanoData([correction]),
    active.volcano,
    new Date("2026-12-12T03:25:00.000Z"),
  );
  assert.deepEqual(
    diffState(corrected, [], [], sources, volcanoOpt(volcanoData([correction]))),
    [],
  );

  // A withdrawal notifies once, quiet, and is never worded as
  // a warning lifted / safe / ended.
  const withdrawn = volcanoEntry({
    status: "withdrawn",
    title: "電文取消",
    issuedAt: "2026-12-12T03:40:25Z",
    retrievedAt: "2026-12-12T03:45:00.000Z",
    url: "https://www.data.jma.go.jp/developer/xml/data/20261212034025_0_VFVO50_010000.xml",
  });
  events = diffState(corrected, [], [], sources, volcanoOpt(volcanoData([withdrawn])));
  assert.equal(events.length, 1);
  assert.equal(events[0].urgency, "quiet");
  assert.match(events[0].title, /^【全国取得・地点該当未判定】噴火警報・予報電文の取消確認: イベント306$/);
  assert.match(events[0].body, /取消電文を確認しました/);
  assert.match(events[0].body, /現在の警戒状態を示すものではありません/);
  assert.doesNotMatch(events[0].title + events[0].body, /警報解除|安全|終了/);
  const withdrawnState = snapshotVolcanoState(
    volcanoData([withdrawn]),
    corrected.volcano,
    new Date("2026-12-12T03:45:00.000Z"),
  );
  assert.deepEqual(
    diffState(withdrawnState, [], [], sources, volcanoOpt(volcanoData([withdrawn]))),
    [],
  );
  // The withdrawn entry is stored without full-bulletin fields.
  assert.equal(withdrawnState.volcano[withdrawn.source.url].reportDateTime, undefined);
  assert.equal(withdrawnState.volcano[withdrawn.source.url].volcanoName, undefined);
  assert.equal(parseState(serializeState(withdrawnState)).ok, true);
});

test("volcano snapshot: incomplete reads retain; bounded pruning cannot re-notify", () => {
  const issued = volcanoEntry();
  const active = snapshotVolcanoState(volcanoData([issued]));
  // Empty / no-operational / truncated reads keep the seen entry.
  for (const data of [
    volcanoData(),
    volcanoData([], {
      state: "no-operational-bulletin-in-sample",
      matchingDocuments: 3,
      documentsFetched: 2,
      nonOperationalSkipped: 2,
      truncated: true,
    }),
    volcanoData([], {
      state: "no-operational-bulletin-in-sample",
      matchingDocuments: 1,
      documentsFetched: 1,
      nonOperationalSkipped: 1,
    }),
  ]) {
    const next = snapshotVolcanoState(data, active.volcano);
    assert.deepEqual(next.volcano, active.volcano);
  }
  // Truncation is disclosed on events.
  const other = volcanoEntry({
    eventId: "315",
    volcano: {
      area: { name: "箱根山", code: "315" },
      kind: { name: "レベル１（活火山であることに留意）", code: "11" },
    },
    municipalities: [],
    reportDateTime: "2026-12-12T12:10:00+09:00",
    issuedAt: "2026-12-12T03:10:25Z",
    retrievedAt: "2026-12-12T03:15:00.000Z",
    url: "https://www.data.jma.go.jp/developer/xml/data/20261212031025_0_VFVO50_010000.xml",
  });
  const partial = volcanoData([other], {
    matchingDocuments: 4,
    documentsFetched: 1,
    truncated: true,
  });
  const events = diffState(active, [], [], sources, volcanoOpt(partial));
  assert.equal(events.length, 1);
  assert.match(events[0].body, /対象4件中1件取得/);
  assert.match(events[0].body, /他の火山で発表がないとは言えません/);
  assert.match(events[0].body, /対象市町村等の記載はありません/);

  // Retention window: an entry transmitted over 30 days ago and
  // not confirmed by the current read is pruned...
  const later = new Date("2027-01-20T03:05:00.000Z");
  assert.deepEqual(
    snapshotVolcanoState(volcanoData(), active.volcano, later).volcano,
    {},
  );
  // ...but a bulletin still confirmed by the current read is
  // kept however old, so it can never re-notify in a loop.
  const staleRead = volcanoData([
    volcanoEntry({ retrievedAt: later.toISOString() }),
  ]);
  assert.deepEqual(
    Object.keys(snapshotVolcanoState(staleRead, active.volcano, later).volcano),
    [issued.source.url],
  );
  // First seen long after transmission (feed residue) never
  // notifies, not even with notifyInitial at baseline.
  const empty = snapshotVolcanoState(volcanoData());
  assert.deepEqual(diffState(empty, [], [], sources, volcanoOpt(staleRead)), []);
  assert.deepEqual(
    diffState(null, [], [], sources, { notifyInitial: true, ...volcanoOpt(staleRead) }),
    [],
  );

  // Cap: 501 seen entries prune to the 500 most recent, and a
  // fresh-confirmed entry is kept even when it is the oldest.
  const prev = {};
  for (let i = 0; i < 501; i++) {
    const issuedAt = new Date(Date.parse("2026-12-01T00:00:00Z") + i * 60_000)
      .toISOString()
      .replace(".000Z", "Z");
    const url =
      `https://www.data.jma.go.jp/developer/xml/data/20261201${String(i).padStart(6, "0")}_0_VFVO50_010000.xml`;
    prev[url] = {
      status: "issued",
      eventId: "306",
      title: "火山名  浅間山  噴火警報（火口周辺）",
      issuedAt,
      feedUpdatedAt: issuedAt,
      reportDateTime: issuedAt.replace("Z", "+00:00"),
      editorialOffice: "気象庁本庁",
      volcanoName: "浅間山",
      volcanoCode: "306",
      kindName: "レベル３（入山規制）",
      kindCode: "13",
      municipalityCount: 0,
      sourceUrl: url,
    };
  }
  const capped = snapshotVolcanoState(volcanoData(), prev);
  assert.equal(Object.keys(capped.volcano).length, 500);
  assert.equal(
    capped.volcano[
      "https://www.data.jma.go.jp/developer/xml/data/20261201000000_0_VFVO50_010000.xml"
    ],
    undefined,
  );
  const freshOldest = volcanoEntry({
    reportDateTime: "2026-11-20T12:00:00+09:00",
    issuedAt: "2026-11-20T03:00:25Z",
    url: "https://www.data.jma.go.jp/developer/xml/data/20261120030025_0_VFVO50_010000.xml",
  });
  const cappedFresh = snapshotVolcanoState(volcanoData([freshOldest]), prev);
  assert.equal(Object.keys(cappedFresh.volcano).length, 500);
  assert.ok(cappedFresh.volcano[freshOldest.source.url]);
});

test("volcano diff: urgency from kind name only; no implied place applicability", () => {
  const empty = snapshotVolcanoState(volcanoData());
  const cases = [
    ["レベル５（避難）", "15", "critical"],
    ["レベル5（避難）", "15", "critical"],
    ["噴火警報（避難）", "14", "critical"],
    ["レベル４（高齢者等避難）", "14", "normal"],
    ["レベル１（活火山であることに留意）", "11", "normal"],
    ["未知の区分", "99", "normal"],
  ];
  cases.forEach(([kindName, kindCode, urgency], i) => {
    const entry = volcanoEntry({
      kindName,
      kindCode,
      reportDateTime: `2026-12-12T12:0${i}:00+09:00`,
      issuedAt: `2026-12-12T03:0${i}:25Z`,
      url: `https://www.data.jma.go.jp/developer/xml/data/20261212030${i}25_0_VFVO50_010000.xml`,
    });
    const events = diffState(empty, [], [], sources, volcanoOpt(volcanoData([entry])));
    assert.equal(events.length, 1, kindName);
    assert.equal(events[0].urgency, urgency, kindName);
  });

  const places = [
    { name: "自宅", lat: 35.44, lon: 139.64, area: "神奈川" },
    { name: "実家", lat: 36.4, lon: 138.5, area: "長野" },
  ];
  const events = diffState(empty, [], [], sources, {
    places,
    ...volcanoOpt(volcanoData([volcanoEntry()])),
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].places, undefined);
  assert.match(events[0].title, /^【全国取得・地点該当未判定】/);
  assert.doesNotMatch(events[0].title + events[0].body, /自宅|実家/);
  assert.match(events[0].body, /登録地点で絞り込まず通知しています/);
  assert.doesNotMatch(events[0].body, /35\.44|139\.64|36\.4|138\.5/);
});

test("volcano diff: legacy state baselines; malformed data/state fail closed", () => {
  const issued = volcanoEntry();
  const data = volcanoData([issued]);
  // State written before volcano support: silent baseline.
  const legacyState = snapshotState([], [], volcanoNow);
  assert.equal(legacyState.volcano, undefined);
  assert.deepEqual(diffState(legacyState, [], [], sources, volcanoOpt(data)), []);
  assert.equal(
    diffState(legacyState, [], [], sources, {
      notifyInitial: true,
      ...volcanoOpt(data),
    }).length,
    1,
  );
  const unbaselined = {
    ...snapshotVolcanoState(volcanoData()),
    baselined: { warnings: true, quakes: true, volcano: false },
  };
  assert.deepEqual(diffState(unbaselined, [], [], sources, volcanoOpt(data)), []);
  assert.equal(parseState(serializeState(unbaselined)).ok, true);

  const withdrawn = volcanoEntry({
    status: "withdrawn",
    title: "電文取消",
    issuedAt: "2026-12-12T03:40:25Z",
    retrievedAt: "2026-12-12T03:45:00.000Z",
    url: "https://www.data.jma.go.jp/developer/xml/data/20261212034025_0_VFVO50_010000.xml",
  });
  const malformed = [
    volcanoData([issued], { matchingDocuments: 2 }), // counts/truncated disagree
    volcanoData([issued], { truncated: true }), // truncated but complete
    volcanoData([issued], { state: "no-bulletin-in-feed" }), // state disagrees
    volcanoData([], { state: "bulletins-observed" }),
    volcanoData([], {
      state: "no-operational-bulletin-in-sample",
      matchingDocuments: 1,
      documentsFetched: 0,
      truncated: true,
    }), // matching but nothing fetched
    volcanoData([issued], {
      matchingDocuments: 9,
      documentsFetched: 9,
      nonOperationalSkipped: 8,
    }), // over core's 8-document budget
    volcanoData([issued], { feedEntriesChecked: 0 }), // fewer checked than matching
    volcanoData([{ ...issued, bulletin: { ...issued.bulletin, status: "exercise" } }]),
    volcanoData([{ ...issued, bulletin: { ...issued.bulletin, status: "訓練" } }]),
    volcanoData([issued, issued]), // duplicate bulletin URL
    volcanoData([
      volcanoEntry({
        url: "https://www.data.jma.go.jp/developer/xml/data/20261212030025_0_VFVO53_010000.xml",
      }),
    ]), // wrong bulletin code in URL
    volcanoData([volcanoEntry({ eventId: "315" })]), // event ID != volcano code
    volcanoData([
      volcanoEntry({
        municipalities: [
          { area: { name: "群馬県嬬恋村", code: "1042500" }, kind: { name: "噴火予報", code: "05" } },
          { area: { name: "群馬県嬬恋村", code: "1042500" }, kind: { name: "噴火予報", code: "05" } },
        ],
      }),
    ]), // duplicate municipality code
    volcanoData([
      volcanoEntry({
        municipalities: [
          { area: { name: "群馬県嬬恋村", code: "104250" }, kind: { name: "噴火予報", code: "05" } },
        ],
      }),
    ]), // municipality code shape
    volcanoData([volcanoEntry({ kindCode: "1" })]), // kind code shape
    volcanoData([volcanoEntry({ reportDateTime: "2026-12-12T13:00:00+09:00" })]), // report beyond retrieval slack
    volcanoData([
      volcanoEntry({
        reportDateTime: "2026-12-12T12:10:00+09:00",
        issuedAt: "2026-12-12T03:10:25Z",
        retrievedAt: "2026-12-12T03:05:00.000Z",
      }),
    ]), // transmitted after retrieval
    volcanoData([
      volcanoEntry({ feedUpdatedAt: "2026-12-12T02:00:00Z" }),
    ]), // feed entry predates the bulletin
    volcanoData([
      volcanoEntry({ reportDateTime: "2026-02-31T12:00:00+09:00" }),
    ]), // nonexistent calendar date
    volcanoData([
      {
        ...issued,
        source: { ...issued.source, name: "どこか" },
      },
    ]), // attribution is not 気象庁
    volcanoData([
      {
        ...issued,
        source: { ...issued.source, publishedAt: "2026-12-12T12:01:00+09:00" },
      },
    ]), // publishedAt != ReportDateTime
    volcanoData([
      {
        ...withdrawn,
        bulletin: { ...withdrawn.bulletin, volcano: issued.bulletin.volcano },
      },
    ]), // withdrawn carrying full-bulletin fields
    volcanoData([
      {
        ...withdrawn,
        source: { ...withdrawn.source, publishedAt: "2026-12-12T12:40:00+09:00" },
      },
    ]), // withdrawn source with publishedAt
    volcanoData([
      (() => {
        const e = volcanoEntry();
        delete e.bulletin.municipalities;
        return e;
      })(),
    ]), // issued without municipalities
    // Bulletins out of core's feed-update order.
    volcanoData([
      volcanoEntry({
        reportDateTime: "2026-12-12T11:00:00+09:00",
        issuedAt: "2026-12-12T02:00:25Z",
        url: "https://www.data.jma.go.jp/developer/xml/data/20261212020025_0_VFVO50_010000.xml",
      }),
      issued,
    ]),
  ];
  for (const bad of malformed) {
    assert.throws(() => diffState(null, [], [], sources, volcanoOpt(bad)), TypeError);
    assert.throws(() => snapshotVolcanoState(bad), TypeError);
  }
  // Core accepts a report time after the transmission system
  // clock; direct-input validation must accept it too, and the
  // snapshot state must round-trip.
  const reportAfterSend = volcanoData([
    volcanoEntry({ reportDateTime: "2026-12-12T12:01:00+09:00" }),
  ]);
  assert.equal(
    diffState(null, [], [], sources, { notifyInitial: true, ...volcanoOpt(reportAfterSend) }).length,
    1,
  );
  const restored = parseState(serializeState(snapshotVolcanoState(reportAfterSend)));
  assert.equal(restored.ok, true);
  assert.deepEqual(
    diffState(restored.data, [], [], sources, { notifyInitial: true, ...volcanoOpt(reportAfterSend) }),
    [],
  );
  // Tampered snapshot entry / key fails the state-file check.
  const state = snapshotVolcanoState(data);
  const tampered = JSON.parse(serializeState(state));
  tampered.volcano[issued.source.url].status = "withdrawn";
  assert.equal(parseState(JSON.stringify(tampered)).ok, false);
  const rekeyed = JSON.parse(serializeState(state));
  rekeyed.volcano = {
    "https://example.invalid/x.xml": state.volcano[issued.source.url],
  };
  assert.equal(parseState(JSON.stringify(rekeyed)).ok, false);
  // A pending volcano event survives the state round-trip.
  const withPending = {
    ...state,
    pending: [{
      sink: "stdout",
      attempts: 1,
      firstFailedAt: "2026-12-12T03:10:00.000Z",
      lastError: "boom",
      event: {
        kind: "volcano",
        key: `volcano|${issued.source.url}`,
        title: "噴火警報・予報: 浅間山",
        body: "本文",
        source: issued.source,
        urgency: "normal",
      },
    }],
  };
  assert.equal(parseState(serializeState(withPending)).ok, true);
});

test("normal poll blocks pending volcano but retries other alerts", async () => {
  const data = volcanoData([volcanoEntry()]);
  const [volcanoEvent] = diffState(null, [], [], sources, {
    notifyInitial: true, ...volcanoOpt(data),
  });
  const [ordinaryEvent] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
  });
  assert.ok(volcanoEvent && ordinaryEvent);
  const prev = {
    ...snapshotVolcanoState(data),
    pending: [volcanoEvent, ordinaryEvent].map((event) => ({
      sink: "stdout",
      sinkDestinationId: createStdoutSink(() => {}).destinationId,
      event, attempts: 1, lastError: "not sent",
      firstFailedAt: volcanoNow.toISOString(),
    })),
  };
  for (const dryRun of [true, false]) {
    const sent = [];
    const logs = [];
    const outcome = await pollOnce({
      prev, dryRun, notifyInitial: true, now: () => volcanoNow,
      sinks: [createStdoutSink((line) => sent.push(line))],
      fetchWarnings: okWarnings([]), fetchQuakes: okQuakes([]),
      log: (line) => logs.push(line),
    });
    assert.ok(outcome.events.every((e) => e.kind !== "volcano"));
    assert.deepEqual(outcome.nextState.volcano, prev.volcano);
    assert.equal(
      logs.filter((line) => line.includes("pending notification for disabled source")).length,
      1,
    );
    if (dryRun) assert.equal(sent.length, 0);
    else {
      assert.ok(sent.some((line) => line.includes(ordinaryEvent.title)));
      assert.ok(sent.every((line) => !line.includes(volcanoEvent.title)));
      assert.equal(outcome.droppedNotificationsByReason["disabled-source"], 1);
    }
  }
});


// --- WX-O: pollOnce wiring for short-heavy-rain / volcano ---
// With explicit readers, failed observations keep the previous
// snapshot (partial), never "no rain / no volcano warning / safe".
// Default operational watches never invoke either reader.

const wxoBase = {
  fetchWarnings: okWarnings([]),
  fetchQuakes: okQuakes([]),
  now: () => volcanoNow,
  log: () => {},
};
const rainFetch = (data) => async () => ({
  ok: true, data, source: rainFeedSource,
});
const volcanoFetch = (data) => async () => ({
  ok: true, data, source: volcanoFeedSource,
});

test("default pollOnce makes no WX-O requests and still delivers notifications", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("unexpected real source default");
  });
  const sent = [];
  const outcome = await pollOnceRaw({
    ...wxoBase,
    fetchWarnings: okWarnings([heavyRain]),
    fetchTsunami: okTsunami(),
    fetchTyphoons: okTyphoons(),
    prev: null,
    now: () => new Date(warnSource.publishedAt),
    notifyInitial: true,
    sinks: [createStdoutSink((line) => sent.push(line))],
  });
  assert.equal(network.mock.callCount(), 0);
  assert.equal(outcome.status, "ok");
  assert.deepEqual(outcome.failedSources, []);
  assert.equal(outcome.shortHeavyRainCheck, "not-attempted");
  assert.equal(outcome.volcanoCheck, "not-attempted");
  assert.equal(outcome.nextState.shortHeavyRain, undefined);
  assert.equal(outcome.nextState.volcano, undefined);
  assert.ok(sent.some((line) => line.includes("大雨警報")));
});

test("default pollOnce rejects a cycle if every operational source fails", async () => {
  const fail = async () => ({
    ok: false, error: { kind: "network", message: "offline fixture" },
  });
  const outcome = await pollOnceRaw({
    ...wxoBase,
    fetchWarnings: fail,
    fetchQuakes: fail,
    fetchTsunami: fail,
    fetchTyphoons: fail,
    prev: null,
    sinks: [],
  });
  assert.equal(outcome.status, "fetch-failed");
  assert.deepEqual(outcome.failedSources, ["warnings", "quakes", "tsunami", "typhoons"]);
  assert.equal(outcome.shortHeavyRainCheck, "not-attempted");
  assert.equal(outcome.volcanoCheck, "not-attempted");
  assert.equal(outcome.nextState, null);
});

test("WX-O pollOnce: new rain/volcano bulletins advance observations only", async () => {
  const sent = [];
  const sinks = [createStdoutSink((line) => sent.push(line))];
  const rain1 = rainData([modernRainBulletin()]);
  const volc1 = volcanoData([volcanoEntry()]);
  const first = await pollOnce({
    ...wxoBase, prev: null, sinks,
    fetchShortHeavyRain: rainFetch(rain1),
    fetchVolcano: volcanoFetch(volc1),
  });
  assert.equal(first.status, "ok");
  assert.deepEqual(first.events, []);
  assert.equal(sent.length, 0);
  assert.equal(first.shortHeavyRainCheck, "fetched");
  assert.equal(first.shortHeavyRainState, "bulletins-in-feed");
  assert.equal(first.shortHeavyRainCount, 1);
  assert.equal(first.volcanoCheck, "fetched");
  assert.equal(first.volcanoState, "bulletins-observed");
  assert.equal(first.volcanoCount, 1);
  assert.ok(first.sources.shortHeavyRain);
  assert.ok(first.sources.volcano);
  assert.equal(Object.keys(first.nextState.shortHeavyRain).length, 1);
  assert.equal(Object.keys(first.nextState.volcano).length, 1);

  // Same bulletins again: no re-notification.
  const second = await pollOnce({
    ...wxoBase, prev: first.nextState, sinks,
    fetchShortHeavyRain: rainFetch(rain1),
    fetchVolcano: volcanoFetch(volc1),
  });
  assert.deepEqual(second.events, []);
  assert.equal(sent.length, 0);

  // New URLs are observed but are not suitable for live delivery.
  const rain2 = rainData([modernRainBulletin({
    issuedAt: "2026-12-12T12:30:00+09:00",
    transmittedAt: "2026-12-12T03:31:00Z",
    source: rainSource(
      "https://www.data.jma.go.jp/developer/xml/data/20261212123100_0_VPBS50_140000.xml",
      "2026-12-12T12:30:00+09:00",
      "2026-12-12T03:35:00.000Z",
    ),
  })]);
  const volc2 = volcanoData([volcanoEntry({
    url: "https://www.data.jma.go.jp/developer/xml/data/20261212033025_0_VFVO50_010000.xml",
    issuedAt: "2026-12-12T03:30:25Z",
    reportDateTime: "2026-12-12T12:30:00+09:00",
    feedUpdatedAt: "2026-12-12T03:30:25Z",
    retrievedAt: "2026-12-12T03:35:00.000Z",
  })]);
  const third = await pollOnce({
    ...wxoBase, prev: second.nextState, sinks,
    places: [{ name: "自宅", lat: 35.44, lon: 139.64, area: "神奈川" }],
    now: () => new Date("2026-12-12T03:35:00.000Z"),
    fetchShortHeavyRain: rainFetch(rain2),
    fetchVolcano: volcanoFetch(volc2),
  });
  assert.deepEqual(third.events, []);
  assert.equal(sent.length, 0);
  assert.equal(third.shortHeavyRainCount, 1);
  assert.equal(third.volcanoCount, 1);
  assert.equal(third.pendingNotifications, 0);
});

test("WX-O pollOnce: notifyInitial and legacy state baseline", async () => {
  const rain = rainData([modernRainBulletin()]);
  const volc = volcanoData([volcanoEntry()]);
  const initial = await pollOnce({
    ...wxoBase, prev: null, sinks: [], notifyInitial: true,
    fetchShortHeavyRain: rainFetch(rain),
    fetchVolcano: volcanoFetch(volc),
  });
  assert.deepEqual(initial.events, []);
  assert.equal(initial.pendingNotifications, 0);

  // State written before polling (no rain/volcano snapshots):
  // first fetch baselines silently and logs it, no flood.
  const legacy = snapshotState([], []);
  const logs = [];
  const upgraded = await pollOnce({
    ...wxoBase, prev: legacy, sinks: [],
    log: (line) => logs.push(line),
    fetchShortHeavyRain: rainFetch(rain),
    fetchVolcano: volcanoFetch(volc),
  });
  assert.deepEqual(upgraded.events, []);
  assert.ok(logs.some((l) => l.includes("short-heavy-rain has no baseline yet")));
  assert.ok(logs.some((l) => l.includes("volcano has no baseline yet")));
  assert.equal(Object.keys(upgraded.nextState.shortHeavyRain).length, 1);
  assert.equal(Object.keys(upgraded.nextState.volcano).length, 1);
});

test("WX-O pollOnce: one source failing is partial, the other still advances its snapshot", async () => {
  const base = await pollOnce({
    ...wxoBase, prev: null, sinks: [],
    fetchShortHeavyRain: rainFetch(rainData()),
    fetchVolcano: volcanoFetch(volcanoData()),
  });
  const volc = volcanoData([volcanoEntry()]);
  const rainDown = await pollOnce({
    ...wxoBase, prev: base.nextState, sinks: [],
    fetchShortHeavyRain: failFetch("extra_l down"),
    fetchVolcano: volcanoFetch(volc),
  });
  assert.equal(rainDown.status, "partial");
  assert.deepEqual(rainDown.failedSources, ["short-heavy-rain"]);
  assert.equal(rainDown.shortHeavyRainCheck, "failed");
  assert.equal(rainDown.shortHeavyRainState, undefined);
  assert.deepEqual(rainDown.events, []);
  assert.match(rainDown.errors[0], /short-heavy-rain fetch failed/);
  assert.match(rainDown.errors[0], /大雨なし／安全ではありません/);
  // Failed source snapshot kept; healthy source advanced.
  assert.deepEqual(rainDown.nextState.shortHeavyRain, base.nextState.shortHeavyRain);
  assert.equal(Object.keys(rainDown.nextState.volcano).length, 1);

  const rain = rainData([modernRainBulletin()]);
  const volcDown = await pollOnce({
    ...wxoBase, prev: rainDown.nextState, sinks: [],
    fetchShortHeavyRain: rainFetch(rain),
    fetchVolcano: failFetch("eqvol_l down"),
  });
  assert.equal(volcDown.status, "partial");
  assert.deepEqual(volcDown.failedSources, ["volcano"]);
  assert.equal(volcDown.volcanoCheck, "failed");
  assert.deepEqual(volcDown.events, []);
  assert.match(volcDown.errors[0], /volcano fetch failed/);
  assert.match(volcDown.errors[0], /警報なし／安全ではありません/);
  assert.deepEqual(volcDown.nextState.volcano, rainDown.nextState.volcano);
  assert.equal(Object.keys(volcDown.nextState.shortHeavyRain).length, 1);
});

test("WX-O pollOnce: malformed injected Result is that source's failure", async () => {
  const outcome = await pollOnce({
    ...wxoBase, prev: null, sinks: [],
    fetchShortHeavyRain: async () => ({ ok: true, data: {}, source: rainFeedSource }),
    fetchVolcano: async () => null,
  });
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.failedSources, ["short-heavy-rain", "volcano"]);
  assert.equal(outcome.shortHeavyRainCheck, "failed");
  assert.equal(outcome.volcanoCheck, "failed");
  // No baseline was established for either source.
  assert.equal(outcome.nextState.baselined.shortHeavyRain, false);
  assert.equal(outcome.nextState.baselined.volcano, false);
});

test("WX-O pollOnce: first-run failure baselines silently on recovery", async () => {
  const failed = await pollOnce({
    ...wxoBase, prev: null, sinks: [],
    fetchShortHeavyRain: failFetch(),
    fetchVolcano: failFetch(),
  });
  assert.equal(failed.status, "partial");
  assert.equal(failed.nextState.baselined.shortHeavyRain, false);
  assert.equal(failed.nextState.baselined.volcano, false);

  // Recovery fetch carries bulletins: silent baseline, not a
  // flood of "new" events for bulletins never baselined.
  const recovered = await pollOnce({
    ...wxoBase, prev: failed.nextState, sinks: [],
    fetchShortHeavyRain: rainFetch(rainData([modernRainBulletin()])),
    fetchVolcano: volcanoFetch(volcanoData([volcanoEntry()])),
  });
  assert.equal(recovered.status, "ok");
  assert.deepEqual(recovered.events, []);
  assert.equal(Object.keys(recovered.nextState.shortHeavyRain).length, 1);
  assert.equal(Object.keys(recovered.nextState.volcano).length, 1);
});

test("WX-O pollOnce: incomplete history never reaches the outbox, even on initial or repeated reads", async () => {
  const rain = rainData([modernRainBulletin()], [legacyRainBulletin()], {
    matchingEntries: 3, fetched: 1, uncheckedEntries: 2,
    legacyMatchingEntries: 2, legacyFetched: 1, uncheckedLegacyEntries: 1,
    unsupportedLegacyEntries: 1,
  });
  const volc = volcanoData([volcanoEntry()], {
    matchingDocuments: 5, documentsFetched: 1, truncated: true,
  });
  const attempts = [];
  const sink = { name: "flaky", send: async (event) => {
    attempts.push(event.kind);
    return { ok: false, error: "down" };
  } };
  let prev = null;
  for (const dryRun of [true, false, false]) {
    const outcome = await pollOnce({
      ...wxoBase, prev, sinks: [sink], dryRun, notifyInitial: true,
      fetchShortHeavyRain: rainFetch(rain), fetchVolcano: volcanoFetch(volc),
    });
    assert.equal(outcome.status, "ok");
    assert.equal(outcome.shortHeavyRainUnchecked, 3);
    assert.equal(outcome.volcanoUnchecked, 4);
    assert.deepEqual(outcome.events, []);
    assert.deepEqual(attempts, []);
    assert.equal(outcome.pendingNotifications, 0);
    if (!dryRun) prev = parseState(serializeState(outcome.nextState)).data;
  }
});

// B1: a cleared warning needs a comparable newer bulletin proving
// coverage of that area at that granularity.
const bulletinWarnings = (warnings, reportDateTime, areas) => async () => ({
  ok: true,
  data: {
    title: "気象警報・注意報（集約通報）",
    reportDateTime,
    warnings,
    areas,
  },
  source: { ...warnSource, publishedAt: reportDateTime },
});
const kanagawaArea = { name: "神奈川県", code: "140000" };
const b1TokyoWarning = {
  kindName: "大雨警報", kindCode: "03", status: "発表",
  areaName: "東京都", areaCode: "130000",
};
const tokyoArea = { name: "東京都", code: "130000" };

test("B1: legacy snapshot re-baselines cleared side, then clears once", async () => {
  const prev = snapshotState([heavyRain], [quake1]);
  const logs = [];
  const first = await pollOnce({
    prev, sinks: [], log: (l) => logs.push(l),
    fetchWarnings: bulletinWarnings(
      [strongWind], "2026-12-14T10:00:00+09:00", [kanagawaArea],
    ),
    fetchQuakes: okQuakes([quake1]),
  });
  // Heavy rain vanished against an uncomparable legacy snapshot:
  // no first 解除; the new strong-wind advisory still notifies.
  assert.deepEqual(first.events.map((e) => e.kind), ["warning-new"]);
  assert.equal(
    first.nextState.warningsBulletin.reportDateTime,
    "2026-12-14T10:00:00+09:00",
  );
  assert.ok(logs.some((l) => l.includes("no bulletin identity")));

  const second = await pollOnce({
    prev: first.nextState, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(
      [], "2026-12-14T11:00:00+09:00", [kanagawaArea],
    ),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.deepEqual(second.events.map((e) => e.kind), ["warning-cleared"]);

  // Same bulletin again: no repeated cleared event.
  const third = await pollOnce({
    prev: second.nextState, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(
      [], "2026-12-14T11:00:00+09:00", [kanagawaArea],
    ),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.deepEqual(third.events, []);
  assert.equal(third.status, "ok");
});

test("B1: older or same-time contradictory bulletin is held unknown", async () => {
  const base = await pollOnce({
    prev: null, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(
      [heavyRain], "2026-12-14T11:00:00+09:00", [kanagawaArea],
    ),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.equal(base.nextState.warningsBulletin.reportDateTime,
    "2026-12-14T11:00:00+09:00");

  // A 2020 all-clear must not clear a 2026 warning.
  const stale = await pollOnce({
    prev: base.nextState, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(
      [], "2020-01-01T00:00:00+09:00", [kanagawaArea],
    ),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.equal(stale.status, "partial");
  assert.deepEqual(stale.failedSources, ["warnings"]);
  assert.deepEqual(stale.events, []);
  assert.deepEqual(stale.nextState.warnings, base.nextState.warnings);
  assert.deepEqual(
    stale.nextState.warningsBulletin, base.nextState.warningsBulletin,
  );
  assert.match(stale.errors.join("\n"), /older than the snapshot bulletin/);

  // Same report time, different set: contradiction, held.
  const conflict = await pollOnce({
    prev: base.nextState, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(
      [strongWind], "2026-12-14T11:00:00+09:00", [kanagawaArea],
    ),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.equal(conflict.status, "partial");
  assert.deepEqual(conflict.events, []);
  assert.deepEqual(conflict.nextState.warnings, base.nextState.warnings);

  // Missing report time after bulletin tracking: held, not cleared.
  const untimed = await pollOnce({
    prev: base.nextState, sinks: [], log: () => {},
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.equal(untimed.status, "partial");
  assert.deepEqual(untimed.events, []);
  assert.deepEqual(untimed.nextState.warnings, base.nextState.warnings);
});

test("B1: newer bulletin clears only areas it proves it covers", async () => {
  const base = await pollOnce({
    prev: null, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(
      [heavyRain, b1TokyoWarning], "2026-12-14T10:00:00+09:00",
      [kanagawaArea, tokyoArea],
    ),
    fetchQuakes: okQuakes([quake1]),
  });
  // Newer bulletin names only Tokyo (partial coverage): Tokyo
  // clears, Kanagawa is retained as unknown, never cleared.
  const partial = await pollOnce({
    prev: base.nextState, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(
      [], "2026-12-14T11:00:00+09:00", [tokyoArea],
    ),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.deepEqual(
    partial.events.map((e) => `${e.kind}:${e.title}`),
    ["warning-cleared:解除: 東京都: 大雨警報"],
  );
  assert.deepEqual(Object.keys(partial.nextState.warnings), ["140000|03"]);

  // A later bulletin covering Kanagawa with no warning clears it.
  const recovered = await pollOnce({
    prev: partial.nextState, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(
      [], "2026-12-14T12:00:00+09:00", [kanagawaArea, tokyoArea],
    ),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.deepEqual(recovered.events.map((e) => e.kind), ["warning-cleared"]);
  assert.deepEqual(recovered.nextState.warnings, {});
});

// B1 slice 3: municipality granularity. The real 2026-12-16 21:00 JST
// VPWS50 bulletin named 1,805 municipalities, every one with a unique
// 7-digit code, all 433 municipality warnings inside that master, and
// 23 same-name groups (池田町 alone has four codes). Coverage proof and
// attribution must therefore key on the code, never the name alone.
const ikedaMaster = [
  { name: "池田町", code: "0164400" },
  { name: "池田町", code: "1838200" },
  { name: "池田町", code: "2048100" },
  { name: "池田町", code: "2140400" },
  { name: "横浜市", code: "1410030" },
];
const ikedaHokkaidoRain = {
  kindName: "大雨警報", kindCode: "03", status: "発表",
  areaName: "池田町", areaCode: "0164400", granularity: "municipality",
};
const ikedaNaganoRain = { ...ikedaHokkaidoRain, areaCode: "2048100" };
const municipalityBulletin = (municipalityWarnings, reportDateTime, municipalities = ikedaMaster) =>
  async () => ({
    ok: true,
    data: {
      title: "気象警報・注意報（集約通報）",
      reportDateTime,
      warnings: [],
      areas: [{ name: "北海道", code: "010000" }],
      municipalityWarnings,
      municipalities,
    },
    source: { ...warnSource, publishedAt: reportDateTime },
  });

test("B1: municipality-mode clear is proven by the coded master, once", async () => {
  const base = await pollOnce({
    prev: null, sinks: [], municipality: "01644", log: () => {},
    fetchWarnings: municipalityBulletin(
      [ikedaHokkaidoRain, ikedaNaganoRain], "2026-12-16T21:00:00+09:00",
    ),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(base.status, "ok");
  assert.deepEqual(Object.keys(base.nextState.warnings), [
    "municipality|0164400|03",
  ]);

  // Newer bulletin: the master still names 北海道・池田町 (explicit
  // no-warning entry) while 長野・池田町 keeps its warning. Only the
  // watched municipality clears, exactly once.
  const cleared = await pollOnce({
    prev: base.nextState, sinks: [], municipality: "01644", log: () => {},
    fetchWarnings: municipalityBulletin(
      [ikedaNaganoRain], "2026-12-16T22:00:00+09:00",
    ),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(cleared.status, "ok");
  assert.deepEqual(cleared.events.map((e) => e.kind), ["warning-cleared"]);
  assert.deepEqual(cleared.nextState.warnings, {});

  const repeat = await pollOnce({
    prev: cleared.nextState, sinks: [], municipality: "01644", log: () => {},
    fetchWarnings: municipalityBulletin(
      [ikedaNaganoRain], "2026-12-16T22:00:00+09:00",
    ),
    fetchQuakes: okQuakes([]),
  });
  assert.deepEqual(repeat.events, []);
  assert.equal(repeat.status, "ok");
});

test("B1: codeless same-name municipality warning is unknown, not attributed by name", async () => {
  const base = await pollOnce({
    prev: null, sinks: [], municipality: "01644", log: () => {},
    fetchWarnings: municipalityBulletin(
      [ikedaHokkaidoRain], "2026-12-16T21:00:00+09:00",
    ),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(base.status, "ok");

  // A newer bulletin whose only 池田町 warning carries no usable code
  // cannot prove whether 北海道・池田町 cleared or is still warned
  // (the codeless warning may be any of the four 池田町): partial,
  // snapshot kept, no 解除 and no name-only attribution.
  for (const areaCode of [undefined, "9900010", "0164499"]) {
    const held = await pollOnce({
      prev: base.nextState, sinks: [], municipality: "01644", log: () => {},
      fetchWarnings: municipalityBulletin(
        [{ ...ikedaHokkaidoRain, areaCode }], "2026-12-16T22:00:00+09:00",
      ),
      fetchQuakes: okQuakes([]),
    });
    assert.equal(held.status, "partial", String(areaCode));
    assert.match(held.errors.join("\n"), /municipality-code-missing/);
    assert.deepEqual(held.events, []);
    assert.deepEqual(held.nextState.warnings, base.nextState.warnings);
  }

  // Before any baseline the same ambiguity must not snapshot the
  // codeless warning as the watched municipality either.
  const initial = await pollOnce({
    prev: null, sinks: [], municipality: "01644", log: () => {},
    fetchWarnings: municipalityBulletin(
      [{ ...ikedaHokkaidoRain, areaCode: undefined }],
      "2026-12-16T21:00:00+09:00",
    ),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(initial.status, "partial");
  assert.match(initial.errors.join("\n"), /municipality-code-missing/);
  assert.equal(initial.nextState.baselined.warnings, false);
  assert.deepEqual(initial.nextState.warnings, {});

  // A single codeless master entry keeps the legacy name identity.
  const legacy = await pollOnce({
    prev: null, sinks: [], municipality: "横浜市", log: () => {},
    fetchWarnings: municipalityBulletin(
      [{
        kindName: "大雨警報", kindCode: "03", status: "発表",
        areaName: "横浜市", granularity: "municipality",
      }],
      "2026-12-16T21:00:00+09:00",
      [{ name: "横浜市" }],
    ),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(legacy.status, "ok");
  assert.deepEqual(Object.keys(legacy.nextState.warnings), [
    "municipality|横浜市|03",
  ]);
});

test("B1: default JMA XML path preserves warnings when same-name code is unproven", async (t) => {
  const url = "https://www.data.jma.go.jp/developer/xml/data/test_VPWS50.xml";
  const first = "2026-12-16T21:00:00+09:00";
  const later = "2026-12-16T22:00:00+09:00";
  const no = "<Kind><Status>発表警報・注意報はなし</Status></Kind>";
  const active = "<Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status></Kind>";
  const row = (kind, name, code) => `<Item>${kind}<Area><Name>${name}</Name>${code ? `<Code>${code}</Code>` : ""}</Area></Item>`;
  let stamp = first;
  let rows = row(active, "池田町", "0164400");
  t.mock.method(globalThis, "fetch", async (req) => {
    if (String(req).endsWith("/regular.xml")) return new Response(
      `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title><updated>${stamp}</updated><link href="${url}"/></entry></feed>`,
    );
    assert.equal(String(req), url);
    return new Response(`<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
      `<Head><Title>集約</Title><ReportDateTime>${stamp}</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head><Body>` +
      `<Warning type="気象警報・注意報（府県予報区等）">${row(no, "北海道", "010000")}</Warning>` +
      `<Warning type="気象警報・注意報（市町村等）">${rows}</Warning></Body></Report>`);
  });
  const run = (prev, municipality = "0164400") => pollOnce({ prev, sinks: [], municipality,
    log: () => {}, fetchQuakes: okQuakes([]) });
  const base = await run(null);
  assert.equal(base.status, "ok");
  assert.deepEqual(Object.keys(base.nextState.warnings), ["municipality|0164400|03"]);
  stamp = later;
  for (const code of [undefined, "9900010", "016440", "0164499"]) {
    rows = row(no, "池田町", "0164400") + row(active, "池田町", code);
    const held = await run(base.nextState);
    assert.equal(held.status, "partial", String(code));
    assert.equal(held.warningsBulletin.scopeUnconfirmed, true);
    assert.equal(held.warningsBulletin.sourceUrl, url);
    assert.equal(Date.parse(held.warningsBulletin.reportDateTime), Date.parse(later));
    assert.deepEqual(held.events, []);
    assert.deepEqual(held.nextState.warnings, base.nextState.warnings);
    assert.deepEqual(held.nextState.warningsBulletin, base.nextState.warningsBulletin);
    const initial = await run(null);
    assert.equal(initial.status, "partial");
    assert.equal(initial.nextState.baselined.warnings, false);
    assert.equal(initial.nextState.baselined.quakes, true);
    assert.deepEqual(initial.nextState.warnings, {});
  }
  rows = row(no, "池田町", "0164400") + row(active, "池田町", "016440");
  const prefix = await run(null, "01644");
  assert.equal(prefix.status, "partial");
  assert.equal(prefix.warningsBulletin.scopeUnconfirmed, true);
  rows = row(no, "池田町", "0164400") + row(active, "池田町", "2048100");
  const cleared = await run(base.nextState);
  assert.equal(cleared.status, "ok");
  assert.deepEqual(cleared.events.map((e) => e.kind), ["warning-cleared"]);
  assert.deepEqual((await run(cleared.nextState)).events, []);
});

test("B1: malformed warnings bulletin snapshot is rejected", () => {
  const state = snapshotState([heavyRain], [quake1]);
  for (const warningsBulletin of [
    { reportDateTime: "garbage", sourceUrl: "https://example.invalid/x" },
    { reportDateTime: "2026-12-14T10:00:00+09:00", sourceUrl: "" },
    { reportDateTime: "2026-12-14T10:00:00+09:00" },
    "2026-12-14T10:00:00+09:00",
  ]) {
    const parsed = parseState(
      serializeState({ ...state, warningsBulletin }),
    );
    assert.equal(parsed.ok, false, JSON.stringify(warningsBulletin));
  }
  const good = parseState(serializeState({
    ...state,
    warningsBulletin: {
      reportDateTime: "2026-12-14T10:00:00+09:00",
      sourceUrl: "https://example.invalid/bulletin.xml",
    },
  }));
  assert.equal(good.ok, true);
});

// B1 slice 2: direct diffState/snapshotState use carries the same
// bulletin-identity guarantee as the pollOnce path.
const bulletinAt = (reportDateTime) => ({
  reportDateTime,
  sourceUrl: "https://example.invalid/bulletin.xml",
});
const snapshotWithBulletin = (warnings, quakes, bulletin) =>
  snapshotState(
    warnings, quakes, new Date(), {},
    undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined,
    bulletin,
  );

test("B1 direct diffState: older/same-time/missing bulletin is held", () => {
  const prev = snapshotWithBulletin(
    [heavyRain], [quake1], bulletinAt("2026-12-14T11:00:00+09:00"),
  );
  assert.deepEqual(
    prev.warningsBulletin, bulletinAt("2026-12-14T11:00:00+09:00"),
  );
  assert.equal(parseState(serializeState(prev)).ok, true);

  // A 2020 all-clear must not clear a 2026 warning, and a warning
  // appearing only in the older bulletin must not notify as new.
  // Other sources still diff (the new quake notifies).
  const stale = diffState(prev, [strongWind], [quake1, quake2], sources, {
    warningsBulletin: bulletinAt("2020-01-01T00:00:00+09:00"),
  });
  assert.deepEqual(stale.map((e) => e.kind), ["quake-new"]);

  // Same report time, different warning set: contradiction, held.
  assert.deepEqual(
    diffState(prev, [], [quake1], sources, {
      warningsBulletin: bulletinAt("2026-12-14T11:00:00+09:00"),
    }),
    [],
  );
  assert.deepEqual(
    diffState(prev, [strongWind], [quake1], sources, {
      warningsBulletin: bulletinAt("2026-12-14T11:00:00+09:00"),
    }),
    [],
  );

  // No current identity against an identified snapshot: held,
  // never read as an all-clear.
  assert.deepEqual(diffState(prev, [], [quake1], sources), []);
  assert.deepEqual(diffState(prev, [strongWind], [quake1], sources), []);

  // Same bulletin, same set: no events (no repeated 解除 either).
  assert.deepEqual(
    diffState(prev, [heavyRain], [quake1], sources, {
      warningsBulletin: bulletinAt("2026-12-14T11:00:00+09:00"),
    }),
    [],
  );
});

test("B1 direct diffState: newer all-clear clears once, repeat is silent", () => {
  const prev = snapshotWithBulletin(
    [heavyRain], [quake1], bulletinAt("2026-12-14T11:00:00+09:00"),
  );
  const cleared = diffState(prev, [], [quake1], sources, {
    warningsBulletin: bulletinAt("2026-12-14T12:00:00+09:00"),
  });
  assert.deepEqual(cleared.map((e) => e.kind), ["warning-cleared"]);

  // Recording the newer bulletin makes the same all-clear a no-op.
  const next = snapshotWithBulletin(
    [], [quake1], bulletinAt("2026-12-14T12:00:00+09:00"),
  );
  assert.deepEqual(
    diffState(next, [], [quake1], sources, {
      warningsBulletin: bulletinAt("2026-12-14T12:00:00+09:00"),
    }),
    [],
  );
  // And a still-newer all-clear does not re-clear.
  assert.deepEqual(
    diffState(next, [], [quake1], sources, {
      warningsBulletin: bulletinAt("2026-12-14T13:00:00+09:00"),
    }),
    [],
  );

  // A newer bulletin can also carry a genuinely new warning.
  const fresh = diffState(prev, [heavyRain, strongWind], [quake1], sources, {
    warningsBulletin: bulletinAt("2026-12-14T12:00:00+09:00"),
  });
  assert.deepEqual(fresh.map((e) => e.kind), ["warning-new"]);
});

test("B1 direct diffState: legacy snapshot re-baselines cleared side", () => {
  // No identity on either side: the historical diff is unchanged.
  const legacy = snapshotState([heavyRain], [quake1]);
  assert.deepEqual(
    diffState(legacy, [], [quake1], sources).map((e) => e.kind),
    ["warning-cleared"],
  );

  // First identified bulletin against a legacy snapshot: no first
  // 解除 from an uncomparable snapshot, new warnings still notify.
  const first = diffState(legacy, [strongWind], [quake1], sources, {
    warningsBulletin: bulletinAt("2026-12-14T11:00:00+09:00"),
  });
  assert.deepEqual(first.map((e) => e.kind), ["warning-new"]);

  // Once the identity is recorded, a newer all-clear clears once.
  const recorded = snapshotWithBulletin(
    [strongWind], [quake1], bulletinAt("2026-12-14T11:00:00+09:00"),
  );
  assert.deepEqual(
    diffState(recorded, [], [quake1], sources, {
      warningsBulletin: bulletinAt("2026-12-14T12:00:00+09:00"),
    }).map((e) => e.kind),
    ["warning-cleared"],
  );
});

test("B1 direct diffState: malformed bulletin identity is refused", () => {
  const prev = snapshotWithBulletin(
    [heavyRain], [quake1], bulletinAt("2026-12-14T11:00:00+09:00"),
  );
  for (const warningsBulletin of [
    { reportDateTime: "garbage", sourceUrl: "https://example.invalid/x" },
    { reportDateTime: "2026-12-14T12:00:00+09:00", sourceUrl: "" },
    { reportDateTime: "2026-12-14T12:00:00+09:00" },
    "2026-12-14T12:00:00+09:00",
  ]) {
    assert.throws(
      () => diffState(prev, [], [quake1], sources, { warningsBulletin }),
      TypeError,
      JSON.stringify(warningsBulletin),
    );
    assert.throws(
      () => snapshotWithBulletin([], [quake1], warningsBulletin),
      TypeError,
      JSON.stringify(warningsBulletin),
    );
  }
  // A malformed identity already inside prev is refused loudly,
  // never silently treated as a legacy snapshot.
  const corrupt = { ...prev, warningsBulletin: { reportDateTime: "garbage" } };
  assert.throws(
    () => diffState(corrupt, [], [quake1], sources, {
      warningsBulletin: bulletinAt("2026-12-14T12:00:00+09:00"),
    }),
    TypeError,
  );
});

test("B1: a warning changing only optional codes does not issue or clear again", async () => {
  const cycle = (prev, warnings, hour, areas = [kanagawaArea]) => pollOnce({
    prev, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(warnings, `2026-12-14T${hour}:00:00+09:00`, areas),
    fetchQuakes: okQuakes([quake1]),
  });
  const baseline = await cycle(null, [heavyRain], "10");
  const codeOmitted = { ...heavyRain, kindCode: undefined, status: "継続" };
  const missing = await cycle(baseline.nextState, [codeOmitted, strongWind], "11");
  assert.deepEqual(missing.events.map((e) => e.kind), ["warning-new"]);
  assert.match(missing.events[0].title, /強風/);
  const restored = await cycle(missing.nextState, [heavyRain, strongWind], "12");
  assert.deepEqual(restored.events, []);
  const cleared = await cycle(restored.nextState, [strongWind], "13");
  assert.deepEqual(cleared.events.map((e) => e.kind), ["warning-cleared"]);
  assert.match(cleared.events[0].title, /大雨/);
  assert.deepEqual(diffState(baseline.nextState, [codeOmitted], [quake1], sources, {
    warningsBulletin: { reportDateTime: "2026-12-14T11:00:00+09:00", sourceUrl: warnSource.url },
  }), []);
});

test("B1: invalid coverage is a partial failure; repeated partial coverage preserves state", async () => {
  const cycle = (prev, hour, areas, warnings = []) => pollOnce({
    prev, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings(warnings, `2026-12-14T${hour}:00:00+09:00`, areas),
    fetchQuakes: okQuakes(prev ? [quake1, quake2] : [quake1]),
  });
  const baseline = await cycle(null, "10", [kanagawaArea], [heavyRain]);
  for (const areas of [{}, [null]]) {
    const malformed = await cycle(baseline.nextState, "11", areas);
    assert.deepEqual(malformed.failedSources, ["warnings"]);
    assert.deepEqual(malformed.nextState.warnings, baseline.nextState.warnings);
    assert.ok(malformed.events.some((e) => e.kind === "quake-new"));
  }
  const invalidWarnings = await cycle(baseline.nextState, "11", [kanagawaArea], [null]);
  assert.deepEqual(invalidWarnings.failedSources, ["warnings"]);
  assert.deepEqual(invalidWarnings.nextState.warnings, baseline.nextState.warnings);
  const partial = await cycle(baseline.nextState, "11", [tokyoArea]);
  const repeated = await cycle(partial.nextState, "11", [tokyoArea]);
  assert.equal(repeated.warningsCount, 0);
  assert.equal(repeated.warningsUnconfirmedCount, 1);
  assert.deepEqual(repeated.failedSources, []);
  assert.deepEqual(repeated.events, []);
  assert.deepEqual(repeated.nextState.warnings, baseline.nextState.warnings);
});

test("B4: an unknown municipality constraint cannot clear a previous warning", async () => {
  const cycle = (prev, hour, warnings, municipalityFilter) => pollOnce({
    prev, sinks: [], log: () => {},
    fetchWarnings: async () => {
      const result = await bulletinWarnings(
        warnings, `2026-12-14T${hour}:00:00+09:00`, [kanagawaArea],
      )();
      if (municipalityFilter) result.data.municipalityFilter = municipalityFilter;
      return result;
    },
    fetchQuakes: okQuakes([quake1]),
  });
  const baseline = await cycle(null, "10", [heavyRain]);
  assert.equal(baseline.warningsCount, 1);
  const result = await cycle(baseline.nextState, "11", [], {
    query: "横浜市",
    matchedMunicipalities: [{ name: "横浜市", code: "1410000" }],
    areaConstraint: "unknown-contract",
  });
  assert.deepEqual(result.failedSources, ["warnings"]);
  assert.deepEqual(result.nextState.warnings, baseline.nextState.warnings);
  assert.ok(!result.events.some((event) => event.kind === "warning-cleared"));
});

test("B1: missing geographic codes cannot suppress new warnings in a same-name area", async () => {
  const poll = (prev, item, hour) => pollOnce({
    prev, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings([item], `2026-12-14T${hour}:00:00+09:00`, [
      { name: item.areaName, code: item.areaCode },
    ]),
    fetchQuakes: okQuakes([quake1]),
  });
  const first = await poll(null, heavyRain, "10");
  const uncertain = await poll(first.nextState, { ...heavyRain, areaCode: undefined }, "11");
  assert.equal(uncertain.warningsUnconfirmedCount, 1);
  assert.ok(Object.hasOwn(uncertain.nextState.warnings, warningKey(heavyRain)));
  assert.ok(uncertain.events.every((event) => event.kind !== "warning-cleared"));
  const other = { ...heavyRain, areaCode: "150000" };
  const next = await poll(uncertain.nextState, other, "12");
  assert.deepEqual(next.events.map((event) => event.kind), ["warning-new"]);
  assert.equal(next.events[0].key, warningKey(other));
  assert.ok(Object.hasOwn(next.nextState.warnings, warningKey(heavyRain)));
});

test("B1: a coded area in a partial bulletin cannot clear an uncoded same-name warning", async () => {
  const old = { ...heavyRain, areaCode: undefined };
  const baseline = await pollOnce({
    prev: null, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings([old], "2026-12-14T10:00:00+09:00", [
      { name: old.areaName },
    ]),
    fetchQuakes: okQuakes([quake1]),
  });
  const later = await pollOnce({
    prev: baseline.nextState, sinks: [], log: () => {},
    fetchWarnings: bulletinWarnings([strongWind], "2026-12-14T11:00:00+09:00", [kanagawaArea]),
    fetchQuakes: okQuakes([quake1]),
  });
  assert.deepEqual(later.events.map((event) => event.kind), ["warning-new"]);
  assert.equal(later.warningsUnconfirmedCount, 1);
  assert.ok(Object.hasOwn(later.nextState.warnings, warningKey(old)));
});

// B2 slice 2: superseded pending warning transitions expire, and a
// queued 解除 is held while the current state is unknown.
const b2Sink = () => {
  const delivered = [];
  const sink = {
    name: "flaky",
    down: false,
    send: async (event) => {
      if (sink.down) return { ok: false, error: "HTTP 500" };
      delivered.push(event.title);
      return { ok: true };
    },
  };
  return { sink, delivered };
};
const b2Cycle = (prev, sink, warnings, hour, over = {}) =>
  pollOnce({
    prev,
    sinks: [sink],
    fetchWarnings: bulletinWarnings(
      warnings,
      `2026-12-14T${hour}:00:00+09:00`,
      [kanagawaArea],
    ),
    fetchQuakes: okQuakes([quake1]),
    now: at(`2026-12-14T${hour}:05:00.000Z`),
    log: () => {},
    ...over,
  });

test("B2: clear fails twice, re-issue succeeds, stale clear never delivered after restart", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2Cycle(null, sink, [heavyRain], "10");
  assert.deepEqual(delivered, []);

  // 解除 fails twice: queued with transition identity + generation.
  sink.down = true;
  const cleared = await b2Cycle(base.nextState, sink, [], "11");
  assert.deepEqual(cleared.events.map((e) => e.kind), ["warning-cleared"]);
  assert.equal(cleared.pendingNotifications, 1);
  assert.equal(cleared.nextState.pending[0].attempts, 1);
  assert.equal(cleared.nextState.pending[0].transition.key, "140000|03");
  assert.equal(cleared.nextState.pending[0].transition.direction, "cleared");
  assert.ok(cleared.nextState.pending[0].transition.generation >= 1);
  const retry = await b2Cycle(cleared.nextState, sink, [], "12");
  assert.equal(retry.pendingNotifications, 1);
  assert.equal(retry.nextState.pending[0].attempts, 2);
  assert.deepEqual(delivered, []);

  // Re-issue succeeds: the stale clear expires before any retry,
  // so only the re-issue is delivered, exactly once.
  sink.down = false;
  const logs = [];
  const reissued = await b2Cycle(retry.nextState, sink, [heavyRain], "13", {
    log: (line) => logs.push(line),
  });
  assert.deepEqual(reissued.events.map((e) => e.kind), ["warning-new"]);
  assert.deepEqual(delivered, ["警報・注意報: 神奈川県: 大雨警報"]);
  assert.equal(reissued.pendingNotifications, 0);
  assert.equal(reissued.nextState.pending, undefined);
  assert.equal(reissued.droppedNotifications, 1);
  assert.equal(reissued.droppedNotificationsByReason.superseded, 1);
  assert.equal(droppedReasonSum(reissued), reissued.droppedNotifications);
  assert.match(logs.join("\n"), /dropping superseded pending notification/);

  // Restart from the persisted state: the old clear stays gone.
  const restored = parseState(serializeState(reissued.nextState));
  assert.equal(restored.ok, true);
  const after = await b2Cycle(restored.data, sink, [heavyRain], "14");
  assert.deepEqual(after.events, []);
  assert.deepEqual(delivered, ["警報・注意報: 神奈川県: 大雨警報"]);
  assert.equal(after.pendingNotifications, 0);
});

test("B2: normal pending clear retry delivers exactly once", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2Cycle(null, sink, [heavyRain], "10");
  sink.down = true;
  const cleared = await b2Cycle(base.nextState, sink, [], "11");
  assert.equal(cleared.pendingNotifications, 1);

  // Still cleared in a newer covering bulletin: retry delivers.
  sink.down = false;
  const retried = await b2Cycle(cleared.nextState, sink, [], "12");
  assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
  assert.equal(retried.pendingNotifications, 0);
  assert.equal(retried.droppedNotifications, 0);

  // No duplicate on later cycles.
  const again = await b2Cycle(retried.nextState, sink, [], "13");
  assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
  assert.equal(again.pendingNotifications, 0);
});

test("B2: reread of a covering bulletin retries a proven clear once; unproven rereads hold", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2Cycle(null, sink, [heavyRain], "10");
  sink.down = true;
  const cleared = await b2Cycle(base.nextState, sink, [], "11");
  sink.down = false;
  const time = "2026-12-14T11:00:00+09:00";
  for (const fetchWarnings of [
    bulletinWarnings([], time, []),
    bulletinWarnings([heavyRain], time, [kanagawaArea]),
    async () => {
      const result = await bulletinWarnings([], time, [kanagawaArea])();
      return { ...result, source: { ...result.source, url: "https://example.test/other.xml" } };
    },
  ]) {
    const held = await b2Cycle(cleared.nextState, sink, [], "11", { fetchWarnings });
    assert.deepEqual(held.events, []);
    assert.equal(held.pendingNotifications, 1);
    assert.equal(held.nextState.pending[0].attempts, 1);
  }
  assert.deepEqual(delivered, []);
  const retried = await b2Cycle(cleared.nextState, sink, [], "11");
  assert.deepEqual(retried.events, []);
  assert.equal(retried.pendingNotifications, 0);
  await b2Cycle(retried.nextState, sink, [], "11");
  assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
});

test("B2: monitor scope change holds old clearance after restart and return to the original scope", async () => {
  const kanagawa = { area: "神奈川県" };
  const { sink, delivered } = b2Sink();
  const base = await b2Cycle(null, sink, [heavyRain], "10", kanagawa);
  sink.down = true;
  const queued = await b2Cycle(base.nextState, sink, [], "11", kanagawa);
  assert.equal(queued.nextState.pending[0].transition.direction, "cleared");
  sink.down = false;
  // Tokyo-scoped findings omit active Kanagawa warnings even when
  // its unfiltered forecast-area master still lists Kanagawa.
  const shifted = (prev, hour) => b2Cycle(prev, sink, [], hour, {
    area: "東京都",
    fetchWarnings: bulletinWarnings([], `2026-12-14T${hour}:00:00+09:00`, [tokyoArea, kanagawaArea]),
  });
  const first = queued.nextState.pending[0];
  const second = {
    ...first, attempts: 2,
    transition: { ...first.transition, generation: first.transition.generation + 1 },
  };
  const twoGenerations = parseState(serializeState({
    ...queued.nextState,
    warningTransitionSeq: second.transition.generation,
    pending: [first, second],
  }));
  assert.equal(twoGenerations.ok, true);
  assert.equal(twoGenerations.data.pending.length, 2);
  const switched = await shifted(twoGenerations.data, "12");
  assert.equal(switched.configChanged, true);
  const restored = parseState(serializeState(switched.nextState));
  assert.equal(restored.ok, true);
  assert.equal(restored.data.pending.length, 1);
  assert.equal(restored.data.pending[0].transition, undefined);
  const later = await shifted(restored.data, "13");
  assert.equal(later.pendingNotifications, 1);
  const back = await b2Cycle(later.nextState, sink, [], "14", kanagawa);
  const next = await b2Cycle(back.nextState, sink, [], "15", kanagawa);
  assert.equal(next.pendingNotifications, 1);
  assert.equal(next.nextState.pending[0].attempts, 2);
  assert.deepEqual(delivered, []);
});

// B2 slice 5 (scope re-baseline acceptance): the invalidation and
// same-bulletin retry behaviour above is pinned on the paths the
// area-change test does not reach -- a switch during a warnings
// outage, places/municipality/widening scope changes, a re-issue
// and re-clear after returning, and a same-bulletin re-read after
// a restart.
const b2QueuedClear = async () => {
  const { sink, delivered } = b2Sink();
  const kanagawa = { area: "神奈川県" };
  const base = await b2Cycle(null, sink, [heavyRain], "10", kanagawa);
  sink.down = true;
  const queued = await b2Cycle(base.nextState, sink, [], "11", kanagawa);
  assert.equal(queued.nextState.pending[0].transition.direction, "cleared");
  sink.down = false;
  return { sink, delivered, kanagawa, state: queued.nextState };
};
const b2Restart = (state) => {
  const restored = parseState(serializeState(state));
  assert.equal(restored.ok, true);
  return restored.data;
};


// Use a typed parser failure distinct from an ordinary network outage.
const unusedOperationalHead = (source) => async () => ({
  ok: false,
  error: { kind: "parse", code: source + "-unused-head-field", message: "unused TargetDuration" },
});
const stampedWarnings = (rows, report, control, published = report) => async () => {
  const r = await bulletinWarnings(rows, report, [tokyoArea, kanagawaArea])();
  return { ...r, data: { ...r.data, controlDateTime: control },
    source: { ...r.source, publishedAt: published } };
};
test("Q-01: a rejected aggregate holds an old pending clearance across restart", async () => {
  const { sink, delivered } = b2Sink();
  const kanagawa = { area: "神奈川県" };
  const base = await b2Cycle(null, sink, [heavyRain], "10", {
    ...kanagawa, now: at("2026-12-14T01:05:00.000Z"),
  });
  sink.down = true;
  const { nextState: state } = await b2Cycle(base.nextState, sink, [], "11", {
    ...kanagawa, now: at("2026-12-14T02:05:00.000Z"),
  });
  assert.equal(state.pending[0].attempts, 1);
  sink.down = false;
  const seen = "2026-12-14T03:00:00.000Z";
  const rejected = await b2Cycle(state, sink, [], "12", {
    ...kanagawa, now: at(seen), fetchWarnings: unusedOperationalHead("warnings"),
    fetchQuakes: failFetch(), fetchTsunami: failFetch(), fetchTyphoons: failFetch(),
    fetchShortHeavyRain: undefined, fetchVolcano: undefined,
  });
  assert.equal(rejected.status, "fetch-failed");
  assert.equal(rejected.nextState.warningsUnknownOrderObservedAt, seen);
  const old = await b2Cycle(b2Restart(rejected.nextState), sink, [], "11", {
    ...kanagawa, now: at("2026-12-14T03:01:00.000Z"),
  });
  assert.equal(old.nextState.pending[0].attempts, 1);
  assert.equal(old.warningsClearanceUnconfirmed, true);
  assert.deepEqual(delivered, []);
  const active = await b2Cycle(old.nextState, sink, [heavyRain], "13", {
    ...kanagawa, now: at("2026-12-14T04:05:00.000Z"),
    fetchWarnings: stampedWarnings([heavyRain], "2026-12-14T13:00:00+09:00", "2026-12-14T03:59:00Z"),
  });
  assert.equal(active.nextState.warningsUnknownOrderObservedAt, undefined);
  assert.equal(active.pendingNotifications, 0);
  assert.deepEqual(active.events.map((e) => e.kind), ["warning-new"]);
});

// Q-01 slice 19: an identity-unverified rejection (e.g. missing
// Control/EditorialOffice) holds older clearances exactly like an
// unused-head-field rejection, across a restart.
test("Q-01: an identity-unverified aggregate holds an old pending clearance", async () => {
  const { sink, delivered, kanagawa, state } = await b2QueuedClear();
  const seen = "2026-12-14T03:00:00.000Z";
  const rejected = await b2Cycle(state, sink, [], "12", {
    ...kanagawa, now: at(seen),
    fetchWarnings: async () => ({ ok: false, error: {
      kind: "parse", code: "warnings-identity-unverified",
      message: "missing EditorialOffice" } }),
    fetchQuakes: failFetch(), fetchTsunami: failFetch(), fetchTyphoons: failFetch(),
    fetchShortHeavyRain: undefined, fetchVolcano: undefined,
  });
  assert.equal(rejected.nextState.warningsUnknownOrderObservedAt, seen);
  const old = await b2Cycle(b2Restart(rejected.nextState), sink, [], "11", {
    ...kanagawa, now: at("2026-12-14T03:01:00.000Z"),
  });
  assert.equal(old.warningsClearanceUnconfirmed, true);
  assert.deepEqual(delivered, []);
});

test("Q-09: invalid attribution does not discard a typed bulletin hold across restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-warning-hold-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const { sink, delivered, kanagawa, state } = await b2QueuedClear();
  const seen = "2026-12-14T03:00:00.000Z";
  const bad = (code, kind = "parse") => async () => ({
    ok: false, error: { kind, code, message: "diagnostic\u0000" },
    source: { ...warnSource, name: "invalid\u0000 attribution" },
  });
  const rejected = await b2Cycle(state, sink, [], "12", {
    ...kanagawa, now: at(seen), fetchWarnings: bad("warnings-identity-unverified"),
    fetchTsunami: bad("tsunami-unused-head-field"),
    fetchTyphoons: bad("typhoon-identity-unverified"),
    fetchQuakes: failFetch(), fetchShortHeavyRain: undefined, fetchVolcano: undefined,
  });
  assert.equal(rejected.nextState.warningsUnknownOrderObservedAt, seen);
  assert.equal(rejected.nextState.tsunamiUnknownOrderObservedAt, seen);
  assert.equal(rejected.nextState.typhoonUnknownOrderObservedAt, seen);
  assert.doesNotMatch(rejected.errors.join("\n"), /diagnostic|invalid.*attribution|\u0000/);
  assert.equal((await saveStateFile(path, rejected.nextState)).ok, true);
  const restored = await loadStateFile(path);
  assert.equal(restored.ok, true);
  const old = await b2Cycle(restored.data, sink, [], "11", {
    ...kanagawa, now: at("2026-12-14T03:01:00.000Z"),
  });
  assert.equal(old.warningsClearanceUnconfirmed, true);
  assert.deepEqual(delivered, []);

  const ordinaryFailure = await b2Cycle(state, sink, [], "12", {
    ...kanagawa, now: at(seen), fetchWarnings: bad("tsunami-identity-unverified"),
    fetchTsunami: bad("tsunami-identity-unverified", "network"),
    fetchTyphoons: bad("typhoon-unused-head-field"),
  });
  assert.equal(ordinaryFailure.nextState.warningsUnknownOrderObservedAt, undefined);
  assert.equal(ordinaryFailure.nextState.tsunamiUnknownOrderObservedAt, undefined);
  assert.equal(ordinaryFailure.nextState.typhoonUnknownOrderObservedAt, undefined);
});

test("Q-09: an unreadable warning report timestamp cannot advance state or lose the next alert", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-warning-date-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const { sink, delivered, kanagawa, state } = await b2QueuedClear();
  const observedAt = "2026-12-14T03:00:00.000Z";
  const legacyDate = "2026/12/14 11:59:00 GMT+0900";
  const malformedDate = "\ufeff" + legacyDate;
  assert.equal(Date.parse(malformedDate), Date.parse(legacyDate));
  assert.ok(Date.parse(malformedDate) > Date.parse(state.warningsBulletin.reportDateTime));
  const rejected = await b2Cycle(state, sink, [heavyRain], "12", {
    ...kanagawa, now: at(observedAt), fetchWarnings: stampedWarnings(
      [heavyRain], malformedDate, "2026-12-14T02:59:00Z", "2026-12-14T02:59:00Z"),
  });
  assert.ok(rejected.failedSources.includes("warnings"));
  assert.deepEqual(rejected.nextState.warnings, state.warnings);
  assert.deepEqual(rejected.nextState.warningsBulletin, state.warningsBulletin);
  assert.equal(rejected.nextState.warningsUnknownOrderObservedAt, observedAt);
  assert.deepEqual(delivered, []);
  assert.equal((await saveStateFile(path, rejected.nextState)).ok, true);
  const restored = await loadStateFile(path);
  assert.equal(restored.ok, true);
  const old = await b2Cycle(restored.data, sink, [], "11", {
    ...kanagawa, now: at("2026-12-14T03:01:00Z"),
  });
  assert.equal(old.warningsClearanceUnconfirmed, true);
  assert.deepEqual(delivered, []);
  const active = await b2Cycle(old.nextState, sink, [heavyRain], "13", {
    ...kanagawa, now: at("2026-12-14T04:05:00Z"),
    fetchWarnings: stampedWarnings([heavyRain], "2026/12/14 13:00:00 GMT+0900",
      "2026-12-14T03:59:00Z", "2026-12-14T04:00:00Z"),
  });
  assert.deepEqual(active.events.map((e) => e.kind), ["warning-new"]);
  assert.deepEqual(delivered, ["警報・注意報: 神奈川県: 大雨警報"]);
  // A clean legacy date can notify but cannot independently prove the
  // hold is over. A newer standard report/transmission does that.
  assert.equal(active.nextState.warningsUnknownOrderObservedAt, observedAt);
  const confirmed = await b2Cycle(active.nextState, sink, [heavyRain], "14", {
    ...kanagawa, now: at("2026-12-14T05:05:00Z"),
    fetchWarnings: stampedWarnings([heavyRain], "2026-12-14T05:00:00Z",
      "2026-12-14T04:59:00Z"),
  });
  assert.equal(confirmed.pendingNotifications, 0);
  assert.equal(confirmed.nextState.warningsUnknownOrderObservedAt, undefined);
  assert.deepEqual(delivered, ["警報・注意報: 神奈川県: 大雨警報"]);
});

test("Q-01/Q-09: unverified bulletin content cannot release a pending clearance after restart", async () => {
  const xml = await readFile(new URL("../../core/test/fixtures/warning-bulletin.xml", import.meta.url), "utf8");
  const url = "https://example.invalid/bulletin.xml";
  assert.equal(parseWarningBulletin(xml, url).ok, true);
  const cases = [
    xml.replace("/body/meteorology1/", "/body/unknown1/"),
    xml.replace("<Status>発表警報・注意報はなし</Status>",
      '<eb:Status xmlns:eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/">発表警報・注意報はなし</eb:Status>'),
    xml.replace("<Status>発表警報・注意報はなし</Status>", "<Status>&#0;</Status>"),
    xml.replace("<Name>上川地方</Name>", "<Name>上川&#9;地方</Name>"),
    xml.replace('<DateTime type="発表時刻">2026-12-08T20:30:00+09:00</DateTime>',
      '<DateTime type="発表時刻">2026-12-08&#9;20:30:00</DateTime>'),
    xml.replace(/<Name>風雪注意報<\/Name>(\s*<Code>13<\/Code>\s*<Status>継続<\/Status>)/,
      "<Name>風雪&#10;注意報</Name>$1"),
  ];
  for (const malformed of cases) {
    const { sink, delivered, kanagawa, state } = await b2QueuedClear();
    assert.notEqual(malformed, xml);
    const parsed = parseWarningBulletin(malformed, url);
    assert.equal(parsed.error?.code, "warnings-identity-unverified");
    const seen = "2026-12-14T03:00:00.000Z";
    const rejected = await b2Cycle(state, sink, [], "12", {
      ...kanagawa, now: at(seen), fetchWarnings: async () => parsed,
      fetchQuakes: failFetch(), fetchTsunami: failFetch(), fetchTyphoons: failFetch(),
      fetchShortHeavyRain: undefined, fetchVolcano: undefined,
    });
    assert.equal(rejected.nextState.warningsUnknownOrderObservedAt, seen);
    const old = await b2Cycle(b2Restart(rejected.nextState), sink, [], "11", {
      ...kanagawa, now: at("2026-12-14T03:01:00.000Z"),
    });
    assert.equal(old.warningsClearanceUnconfirmed, true);
    assert.deepEqual(delivered, []);
  }
});

test("Q-09: warning title split by a control holds an older clearance across disk restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-warning-title-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const { sink, delivered, kanagawa, state } = await b2QueuedClear();
  const xml = await readFile(new URL("../../core/test/fixtures/warning-bulletin.xml", import.meta.url), "utf8");
  const title = "気象警報・注意報（Ｒ０６）（集約通報）";
  const malformed = xml.replace("<Title>" + title + "</Title>",
    "<Title>気象警報・注意報（Ｒ０６）（集約&#9;通報）</Title>");
  assert.notEqual(malformed, xml);
  const feedUrl = "https://example.invalid/regular.xml";
  const bulletinUrl = "https://example.invalid/20261208113052_0_VPWS50_010000.xml";
  const fetched = await getWarnings({
    feedUrl,
    fetchFn: async (url) => {
      if (url === feedUrl) return new Response(
        '<feed xmlns="http://www.w3.org/2005/Atom"><entry>' +
        '<title>' + title + '</title><updated>2026-12-08T11:30:52Z</updated>' +
        '<link href="' + bulletinUrl + '"/></entry></feed>',
      );
      assert.equal(url, bulletinUrl);
      return new Response(malformed);
    },
  });
  assert.equal(fetched.error?.code, "warnings-identity-unverified");

  const seen = "2026-12-14T03:00:00.000Z";
  const rejected = await b2Cycle(state, sink, [], "12", {
    ...kanagawa, now: at(seen), fetchWarnings: async () => fetched,
    fetchQuakes: failFetch(), fetchTsunami: failFetch(), fetchTyphoons: failFetch(),
    fetchShortHeavyRain: undefined, fetchVolcano: undefined,
  });
  assert.equal(rejected.nextState.warningsUnknownOrderObservedAt, seen);
  assert.equal((await saveStateFile(path, rejected.nextState)).ok, true);
  const restored = await loadStateFile(path);
  assert.equal(restored.ok, true);

  const old = await b2Cycle(restored.data, sink, [], "11", {
    ...kanagawa, now: at("2026-12-14T03:01:00.000Z"),
  });
  assert.equal(old.warningsClearanceUnconfirmed, true);
  assert.equal(old.nextState.pending[0].attempts, 1);
  assert.deepEqual(delivered, []);
  const recovered = await b2Cycle(old.nextState, sink, [heavyRain], "13", {
    ...kanagawa, now: at("2026-12-14T04:05:00.000Z"),
    fetchWarnings: stampedWarnings([heavyRain], "2026-12-14T13:00:00+09:00", "2026-12-14T03:59:00Z"),
  });
  assert.equal(recovered.nextState.warningsUnknownOrderObservedAt, undefined);
  assert.equal(recovered.pendingNotifications, 0);
  assert.deepEqual(recovered.events.map((e) => e.kind), ["warning-new"]);
  assert.equal(delivered.length, 1);
});

test("Q-09: a municipality name failure keeps forecast warnings but fences old municipality clearance retries", async () => {
  const feedUrl = "https://example.invalid/regular.xml";
  const bulletinUrl = "https://example.invalid/20261214020000_0_VPWS50_010000.xml";
  const no = "<Kind><Status>発表警報・注意報はなし</Status></Kind>";
  const active = "<Kind><Name>大雨警報</Name><Code>03</Code><Status>発表</Status></Kind>";
  const stamp = (hour) => `2026-12-14T${hour}:00:00Z`;
  const row = (kind, name, code) => `<Item>${kind}<Area><Name>${name}</Name><Code>${code}</Code></Area></Item>`;
  const get = (hour, kind, name, municipality) => getWarnings({
    feedUrl, municipality,
    fetchFn: async (url) => {
      if (url === feedUrl) return new Response(
        '<feed xmlns="http://www.w3.org/2005/Atom"><entry>' +
        '<title>気象警報・注意報（Ｒ０６）（集約通報）</title>' +
        `<updated>${stamp(hour)}</updated><link href="${bulletinUrl}"/></entry></feed>`,
      );
      assert.equal(url, bulletinUrl);
      return new Response(
        '<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title><Status>通常</Status>' +
        `<DateTime>${stamp(hour)}</DateTime><EditorialOffice>気象庁本庁</EditorialOffice>` +
        '<PublishingOffice>気象庁</PublishingOffice></Control>' +
        `<Head><Title>集約</Title><ReportDateTime>${stamp(hour)}</ReportDateTime>` +
        '<InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head><Body>' +
        `<Warning type="気象警報・注意報（府県予報区等）">${row(active, "北海道", "010000")}</Warning>` +
        `<Warning type="気象警報・注意報（市町村等）">${row(kind, name, "0164400")}</Warning></Body></Report>`,
      );
    },
  });
  const unscoped = await get("03", active, "池田&#9;町");
  assert.equal(unscoped.ok, true);
  assert.equal(unscoped.data.warnings.length, 1);
  assert.equal(unscoped.data.municipalityWarnings, undefined);
  assert.equal(unscoped.data.municipalityIdentityUnverified, true);
  const forecast = await b2Cycle(null, b2Sink().sink, [], "12", {
    area: "北海道", now: at(stamp("03")), fetchWarnings: async () => unscoped,
  });
  assert.equal(forecast.failedSources.includes("warnings"), false);
  assert.equal(forecast.nextState.warningsUnknownOrderObservedAt, undefined);
  const scoped = await get("03", active, "池田&#9;町", "0164400");
  assert.equal(scoped.error?.code, "municipality-unavailable");
  assert.equal(scoped.error?.municipalityIdentityUnverified, true);
  assert.equal(scoped.source.publishedAt, stamp("03"));

  for (const config of [
    { municipality: "0164400" },
    { places: [{ name: "自宅", lat: 42.93, lon: 143.45, area: "北海道", municipality: "0164400" }] },
  ]) {
    const { sink, delivered } = b2Sink();
    const run = (prev, cycle, bulletin, kind, name = "池田町") => b2Cycle(
      prev, sink, [], "12", {
        ...config, now: at(`2026-12-14T${cycle}:05:00Z`),
        fetchWarnings: () => get(bulletin, kind, name, config.municipality),
      },
    );
    const baseline = await run(null, "01", "01", active);
    assert.ok(baseline.nextState.warnings["municipality|0164400|03"]);
    sink.down = true;
    const queued = await run(baseline.nextState, "02", "02", no);
    assert.deepEqual(queued.events.map((e) => e.kind), ["warning-cleared"]);
    assert.equal(queued.nextState.pending[0].attempts, 1);
    sink.down = false;
    const rejected = await run(queued.nextState, "03", "03", active, "池田&#9;町");
    assert.deepEqual(rejected.failedSources, ["warnings"]);
    assert.equal(rejected.nextState.warningsUnknownOrderObservedAt, "2026-12-14T03:05:00.000Z");
    const stale = await run(b2Restart(rejected.nextState), "04", "02", no);
    assert.deepEqual(stale.events, []);
    assert.equal(stale.nextState.pending[0].attempts, 1);
    assert.deepEqual(delivered, []);
    const recovered = await run(stale.nextState, "05", "05", active);
    assert.equal(recovered.nextState.warningsUnknownOrderObservedAt, undefined);
    assert.deepEqual(recovered.events.map((event) => event.kind), ["warning-new"]);
    assert.equal(recovered.pendingNotifications, 0);
    assert.equal(delivered.length, 1);
  }
});

test("Q-01: rejected Atom identity is a durable observation, not a transport outage", async () => {
  const feedUrl = "https://example.invalid/feed";
  const timestamp = "2026-12-14T02:59:00Z";
  const xml = '<feed xmlns="http://www.w3.org/2005/Atom"><entry>' +
    '<title>気象警報・注意報（集約通報）</title><updated>' + timestamp + '</updated>' +
    '<a:updated xmlns:a="http://www.w3.org/2005/Atom">' + timestamp + '</a:updated>' +
    '<link href="https://example.invalid/bulletin.xml"/></entry></feed>';
  const fetchFn = async (url) => {
    assert.equal(url, feedUrl);
    return new Response(xml);
  };
  const [warnings, tsunami, typhoons] = await Promise.all(
    [getWarnings, getTsunami, getTyphoons].map((reader) => reader({ feedUrl, fetchFn })));
  for (const read of [warnings, tsunami, typhoons]) {
    assert.equal(read.error?.code, "jma-feed-identity-unverified");
  }
  const { sink, delivered, kanagawa, state } = await b2QueuedClear();
  const seen = "2026-12-14T03:00:00.000Z";
  const rejected = await b2Cycle(state, sink, [], "12", {
    ...kanagawa, now: at(seen), fetchWarnings: async () => warnings,
    fetchTsunami: async () => tsunami, fetchTyphoons: async () => typhoons,
    fetchQuakes: failFetch(), fetchShortHeavyRain: undefined, fetchVolcano: undefined,
  });
  assert.equal(rejected.nextState.warningsUnknownOrderObservedAt, seen);
  assert.equal(rejected.nextState.tsunamiUnknownOrderObservedAt, seen);
  assert.equal(rejected.nextState.typhoonUnknownOrderObservedAt, seen);
  const old = await b2Cycle(b2Restart(rejected.nextState), sink, [], "11", {
    ...kanagawa, now: at("2026-12-14T03:01:00.000Z"),
  });
  assert.equal(old.warningsClearanceUnconfirmed, true);
  assert.deepEqual(delivered, []);
  const active = await b2Cycle(old.nextState, sink, [heavyRain], "13", {
    ...kanagawa, now: at("2026-12-14T04:05:00.000Z"),
    fetchWarnings: stampedWarnings([heavyRain], "2026-12-14T13:00:00+09:00", "2026-12-14T03:59:00Z"),
  });
  assert.equal(active.nextState.warningsUnknownOrderObservedAt, undefined);
  assert.equal(active.pendingNotifications, 0);
});

test("Q-01: an old covering list can issue a warning but cannot erase a prior one", async () => {
  const { sink, delivered } = b2Sink();
  const kanagawa = { area: "神奈川県" };
  const initial = await b2Cycle(null, sink, [heavyRain], "10", {
    ...kanagawa, now: at("2026-12-14T01:05:00.000Z"),
  });
  const rejected = await b2Cycle(initial.nextState, sink, [], "12", {
    ...kanagawa, now: at("2026-12-14T03:00:00.000Z"),
    fetchWarnings: unusedOperationalHead("warnings"),
  });
  const old = await b2Cycle(b2Restart(rejected.nextState), sink, [strongWind], "11", {
    ...kanagawa, now: at("2026-12-14T03:01:00.000Z"),
  });
  assert.deepEqual(old.events.map((e) => e.kind), ["warning-new"]);
  assert.ok(Object.values(old.nextState.warnings).some((w) => w.kindName === heavyRain.kindName));
  assert.equal(delivered.length, 1);
  const report = "2026-12-14T13:00:00+09:00";
  const laterOptions = { ...kanagawa, now: at("2026-12-14T04:05:00.000Z") };
  // The date printed on a bulletin can lead the actual transmission.
  // Proof of recovery needs both clocks and consistent attribution.
  for (const [control, attribution] of [
    [undefined, report], ["2026-12-14T02:59:59Z", report],
    ["2026-12-14T03:00:01Z", "2026-12-14T12:59:00+09:00"],
  ]) {
    const unverified = await b2Cycle(old.nextState, sink, [strongWind], "13", {
      ...laterOptions, fetchWarnings: stampedWarnings([strongWind], report, control, attribution),
    });
    assert.deepEqual(unverified.events, []);
    assert.equal(unverified.warningsClearanceUnconfirmed, true);
    assert.ok(Object.values(unverified.nextState.warnings).some((w) => w.kindName === heavyRain.kindName));
  }
  const later = await b2Cycle(old.nextState, sink, [strongWind], "13", {
    ...laterOptions, fetchWarnings: stampedWarnings([strongWind], report, "2026-12-14T03:59:00Z"),
  });
  assert.deepEqual(later.events.map((e) => e.kind), ["warning-cleared"]);
  assert.equal(delivered.at(-1), "解除: 神奈川県: 大雨警報");
});

test("Q-01: warning hold does not retain prior-scope entries on a new baseline", async () => {
  const { sink, delivered } = b2Sink();
  const prior = await b2Cycle(null, sink, [heavyRain], "10", { area: "神奈川県" });
  const rejected = await b2Cycle(prior.nextState, sink, [], "12", {
    area: "神奈川県", now: at("2026-12-14T03:00:00.000Z"),
    fetchWarnings: unusedOperationalHead("warnings"),
  });
  const switched = await b2Cycle(b2Restart(rejected.nextState), sink, [], "11", {
    area: "東京都", now: at("2026-12-14T03:02:00.000Z"),
    fetchWarnings: stampedWarnings([], "2026-12-14T11:00:00+09:00", "2026-12-14T02:00:00Z"),
  });
  assert.equal(switched.warningsClearanceUnconfirmed, true);
  assert.deepEqual(switched.nextState.warnings, {});
  const later = await b2Cycle(switched.nextState, sink, [], "13", {
    area: "東京都", now: at("2026-12-14T04:05:00.000Z"),
    fetchWarnings: stampedWarnings([], "2026-12-14T13:00:00+09:00", "2026-12-14T04:00:00Z"),
  });
  assert.equal(later.nextState.warningsUnknownOrderObservedAt, undefined);
  assert.deepEqual(delivered, []);
});

test("B2: scope change during a warnings outage still invalidates the old clear", async () => {
  const { sink, delivered, kanagawa, state } = await b2QueuedClear();
  // The switch cycle cannot fetch warnings (partial cycle): the
  // re-baseline is still recorded, so the queued clear loses its
  // generation instead of surviving until the scope returns.
  const switched = await b2Cycle(state, sink, [], "12", {
    area: "東京都",
    fetchWarnings: failFetch(),
  });
  assert.equal(switched.status, "partial");
  assert.equal(switched.configChanged, true);
  assert.equal(switched.pendingNotifications, 1);
  assert.equal(switched.nextState.pending[0].transition, undefined);
  const back = await b2Cycle(b2Restart(switched.nextState), sink, [], "13", kanagawa);
  const next = await b2Cycle(back.nextState, sink, [], "14", kanagawa);
  assert.equal(next.pendingNotifications, 1);
  assert.equal(next.nextState.pending[0].attempts, 1);
  assert.deepEqual(delivered, []);
});

test("B2: places change and widening to nationwide invalidate the old clear", async () => {
  {
    const { sink, delivered, kanagawa, state } = await b2QueuedClear();
    const places = [{ name: "自宅", lat: 35.44, lon: 139.64, area: "神奈川県" }];
    const switched = await b2Cycle(state, sink, [], "12", {
      places,
      fetchWarnings: bulletinWarnings([], "2026-12-14T12:00:00+09:00", [kanagawaArea, tokyoArea]),
    });
    assert.equal(switched.configChanged, true);
    assert.equal(switched.nextState.pending[0].transition, undefined);
    const back = await b2Cycle(b2Restart(switched.nextState), sink, [], "13", kanagawa);
    const next = await b2Cycle(back.nextState, sink, [], "14", kanagawa);
    assert.equal(next.pendingNotifications, 1);
    assert.equal(next.nextState.pending[0].attempts, 1);
    assert.deepEqual(delivered, []);
  }
  {
    // Widening to nationwide re-baselines too, even though the new
    // bulletin covers the warning's area and shows it absent.
    const { sink, delivered, state } = await b2QueuedClear();
    const widened = await b2Cycle(state, sink, [], "12", {
      fetchWarnings: bulletinWarnings([], "2026-12-14T12:00:00+09:00", [kanagawaArea, tokyoArea]),
    });
    assert.equal(widened.configChanged, true);
    assert.equal(widened.nextState.pending[0].transition, undefined);
    const next = await b2Cycle(b2Restart(widened.nextState), sink, [], "13");
    assert.equal(next.pendingNotifications, 1);
    assert.equal(next.nextState.pending[0].attempts, 1);
    assert.deepEqual(delivered, []);
  }
});

test("B2: switching to municipality mode invalidates the old clear", async () => {
  const { sink, delivered, kanagawa, state } = await b2QueuedClear();
  const municipalityBulletin = async () => ({
    ok: true,
    data: {
      title: "気象警報・注意報（集約通報）",
      reportDateTime: "2026-12-14T12:00:00+09:00",
      warnings: [],
      areas: [kanagawaArea],
      municipalities: [{ name: "横浜市", code: "1410030" }],
      municipalityWarnings: [],
    },
    source: warnSource,
  });
  const switched = await b2Cycle(state, sink, [], "12", {
    municipality: "横浜市",
    fetchWarnings: municipalityBulletin,
  });
  assert.equal(switched.configChanged, true);
  assert.equal(switched.nextState.pending[0].transition, undefined);
  const back = await b2Cycle(b2Restart(switched.nextState), sink, [], "13", kanagawa);
  const next = await b2Cycle(back.nextState, sink, [], "14", kanagawa);
  assert.equal(next.pendingNotifications, 1);
  assert.equal(next.nextState.pending[0].attempts, 1);
  assert.deepEqual(delivered, []);
});

test("B2: after returning to the original scope only the new clear is delivered", async () => {
  const { sink, delivered, kanagawa, state } = await b2QueuedClear();
  const switched = await b2Cycle(state, sink, [], "12", {
    area: "東京都",
    fetchWarnings: bulletinWarnings([], "2026-12-14T12:00:00+09:00", [tokyoArea, kanagawaArea]),
  });
  // Back in the original scope the warning is active again: the
  // re-baseline stays silent and the invalidated old clear is
  // dropped, never delivered.
  const back = await b2Cycle(b2Restart(switched.nextState), sink, [heavyRain], "13", kanagawa);
  assert.deepEqual(back.events, []);
  assert.equal(back.pendingNotifications, 0);
  assert.deepEqual(delivered, []);
  // When it clears again under the restored scope, exactly that
  // new clear is delivered, once.
  const cleared = await b2Cycle(back.nextState, sink, [], "14", kanagawa);
  assert.deepEqual(cleared.events.map((e) => e.kind), ["warning-cleared"]);
  assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
  const again = await b2Cycle(cleared.nextState, sink, [], "15", kanagawa);
  assert.deepEqual(again.events, []);
  assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
});

test("B2: same-bulletin re-read after restart retries only the queued clear", async () => {
  {
    // Same source, same report time, coverage proven, no
    // contradiction: no new cleared event is created and the
    // queued clear alone is retried, even across a restart.
    const { sink, delivered, kanagawa, state } = await b2QueuedClear();
    const reread = await b2Cycle(b2Restart(state), sink, [], "11", kanagawa);
    assert.deepEqual(reread.events, []);
    assert.equal(reread.pendingNotifications, 0);
    assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
  }
  {
    // A scope-change cycle that happens to re-read that same
    // covering bulletin must not retry the clear: the re-baseline
    // invalidates it first, and returning to the original scope
    // on the same bulletin does not revive it.
    const { sink, delivered, kanagawa, state } = await b2QueuedClear();
    const switched = await b2Cycle(state, sink, [], "11", {
      area: "東京都",
      fetchWarnings: bulletinWarnings([], "2026-12-14T11:00:00+09:00", [tokyoArea, kanagawaArea]),
    });
    assert.equal(switched.configChanged, true);
    assert.equal(switched.pendingNotifications, 1);
    assert.equal(switched.nextState.pending[0].transition, undefined);
    const back = await b2Cycle(b2Restart(switched.nextState), sink, [], "11", kanagawa);
    assert.deepEqual(back.events, []);
    assert.equal(back.pendingNotifications, 1);
    assert.equal(back.nextState.pending[0].attempts, 1);
    assert.deepEqual(delivered, []);
  }
});

test("B2: pending issued superseded by a proven clear is dropped, clear delivered", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2Cycle(null, sink, [], "10");
  sink.down = true;
  const issued = await b2Cycle(base.nextState, sink, [heavyRain], "11");
  assert.equal(issued.pendingNotifications, 1);
  assert.equal(issued.nextState.pending[0].transition.direction, "issued");

  sink.down = false;
  const cleared = await b2Cycle(issued.nextState, sink, [], "12");
  // The stale 発表 never arrives after the warning has cleared;
  // only the 解除 is delivered.
  assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
  assert.equal(cleared.pendingNotifications, 0);
  assert.equal(cleared.droppedNotifications, 1);
});

test("B2: unknown current state holds pending clear, recovery delivers it", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2Cycle(null, sink, [heavyRain], "10");
  sink.down = true;
  const cleared = await b2Cycle(base.nextState, sink, [], "11");
  assert.equal(cleared.nextState.pending[0].attempts, 1);

  // Warnings fetch fails (partial cycle): the queued 解除 is held
  // -- not sent, not dropped, no attempt charged -- even though
  // the sink is back.
  sink.down = false;
  const logs = [];
  const unknown = await pollOnce({
    prev: cleared.nextState,
    sinks: [sink],
    fetchWarnings: failFetch(),
    fetchQuakes: okQuakes([quake1]),
    now: at("2026-12-14T12:05:00.000Z"),
    log: (line) => logs.push(line),
  });
  assert.equal(unknown.status, "partial");
  assert.deepEqual(delivered, []);
  assert.equal(unknown.pendingNotifications, 1);
  assert.equal(unknown.nextState.pending[0].attempts, 1);
  assert.equal(unknown.droppedNotifications, 0);
  assert.match(logs.join("\n"), /held.*state unknown/);

  // Recovery with a covering all-clear bulletin: delivered once.
  const recovered = await b2Cycle(unknown.nextState, sink, [], "13");
  assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
  assert.equal(recovered.pendingNotifications, 0);
});

test("B2: legacy pending clear without generation is held, active proof drops it", async () => {
  const [clearEvent] = diffState(
    snapshotState([heavyRain], []),
    [],
    [],
    sources,
  );
  assert.equal(clearEvent.kind, "warning-cleared");
  const legacyEntry = {
    sink: "flaky",
    event: clearEvent,
    attempts: 1,
    firstFailedAt: "2026-12-14T11:00:00.000Z",
    lastError: "HTTP 500",
  };
  const prevWith = () => ({
    ...snapshotState([], []),
    pending: [legacyEntry],
  });
  // Legacy state still parses (no transition field).
  assert.equal(parseState(serializeState(prevWith())).ok, true);

  // Even with a proven all-clear, a legacy clear's generation is
  // unproven (it may predate a re-issue whose newer clear already
  // delivered): held until the staleness bound, never delivered.
  const { sink, delivered } = b2Sink();
  const logs = [];
  const held = await pollOnce({
    prev: prevWith(),
    sinks: [sink],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-14T12:00:00.000Z"),
    log: (line) => logs.push(line),
  });
  assert.deepEqual(delivered, []);
  assert.equal(held.pendingNotifications, 1);
  assert.equal(held.nextState.pending[0].attempts, 1);
  assert.equal(held.droppedNotifications, 0);
  assert.match(logs.join("\n"), /held.*generation unproven/);

  // Proven active again: dropped as superseded; only the fresh
  // 発表 event is delivered, the legacy 解除 never is.
  const active = await pollOnce({
    prev: prevWith(),
    sinks: [sink],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-14T12:00:00.000Z"),
    log: () => {},
  });
  assert.deepEqual(delivered, ["警報・注意報: 神奈川県: 大雨警報"]);
  assert.equal(active.pendingNotifications, 0);
  assert.equal(active.droppedNotifications, 1);

  // Malformed / event-inconsistent transition identity is corrupt
  // state, fail-closed; a consistent one parses.
  const malformed = (pending) =>
    parseState(
      JSON.stringify({
        ...snapshotState([], []),
        warningTransitionSeq: 1,
        pending,
      }),
    ).ok;
  const identity = {
    source: "warnings",
    key: "140000|03",
    direction: "issued",
    generation: 1,
    kindName: "大雨警報",
    kindCode: "03",
    areaName: "神奈川県",
    areaCode: "140000",
  };
  assert.equal(malformed([pendingEntry({ transition: identity })]), true);
  // A transition without the state sequence that assigned it (or
  // ahead of it) is inconsistent state, fail-closed.
  assert.equal(
    parseState(
      JSON.stringify({
        ...snapshotState([], []),
        pending: [pendingEntry({ transition: identity })],
      }),
    ).ok,
    false,
  );
  assert.equal(
    malformed([
      pendingEntry({ transition: { ...identity, generation: 2 } }),
    ]),
    false,
  );
  assert.equal(
    malformed([pendingEntry({ transition: { ...identity, generation: 0 } })]),
    false,
  );
  assert.equal(
    malformed([
      pendingEntry({ transition: { ...identity, direction: "cleared" } }),
    ]),
    false,
  );
  assert.equal(
    malformed([pendingEntry({ transition: { ...identity, key: "130000|03" } })]),
    false,
  );
  assert.equal(
    malformed([
      pendingEntry({ transition: { ...identity, areaCode: "130000" } }),
    ]),
    false,
  );
});

test("B2: persisted pending clears are invalidated only for the reissued warning", async () => {
  const { sink, delivered } = b2Sink();
  const initial = await b2Cycle(null, sink, [heavyRain, strongWind], "10");
  sink.down = true;
  const queued = await b2Cycle(initial.nextState, sink, [], "11");
  assert.equal(queued.pendingNotifications, 2);
  const saved = parseState(serializeState(queued.nextState));
  assert.equal(saved.ok, true);

  sink.down = false;
  const recovered = await b2Cycle(saved.data, sink, [heavyRain], "12");
  assert.equal(recovered.droppedNotificationsByReason.superseded, 1);
  assert.equal(recovered.droppedNotifications, 1);
  assert.equal(recovered.pendingNotifications, 0);
  assert.equal(delivered.length, 2);
  assert.equal(delivered.filter((title) => title === "解除: 神奈川県: 強風注意報").length, 1);
  assert.equal(delivered.filter((title) => !title.startsWith("解除") && title.includes("大雨警報")).length, 1);

  const deliveredOnce = [...delivered];
  const afterRestart = parseState(serializeState(recovered.nextState));
  assert.equal(afterRestart.ok, true);
  assert.equal((await b2Cycle(afterRestart.data, sink, [heavyRain], "13")).pendingNotifications, 0);
  assert.deepEqual(delivered, deliveredOnce);
});

// B2 slice 4: superseded pending tsunami transitions expire, and a
// queued tsunami 解除 is held while the current state is unknown.
// Tsunami is one nationwide stream, so every newer generation
// supersedes every older queued entry.
const b2TsunamiAt = (hour) => `2026-12-15T${hour}:03:00+09:00`;
const b2TsunamiActive = (hour) =>
  tsunamiData({
    bulletin: { ...tsunamiData().bulletin, reportDateTime: b2TsunamiAt(hour) },
  });
const b2TsunamiCleared = (hour) =>
  tsunamiData({
    state: "cleared",
    bulletin: {
      ...tsunamiData().bulletin,
      reportDateTime: b2TsunamiAt(hour),
      items: [
        tsunamiItem({
          kindName: "警報解除",
          kindCode: "50",
          grade: "cleared",
          firstHeight: undefined,
          maxHeight: undefined,
        }),
      ],
    },
  });
const b2TsunamiForecast = (hour) =>
  tsunamiData({
    state: "forecast-only",
    bulletin: {
      ...tsunamiData().bulletin,
      reportDateTime: b2TsunamiAt(hour),
      items: [
        tsunamiItem({
          kindName: "津波予報（若干の海面変動）",
          kindCode: "73",
          grade: "forecast",
          firstHeight: undefined,
          maxHeight: { valueMeters: 0.2, description: "０．２ｍ未満" },
        }),
      ],
    },
  });
const b2TsunamiCycle = (prev, sink, data, hour, over = {}) =>
  pollOnce({
    prev,
    sinks: [sink],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    fetchTsunami: typeof data === "function" ? data : okTsunami(data),
    now: at(`2026-12-15T${hour}:05:00.000Z`),
    log: () => {},
    ...over,
  });

test("B2 tsunami: clear fails twice, re-issue succeeds, stale clear never delivered after restart", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TsunamiCycle(null, sink, b2TsunamiActive("10"), "01");
  assert.deepEqual(delivered, []);

  // 解除 fails twice: queued with transition identity + generation.
  sink.down = true;
  const cleared = await b2TsunamiCycle(
    base.nextState, sink, b2TsunamiCleared("11"), "02",
  );
  assert.deepEqual(cleared.events.map((e) => e.kind), ["tsunami"]);
  assert.equal(cleared.pendingNotifications, 1);
  assert.equal(cleared.nextState.pending[0].attempts, 1);
  assert.equal(cleared.nextState.pending[0].transition.source, "tsunami");
  assert.equal(cleared.nextState.pending[0].transition.key, "tsunami");
  assert.equal(cleared.nextState.pending[0].transition.direction, "cleared");
  assert.equal(cleared.nextState.pending[0].transition.state, "cleared");
  assert.equal(cleared.nextState.pending[0].transition.prevState, "active");
  assert.ok(cleared.nextState.pending[0].transition.generation >= 1);
  assert.equal(
    cleared.nextState.tsunamiTransitionSeq,
    cleared.nextState.pending[0].transition.generation,
  );
  const retry = await b2TsunamiCycle(
    cleared.nextState, sink, b2TsunamiCleared("11"), "03",
  );
  assert.equal(retry.pendingNotifications, 1);
  assert.equal(retry.nextState.pending[0].attempts, 2);
  assert.deepEqual(delivered, []);

  // Re-issue succeeds: the stale clear expires before any retry,
  // so only the re-issue is delivered, exactly once.
  sink.down = false;
  const logs = [];
  const reissued = await b2TsunamiCycle(
    retry.nextState, sink, b2TsunamiActive("12"), "04",
    { log: (line) => logs.push(line) },
  );
  assert.deepEqual(reissued.events.map((e) => e.kind), ["tsunami"]);
  assert.deepEqual(delivered, ["津波警報: 宮城県"]);
  assert.equal(reissued.pendingNotifications, 0);
  assert.equal(reissued.nextState.pending, undefined);
  assert.equal(reissued.droppedNotifications, 1);
  assert.equal(reissued.droppedNotificationsByReason.superseded, 1);
  assert.equal(droppedReasonSum(reissued), reissued.droppedNotifications);
  assert.match(logs.join("\n"), /dropping superseded pending notification/);

  // Restart from the persisted state: the old clear stays gone.
  const restored = parseState(serializeState(reissued.nextState));
  assert.equal(restored.ok, true);
  const after = await b2TsunamiCycle(
    restored.data, sink, b2TsunamiActive("12"), "05",
  );
  assert.deepEqual(after.events, []);
  assert.deepEqual(delivered, ["津波警報: 宮城県"]);
  assert.equal(after.pendingNotifications, 0);
});

test("B2 tsunami: normal pending clear retry delivers exactly once", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TsunamiCycle(null, sink, b2TsunamiActive("10"), "01");
  sink.down = true;
  const cleared = await b2TsunamiCycle(
    base.nextState, sink, b2TsunamiCleared("11"), "02",
  );
  assert.equal(cleared.pendingNotifications, 1);

  // Same cleared bulletin still in force: retry delivers once.
  sink.down = false;
  const retried = await b2TsunamiCycle(
    cleared.nextState, sink, b2TsunamiCleared("11"), "03",
  );
  assert.deepEqual(delivered, ["解除: 津波警報・注意報（宮城県）"]);
  assert.equal(retried.pendingNotifications, 0);
  assert.equal(retried.droppedNotifications, 0);

  // No duplicate on later cycles, including after a restart.
  const restored = parseState(serializeState(retried.nextState));
  assert.equal(restored.ok, true);
  const again = await b2TsunamiCycle(
    restored.data, sink, b2TsunamiCleared("11"), "04",
  );
  assert.deepEqual(delivered, ["解除: 津波警報・注意報（宮城県）"]);
  assert.equal(again.pendingNotifications, 0);
});

test("B2 tsunami: unknown current state holds pending clear, recovery delivers it", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TsunamiCycle(null, sink, b2TsunamiActive("10"), "01");
  sink.down = true;
  const cleared = await b2TsunamiCycle(
    base.nextState, sink, b2TsunamiCleared("11"), "02",
  );
  assert.equal(cleared.nextState.pending[0].attempts, 1);

  // Tsunami fetch fails: the queued 解除 is held -- not sent, not
  // dropped, no attempt charged -- even though the sink is back.
  sink.down = false;
  const logs = [];
  const unknown = await b2TsunamiCycle(
    cleared.nextState, sink, failFetch(), "03",
    { log: (line) => logs.push(line) },
  );
  assert.equal(unknown.status, "partial");
  assert.deepEqual(delivered, []);
  assert.equal(unknown.pendingNotifications, 1);
  assert.equal(unknown.nextState.pending[0].attempts, 1);
  assert.equal(unknown.droppedNotifications, 0);
  assert.match(logs.join("\n"), /held.*state unknown/);

  // No bulletin in the feed is also unknown, never an all-clear
  // proof: still held, still no attempt charged.
  const gone = await b2TsunamiCycle(
    unknown.nextState, sink, noTsunamiData, "04",
  );
  assert.deepEqual(delivered, []);
  assert.equal(gone.pendingNotifications, 1);
  assert.equal(gone.nextState.pending[0].attempts, 1);

  // Recovery with the same cleared bulletin: delivered once.
  const recovered = await b2TsunamiCycle(
    gone.nextState, sink, b2TsunamiCleared("11"), "05",
  );
  assert.deepEqual(delivered, ["解除: 津波警報・注意報（宮城県）"]);
  assert.equal(recovered.pendingNotifications, 0);
});

test("B2 tsunami: pending forecast downgrade is superseded by a re-issue", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TsunamiCycle(null, sink, b2TsunamiActive("10"), "01");
  sink.down = true;
  const forecast = await b2TsunamiCycle(
    base.nextState, sink, b2TsunamiForecast("11"), "02",
  );
  assert.equal(forecast.pendingNotifications, 1);
  // 警報・注意報から津波予報への切り替え asserts warnings ended:
  // it carries the cleared direction.
  assert.equal(forecast.nextState.pending[0].transition.direction, "cleared");
  assert.equal(forecast.nextState.pending[0].transition.state, "forecast-only");

  sink.down = false;
  const reissued = await b2TsunamiCycle(
    forecast.nextState, sink, b2TsunamiActive("12"), "03",
  );
  assert.deepEqual(delivered, ["津波警報: 宮城県"]);
  assert.equal(reissued.pendingNotifications, 0);
  assert.equal(reissued.droppedNotificationsByReason.superseded, 1);
});

// B2 slice 6: a mixed tsunami transition (one area escalated,
// another partially cleared) is an "issued" event whose wording
// asserts a partial all-clear. Queued undelivered, it is held
// while the current state is unknown -- like a cleared entry --
// so a stale partial clear is never re-sent after a possible
// re-issuance; the same bulletin still in force delivers it once.
const b2TsunamiMixedBase = (hour) =>
  tsunamiData({
    bulletin: {
      ...tsunamiData().bulletin,
      reportDateTime: b2TsunamiAt(hour),
      items: [
        tsunamiItem(),
        tsunamiItem({
          areaName: "岩手県", areaCode: "211",
          kindName: "津波注意報", kindCode: "62", grade: "advisory",
        }),
      ],
    },
  });
const b2TsunamiMixed = (hour) =>
  tsunamiData({
    bulletin: {
      ...tsunamiData().bulletin,
      reportDateTime: b2TsunamiAt(hour),
      items: [
        tsunamiItem({
          kindName: "大津波警報", kindCode: "52", grade: "major-warning",
        }),
        tsunamiItem({
          areaName: "岩手県", areaCode: "211",
          kindName: "警報解除", kindCode: "50", grade: "cleared",
          firstHeight: undefined, maxHeight: undefined,
        }),
      ],
    },
  });


const stampedTsunami = (data) => async () => ({
  ok: true, data, source: { ...tsunamiSource, publishedAt: data.bulletin?.reportDateTime },
});
test("Q-09: malformed tsunami display text isolates the source and conservatively holds stale clear", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-tsunami-text-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const { sink, delivered } = b2Sink();
  const initial = await b2TsunamiCycle(null, sink, b2TsunamiActive("10"), "01", {
    fetchQuakes: okQuakes([quake1]),
  });
  const bad = b2TsunamiActive("11");
  bad.bulletin.headlineText = "津波警報\u0000";
  const preview = await b2TsunamiCycle(initial.nextState, sink, stampedTsunami(bad), "03", {
    dryRun: true, fetchQuakes: okQuakes([quake2, quake1]),
  });
  assert.equal(preview.nextState, initial.nextState);
  assert.deepEqual(preview.failedSources, ["tsunami"]);
  assert.deepEqual(preview.events.map((event) => event.kind), ["quake-new"]);
  assert.deepEqual(delivered, []);
  const rejected = await b2TsunamiCycle(initial.nextState, sink, stampedTsunami(bad), "03", {
    fetchQuakes: okQuakes([quake2, quake1]),
  });
  assert.deepEqual(rejected.failedSources, ["tsunami"]);
  assert.deepEqual(rejected.nextState.tsunami, initial.nextState.tsunami);
  assert.equal(rejected.nextState.tsunamiUnknownOrderObservedAt, "2026-12-15T03:05:00.000Z");
  assert.equal((await saveStateFile(path, rejected.nextState)).ok, true);
  const restored = await loadStateFile(path);
  assert.equal(restored.ok, true);
  const olderClear = await b2TsunamiCycle(restored.data, sink, stampedTsunami(b2TsunamiCleared("11")), "04", {
    fetchQuakes: okQuakes([quake2, quake1]),
  });
  assert.equal(olderClear.tsunamiState, undefined);
  assert.deepEqual(olderClear.events, []);
  const good = b2TsunamiCleared("13");
  good.bulletin.headlineText = "解除しました\r\n\t補足";
  const accepted = await b2TsunamiCycle(olderClear.nextState, sink, stampedTsunami(good), "06", {
    fetchQuakes: okQuakes([quake2, quake1]),
  });
  assert.deepEqual(accepted.failedSources, []);
  assert.equal(accepted.nextState.tsunamiUnknownOrderObservedAt, undefined);
  assert.equal(accepted.tsunamiState, "cleared");
  assert.deepEqual(accepted.events.map((event) => event.kind), ["tsunami"]);
  assert.match(accepted.events[0].title, /解除: 津波警報・注意報/);
  assert.match(accepted.events[0].body, /解除しました\r\n\t補足/);
  assert.equal((await saveStateFile(path, accepted.nextState)).ok, true);
});

test("Q-09: unreadable operational tsunami names fence a stale clearance across restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-tsunami-names-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const { sink, delivered } = b2Sink();
  const initial = await b2TsunamiCycle(null, sink, b2TsunamiActive("10"), "01");
  const xml = await readFile(new URL(
    "../../core/test/fixtures/tsunami-vtse41-20250730-warning.xml", import.meta.url,
  ), "utf8");
  const malformed = xml.replace("<Name>宮城県</Name>", "<Name>宮城&#9;県</Name>");
  assert.notEqual(malformed, xml);
  const feedUrl = "https://example.invalid/eqvol_l.xml";
  const bulletinUrl = "https://example.invalid/20250730235400_0_VTSE41_010000.xml";
  const fetched = await getTsunami({
    feedUrl,
    fetchFn: async (url) => {
      if (url === feedUrl) return new Response(
        '<feed><entry><title>津波警報・注意報・予報</title>' +
        '<updated>2025-07-30T23:54:00Z</updated><link href="' + bulletinUrl + '"/></entry></feed>',
      );
      assert.equal(url, bulletinUrl);
      return new Response(malformed);
    },
  });
  assert.equal(fetched.error?.code, "tsunami-identity-unverified");
  const rejected = await b2TsunamiCycle(initial.nextState, sink, async () => fetched, "03");
  assert.deepEqual(rejected.failedSources, ["tsunami"]);
  assert.equal(rejected.nextState.tsunamiUnknownOrderObservedAt, "2026-12-15T03:05:00.000Z");
  assert.equal((await saveStateFile(path, rejected.nextState)).ok, true);
  const restored = await loadStateFile(path);
  assert.equal(restored.ok, true);
  const olderClear = await b2TsunamiCycle(restored.data, sink, stampedTsunami(b2TsunamiCleared("11")), "04");
  assert.equal(olderClear.tsunamiState, undefined);
  assert.deepEqual(olderClear.events, []);
  assert.deepEqual(delivered, []);
});

test("Q-09: previously well-shaped tsunami attribution can hold an older clear without being exposed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-tsunami-attribution-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const { sink, delivered } = b2Sink();
  const initial = await b2TsunamiCycle(null, sink, stampedTsunami(b2TsunamiActive("10")), "01");
  const newer = await stampedTsunami(b2TsunamiActive("12"))();
  const malformedName = "信頼できない出典\u0000";
  const rejected = await b2TsunamiCycle(initial.nextState, sink,
    async () => ({ ...newer, source: { ...newer.source, name: malformedName } }), "03");
  assert.deepEqual(rejected.failedSources, ["tsunami"]);
  assert.equal(rejected.nextState.tsunamiUnknownOrderObservedAt, "2026-12-15T03:05:00.000Z");
  assert.deepEqual(rejected.nextState.tsunami, initial.nextState.tsunami);
  assert.doesNotMatch(JSON.stringify(rejected), /信頼できない出典/);
  assert.equal((await saveStateFile(path, rejected.nextState)).ok, true);
  const restored = await loadStateFile(path);
  assert.equal(restored.ok, true);
  const olderClear = await b2TsunamiCycle(restored.data, sink, stampedTsunami(b2TsunamiCleared("11")), "04");
  assert.equal(olderClear.tsunamiState, undefined);
  assert.deepEqual(delivered, []);

  const invalidShape = await b2TsunamiCycle(initial.nextState, sink,
    async () => ({ ...newer, source: { ...newer.source, name: malformedName, retrievedAt: "not a date" } }), "03");
  assert.deepEqual(invalidShape.failedSources, ["tsunami"]);
  assert.equal(invalidShape.nextState.tsunamiUnknownOrderObservedAt, undefined);
});

test("Q-01: rejected tsunami bulletin survives restart and stops replay of a pending clear", async () => {
  const { sink, delivered } = b2Sink();
  const initial = await b2TsunamiCycle(null, sink, b2TsunamiActive("10"), "01");
  sink.down = true;
  const clear = await b2TsunamiCycle(initial.nextState, sink, b2TsunamiCleared("11"), "02");
  assert.equal(clear.nextState.pending[0].attempts, 1);
  sink.down = false;
  const seen = "2026-12-15T03:05:00.000Z";
  const failure = unusedOperationalHead("tsunami");
  const preview = await b2TsunamiCycle(clear.nextState, sink, failure, "03", {dryRun: true});
  assert.equal(preview.nextState, clear.nextState);
  const rejected = await b2TsunamiCycle(clear.nextState, sink, failure, "03", {
    fetchWarnings: failFetch(), fetchQuakes: failFetch(), fetchTyphoons: failFetch(),
    fetchShortHeavyRain: undefined, fetchVolcano: undefined,
  });
  assert.equal(rejected.status, "fetch-failed");
  assert.equal(rejected.nextState.tsunamiUnknownOrderObservedAt, seen);
  const restored = b2Restart(rejected.nextState);
  const window = await b2TsunamiCycle(restored, sink, noTsunamiData, "04");
  assert.equal(window.nextState.tsunamiUnknownOrderObservedAt, seen);
  const replay = await b2TsunamiCycle(window.nextState, sink, b2TsunamiCleared("11"), "05");
  assert.equal(replay.tsunamiState, undefined);
  assert.equal(replay.nextState.pending[0].attempts, 1);
  assert.deepEqual(delivered, []);
  const after = await b2TsunamiCycle(replay.nextState, sink, stampedTsunami(b2TsunamiActive("13")), "06");
  assert.equal(after.nextState.tsunamiUnknownOrderObservedAt, undefined);
  assert.equal(after.pendingNotifications, 0);
  assert.deepEqual(delivered, ["津波警報: 宮城県"]);
  assert.equal(parseState(JSON.stringify({
    ...after.nextState, tsunamiUnknownOrderObservedAt: "not a timestamp",
  })).ok, false);
});

test("Q-01: an older clearance published during fetching is still pre-observation", async () => {
  const { sink, delivered } = b2Sink();
  const initial = await b2TsunamiCycle(null, sink, b2TsunamiActive("10"), "01", {
    fetchWarnings: bulletinWarnings([heavyRain], "2026-12-15T10:00:00+09:00", [kanagawaArea]),
  });
  const start = "2026-12-15T03:00:00.000Z";
  const finish = "2026-12-15T03:00:30.000Z";
  let timeReads = 0;
  const rejected = await b2TsunamiCycle(initial.nextState, sink, unusedOperationalHead("tsunami"), "03", {
    fetchWarnings: unusedOperationalHead("warnings"),
    now: () => new Date(timeReads++ === 0 ? start : finish),
  });
  assert.equal(rejected.nextState.warningsUnknownOrderObservedAt, finish);
  assert.equal(rejected.nextState.tsunamiUnknownOrderObservedAt, finish);
  const between = "2026-12-15T12:00:15+09:00";
  const oldClear = b2TsunamiCleared("12");
  oldClear.bulletin.reportDateTime = between;
  const replay = await b2TsunamiCycle(b2Restart(rejected.nextState), sink, oldClear, "04", {
    fetchWarnings: bulletinWarnings([], between, [kanagawaArea]),
  });
  assert.deepEqual(delivered, []);
  assert.equal(replay.nextState.tsunami.state, "active");
  assert.ok(Object.values(replay.nextState.warnings).some((w) => w.kindName === heavyRain.kindName));
});

test("Q-01: warning-only tsunami updates still deliver, but old mixed downgrades do not", async () => {
  const { sink, delivered } = b2Sink();
  const initial = await b2TsunamiCycle(null, sink, b2TsunamiMixedBase("10"), "01");
  const rejected = await b2TsunamiCycle(initial.nextState, sink, unusedOperationalHead("tsunami"), "03");
  const oldMixed = await b2TsunamiCycle(b2Restart(rejected.nextState), sink, b2TsunamiMixed("11"), "04");
  assert.deepEqual(oldMixed.events, []);
  assert.deepEqual(oldMixed.nextState.tsunami, initial.nextState.tsunami);
  const activeOnly = b2TsunamiMixedBase("12");
  activeOnly.bulletin.headlineText = "未確認の見出し";
  activeOnly.bulletin.items[0] = tsunamiItem({
    kindName: "大津波警報", kindCode: "52", grade: "major-warning",
  });
  const active = await b2TsunamiCycle(oldMixed.nextState, sink, activeOnly, "05");
  assert.equal(active.events.length, 1);
  assert.equal(active.nextState.tsunamiUnknownOrderObservedAt, rejected.nextState.tsunamiUnknownOrderObservedAt);
  assert.equal(delivered.length, 1);
  assert.doesNotMatch(active.events[0].body, /引き下げ・一部解除: |未確認の見出し/);
  const wrongAttribution = await b2TsunamiCycle(active.nextState, sink, b2TsunamiMixed("13"), "06");
  assert.deepEqual(wrongAttribution.events, []);
  assert.equal(wrongAttribution.nextState.tsunamiUnknownOrderObservedAt,
    rejected.nextState.tsunamiUnknownOrderObservedAt);
  const valid = await b2TsunamiCycle(wrongAttribution.nextState, sink, stampedTsunami(b2TsunamiMixed("13")), "06");
  assert.equal(valid.nextState.tsunamiUnknownOrderObservedAt, undefined);
  assert.match(valid.events[0].body, /引き下げ・一部解除: 岩手県/);
});

test("Q-01: pending positive tsunami notice with an old headline stays held on ordering uncertainty", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TsunamiCycle(null, sink, noTsunamiData, "01");
  const positive = b2TsunamiActive("11");
  positive.bulletin.headlineText = "一部で解除";
  sink.down = true;
  const queued = await b2TsunamiCycle(base.nextState, sink, positive, "02");
  assert.match(queued.nextState.pending[0].event.body, /見出し: 一部で解除/);
  sink.down = false;
  const rejected = await b2TsunamiCycle(queued.nextState, sink, unusedOperationalHead("tsunami"), "03");
  const replay = await b2TsunamiCycle(b2Restart(rejected.nextState), sink, positive, "04");
  assert.deepEqual(delivered, []);
  assert.equal(replay.nextState.pending[0].attempts, 1);
});

test("Q-01: direct diff cannot bypass a persisted warning or tsunami clearance hold", () => {
  const prev = {
    ...snapshotState([heavyRain], [], new Date("2026-12-15T03:05:00.000Z")),
    warningsUnknownOrderObservedAt: "2026-12-15T03:05:00.000Z",
    tsunamiUnknownOrderObservedAt: "2026-12-15T03:05:00.000Z",
  };
  const output = diffState(prev, [], [], sources, {
    notifyInitial: true,
    tsunami: { data: b2TsunamiForecast("12"), source: tsunamiSource },
  });
  assert.deepEqual(output, []);
  const positive = b2TsunamiActive("12");
  positive.bulletin.headlineText = "未確認の見出し";
  const positiveOutput = diffState(prev, [strongWind], [], sources, {
    notifyInitial: true,
    tsunami: { data: positive, source: tsunamiSource },
  });
  assert.deepEqual(positiveOutput.map((e) => e.kind), ["warning-new", "tsunami"]);
  assert.doesNotMatch(positiveOutput[1].body, /未確認の見出し/);
});

test("B2 tsunami: mixed downgrade+escalation pending is held on unknown, delivered once on recovery", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TsunamiCycle(null, sink, b2TsunamiMixedBase("10"), "01");
  assert.deepEqual(delivered, []);

  sink.down = true;
  const mixed = await b2TsunamiCycle(
    base.nextState, sink, b2TsunamiMixed("11"), "02",
  );
  assert.equal(mixed.pendingNotifications, 1);
  assert.match(mixed.events[0].body, /引き下げ・一部解除: 岩手県/);
  const transition = mixed.nextState.pending[0].transition;
  assert.equal(transition.direction, "issued");
  assert.equal(transition.containsDowngrade, true);
  assert.equal(mixed.nextState.pending[0].attempts, 1);

  // Current state unknown (fetch failure, then no bulletin):
  // held like a clear -- not sent, not dropped, no attempt charged.
  sink.down = false;
  const unknown = await b2TsunamiCycle(
    mixed.nextState, sink, failFetch(), "03",
  );
  assert.deepEqual(delivered, []);
  assert.equal(unknown.pendingNotifications, 1);
  assert.equal(unknown.nextState.pending[0].attempts, 1);
  assert.equal(unknown.droppedNotifications, 0);
  const gone = await b2TsunamiCycle(
    unknown.nextState, sink, noTsunamiData, "04",
  );
  assert.deepEqual(delivered, []);
  assert.equal(gone.pendingNotifications, 1);
  assert.equal(gone.nextState.pending[0].attempts, 1);

  // The same mixed bulletin still in force: delivered exactly
  // once, and the persisted flag survives a restart round-trip.
  const restored = parseState(serializeState(gone.nextState));
  assert.equal(restored.ok, true);
  assert.equal(
    restored.data.pending[0].transition.containsDowngrade, true,
  );
  const recovered = await b2TsunamiCycle(
    restored.data, sink, b2TsunamiMixed("11"), "05",
  );
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /宮城県/);
  assert.equal(recovered.pendingNotifications, 0);
  const again = await b2TsunamiCycle(
    recovered.nextState, sink, b2TsunamiMixed("11"), "06",
  );
  assert.equal(delivered.length, 1);
  assert.equal(again.pendingNotifications, 0);

  // A malformed flag is corrupt state, fail-closed.
  const tampered = JSON.parse(serializeState(mixed.nextState));
  tampered.pending[0].transition.containsDowngrade = "yes";
  assert.equal(parseState(JSON.stringify(tampered)).ok, false);
});

test("B2 tsunami: preview split fields stay inert across a restart", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TsunamiCycle(null, sink, b2TsunamiMixedBase("10"), "01");
  sink.down = true;
  const mixed = await b2TsunamiCycle(
    base.nextState, sink, b2TsunamiMixed("11"), "02",
  );
  const preview = JSON.parse(serializeState(mixed.nextState));
  const original = preview.pending[0].event;
  preview.pending[0].issuedPartEvent = {
    ...original,
    key: original.key + "|issued-part",
    title: "【遅延再送・現在不明】大津波警報: 宮城県（発表部分のみ）",
    body: "元の発表部分のみ",
  };
  for (const deliveredFlag of [undefined, true]) {
    preview.pending[0].issuedPartDelivered = deliveredFlag;
    const loaded = parseState(JSON.stringify(preview));
    assert.equal(loaded.ok, true);
    sink.down = false;
    const unknown = await b2TsunamiCycle(loaded.data, sink, failFetch(), "03");
    assert.deepEqual(delivered, []);
    assert.equal(unknown.pendingNotifications, 1);
    assert.equal(unknown.nextState.pending[0].attempts, 1);
  }
});

test("B2 tsunami: pre-flag mixed pending recognised by wording; pure issuance still retries on unknown", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TsunamiCycle(null, sink, b2TsunamiMixedBase("10"), "01");
  sink.down = true;
  const mixed = await b2TsunamiCycle(
    base.nextState, sink, b2TsunamiMixed("11"), "02",
  );
  // Simulate an entry queued before containsDowngrade existed.
  const legacy = JSON.parse(serializeState(mixed.nextState));
  delete legacy.pending[0].transition.containsDowngrade;
  const restored = parseState(JSON.stringify(legacy));
  assert.equal(restored.ok, true);
  sink.down = false;
  const unknown = await b2TsunamiCycle(
    restored.data, sink, failFetch(), "03",
  );
  assert.deepEqual(delivered, []);
  assert.equal(unknown.pendingNotifications, 1);
  assert.equal(unknown.nextState.pending[0].attempts, 1);
  const recovered = await b2TsunamiCycle(
    unknown.nextState, sink, b2TsunamiMixed("11"), "04",
  );
  assert.equal(delivered.length, 1);
  assert.equal(recovered.pendingNotifications, 0);

  // A pure issuance (no downgrade component) keeps the
  // historical retry even while the current state is unknown.
  const pure = b2Sink();
  const empty = await b2TsunamiCycle(null, pure.sink, noTsunamiData, "05");
  pure.sink.down = true;
  const issued = await b2TsunamiCycle(
    empty.nextState, pure.sink, b2TsunamiActive("12"), "06",
  );
  assert.equal(issued.pendingNotifications, 1);
  assert.equal(
    issued.nextState.pending[0].transition.containsDowngrade, undefined,
  );
  pure.sink.down = false;
  const retried = await b2TsunamiCycle(
    issued.nextState, pure.sink, failFetch(), "07",
  );
  assert.deepEqual(pure.delivered, ["津波警報: 宮城県"]);
  assert.equal(retried.pendingNotifications, 0);
});

test("B3: restart reads a legacy correction but does not resend its pending notice", async () => {
  for (const withTransition of [true, false]) {
    const { sink, delivered } = b2Sink();
    const initial = await b2TsunamiCycle(null, sink, noTsunamiData, "01");
    sink.down = true;
    const queued = await b2TsunamiCycle(initial.nextState, sink, b2TsunamiActive("10"), "02");
    assert.equal(queued.pendingNotifications, 1);
    const legacy = JSON.parse(serializeState(queued.nextState));
    // Use the real canonical content key the old 訂正 writer would have saved.
    const canonicalKey = (infoType) => createHash("sha256").update(JSON.stringify([
      "active", infoType, ["20261209000100"], "", false, false,
      [["210", "宮城県", "51", "津波警報", "warning", "",
        "2026-12-09T00:20:00+09:00", "", "３ｍ", "", 3]],
    ])).digest("hex");
    assert.equal(legacy.tsunami.key, canonicalKey("発表"));
    const oldKey = canonicalKey("訂正");
    legacy.tsunami.infoType = "訂正";
    legacy.tsunami.key = oldKey;
    legacy.pending[0].event.key = "tsunami|" + oldKey;
    if (withTransition) legacy.pending[0].transition.snapshotKey = oldKey;
    else delete legacy.pending[0].transition;
    const restored = parseState(JSON.stringify(legacy));
    assert.equal(restored.ok, true);
    assert.equal(restored.data.tsunami.infoType, "訂正");
    sink.down = false;
    const unknown = await b2TsunamiCycle(restored.data, sink, failFetch(), "03");
    assert.deepEqual(delivered, []);
    assert.equal(unknown.pendingNotifications, 0);
    assert.equal(unknown.nextState.tsunami.infoType, "訂正");

    // A newer stale official bulletin can replace the stored snapshot:
    // the next failed poll must not lose the reason not to resend.
    const stale = { ...b2TsunamiActive("11"), stale: true };
    const replaced = await b2TsunamiCycle(restored.data, sink, stale, "03");
    assert.equal(replaced.pendingNotifications, 0);
    assert.equal(replaced.nextState.tsunami.infoType, "発表");
    const deliveredAfterStale = [...delivered];
    const stillUnknown = await b2TsunamiCycle(replaced.nextState, sink, failFetch(), "04");
    assert.equal(stillUnknown.pendingNotifications, 0);
    assert.deepEqual(delivered, deliveredAfterStale);

    // A fresh official issuance can still replace the snapshot on recovery.
    delivered.length = 0;
    const recovered = await b2TsunamiCycle(unknown.nextState, sink, b2TsunamiActive("11"), "04");
    assert.deepEqual(delivered, ["津波警報: 宮城県"]);
    assert.equal(recovered.pendingNotifications, 0);
    assert.equal(recovered.nextState.tsunami.infoType, "発表");
  }
});

test("B2 tsunami: pre-flag explicit clear in a row or omitted count is never retried on unknown", async () => {
  for (const scenario of ["clear-row", "clear-omitted", "none-row", "none-omitted"]) {
    const omitted = scenario.endsWith("-omitted");
    const none = scenario.startsWith("none-");
    const data = b2TsunamiMixed("11");
    if (omitted) {
      const stronger = data.bulletin.items[0];
      data.bulletin.items.unshift(...Array.from({ length: 25 }, (_, i) => ({
        ...stronger, areaName: `模擬予報区${i}`, areaCode: String(300 + i),
      })));
    } else {
      Object.assign(data.bulletin.items[1], { kindName: "津波注意報解除", kindCode: "60" });
    }
    if (none) Object.assign(data.bulletin.items.at(-1), { kindName: "津波なし", kindCode: "00", grade: "none" });
    for (const hasIdentity of [true, false]) {
      const { sink, delivered } = b2Sink();
      const base = await b2TsunamiCycle(null, sink, noTsunamiData, "01");
      sink.down = true;
      const mixed = await b2TsunamiCycle(base.nextState, sink, data, "02");
      assert.equal(mixed.pendingNotifications, 1);
      const entry = mixed.nextState.pending[0];
      assert.equal(entry.transition.containsDowngrade, true);
      assert.doesNotMatch(entry.event.body, /引き下げ・一部解除:|対象縮小:/);
      assert.match(entry.event.body, omitted
        ? (none ? /省略区分: 大津波警報 1件、津波なし 1件/ : /省略区分: 大津波警報 1件、解除 1件/)
        : (none ? /- 岩手県: 津波なし/ : /- 岩手県: 津波注意報解除/));
      const legacy = JSON.parse(serializeState(mixed.nextState));
      if (hasIdentity) delete legacy.pending[0].transition.containsDowngrade;
      else delete legacy.pending[0].transition;
      const restored = parseState(JSON.stringify(legacy));
      assert.equal(restored.ok, true);
      sink.down = false;
      const unknown = await b2TsunamiCycle(restored.data, sink, failFetch(), "03");
      assert.deepEqual(delivered, []);
      assert.equal(unknown.pendingNotifications, 1);
      assert.equal(unknown.nextState.pending[0].attempts, 1);
      if (hasIdentity) {
        const recovered = await b2TsunamiCycle(unknown.nextState, sink, data, "04");
        assert.equal(delivered.length, 1);
        assert.equal(recovered.pendingNotifications, 0);
      }
    }
  }
});

test("B2 tsunami: legacy pending clear without generation is held, active proof drops it", async () => {
  const { sink, delivered } = b2Sink();
  const base = await b2TsunamiCycle(null, sink, b2TsunamiActive("10"), "01");
  const legacyEntry = {
    sink: "flaky",
    event: {
      kind: "tsunami",
      key: "tsunami|legacy",
      title: "解除: 津波警報・注意報（宮城県）",
      body: "津波警報・注意報が解除されました。",
      source: tsunamiSource,
      urgency: "normal",
    },
    attempts: 1,
    firstFailedAt: "2026-12-15T02:00:00.000Z",
    lastError: "HTTP 500",
  };
  const prevWith = (entry = legacyEntry) => ({
    ...base.nextState,
    pending: [entry],
  });
  // A state whose snapshot already is the cleared bulletin, so a
  // re-poll generates no fresh event to confuse the assertions.
  const clearedBase = await tsunamiCycle(
    base.nextState, b2TsunamiCleared("11"),
  );
  const prevClearedWith = (entry = legacyEntry) => ({
    ...clearedBase.nextState,
    pending: [entry],
  });
  // Legacy state still parses (no transition field).
  assert.equal(parseState(serializeState(prevWith())).ok, true);

  // Even with a current all-clear, a legacy clear's generation is
  // unproven: held until the staleness bound, never delivered.
  const held = await b2TsunamiCycle(
    prevClearedWith(), sink, b2TsunamiCleared("11"), "03",
  );
  assert.deepEqual(delivered, []);
  assert.equal(held.pendingNotifications, 1);
  assert.equal(held.nextState.pending[0].attempts, 1);
  assert.equal(held.droppedNotifications, 0);

  // Proven active again: dropped as superseded, never delivered.
  const active = await b2TsunamiCycle(
    prevWith(), sink, b2TsunamiActive("10"), "03",
  );
  assert.deepEqual(delivered, []);
  assert.equal(active.pendingNotifications, 0);
  assert.equal(active.droppedNotifications, 1);
  assert.equal(active.droppedNotificationsByReason.superseded, 1);

  // A closing bracket inside a saved place must not turn a clear
  // into an unconditionally retried legacy issuance.
  for (const expiry of ["", "【期限切れ】"]) {
    const tagged = {
      ...legacyEntry,
      event: {
        ...legacyEntry.event,
        places: ["会社[南] 本社"],
        title: "[会社[南] 本社] " + expiry + legacyEntry.event.title,
      },
    };
    const unknown = await b2TsunamiCycle(
      prevClearedWith(tagged), sink, failFetch(), "03",
    );
    assert.equal(unknown.pendingNotifications, 1);
    assert.equal(unknown.nextState.pending[0].attempts, 1);
    const reissued = await b2TsunamiCycle(
      prevWith(tagged), sink, b2TsunamiActive("10"), "03",
    );
    assert.deepEqual(delivered, []);
    assert.equal(reissued.droppedNotificationsByReason.superseded, 1);
  }

  // A legacy issued entry keeps the historical retry.
  const issued = await b2TsunamiCycle(
    prevClearedWith({
      ...legacyEntry,
      event: { ...legacyEntry.event, title: "津波警報: 宮城県" },
    }),
    sink,
    b2TsunamiCleared("11"),
    "03",
  );
  assert.deepEqual(delivered, ["津波警報: 宮城県"]);
  assert.equal(issued.pendingNotifications, 0);

  // Malformed / event-inconsistent tsunami transition identity is
  // corrupt state, fail-closed; a consistent one parses.
  sink.down = true;
  const queued = await b2TsunamiCycle(
    base.nextState, sink, b2TsunamiCleared("11"), "02",
  );
  const good = queued.nextState;
  assert.equal(parseState(serializeState(good)).ok, true);
  sink.down = false;
  delivered.length = 0;
  const stale = await b2TsunamiCycle(
    good, sink, { ...b2TsunamiCleared("11"), stale: true }, "03",
  );
  assert.deepEqual(delivered, []);
  assert.equal(stale.nextState.pending[0].attempts, good.pending[0].attempts);
  const withTransition = (over, stateOver = {}) =>
    parseState(
      JSON.stringify({
        ...good,
        ...stateOver,
        pending: [
          {
            ...good.pending[0],
            transition: { ...good.pending[0].transition, ...over },
          },
        ],
      }),
    ).ok;
  // Generation ahead of (or without) the state sequence.
  assert.equal(withTransition({ generation: 99 }), false);
  assert.equal(
    withTransition({}, { tsunamiTransitionSeq: undefined }),
    false,
  );
  // Direction inconsistent with the asserted bulletin state.
  assert.equal(withTransition({ direction: "issued" }), false);
  assert.equal(withTransition({ state: "active", direction: "issued" }), false);
  const pending = good.pending[0];
  assert.equal(parseState(serializeState({
    ...good,
    pending: [{
      ...pending,
      event: { ...pending.event, places: [{ toString: null }] },
    }],
  })).ok, false);
  // Snapshot key not tied to the event key.
  assert.equal(withTransition({ snapshotKey: "0".repeat(64) }), false);
  // Stream key must be the constant.
  assert.equal(withTransition({ key: "tsunami|other" }), false);
});

// B4 slice 7: resident watch / notification bulletin age and
// municipality-level partiality. A notice or cycle summary from
// an old or municipality-less bulletin must never read as a
// current all-clear.
test("B4 slice 7: warning notification carries bulletin age, future/missing report is freshness unknown", () => {
  // warnSource: reported 2026-12-09T00:00+09:00, retrieved
  // 2026-12-09T00:00Z -- exactly 9 hours old at retrieval.
  const [event] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
  });
  const message = formatEventMessage(event);
  assert.match(message, /電文の古さ: 発表（2026-12-09T00:00:00\+09:00）から取得まで約9時間/);
  assert.match(message, /有効期限は判定していません/);
  // No municipality-unknown asserted when the caller did not say so.
  assert.doesNotMatch(message, /市町村単位の警報・注意報は不明/);

  // Report time after retrieval (clock skew): freshness unknown,
  // never a negative age.
  const future = {
    ...event,
    source: { ...warnSource, publishedAt: "2026-12-10T00:00:00+09:00" },
  };
  assert.match(formatEventMessage(future), /発表時刻.*未来です.*鮮度は不明/);
  assert.doesNotMatch(formatEventMessage(future), /約-/);

  // No report time at all: age unknown, not zero/fresh.
  const { publishedAt: _drop, ...noReportSource } = warnSource;
  const noReport = { ...event, source: noReportSource };
  assert.match(formatEventMessage(noReport), /発表時刻が不明なため、古さ（鮮度）は不明/);

  // Localized age lines follow the event locale.
  const [en] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
    lang: "en",
  });
  assert.match(formatEventMessage(en), /Bulletin age at retrieval: about 9h/);
  const [easy] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
    lang: "easy",
  });
  assert.match(formatEventMessage(easy), /発表から取得まで約9時間たっています/);
  assert.match(formatEventMessage(easy), /いつまで有効かは判定しません/);
  for (const [localized, caveat] of [
    [event, /有効期限は判定していません/],
    [easy, /いつまで有効かは判定しません/],
    [en, /does not determine when individual warnings expire/],
  ]) {
    for (const source of [future.source, noReport.source]) {
      assert.match(formatEventMessage({ ...localized, source }), caveat);
    }
  }
});

test("B4 slice 7: municipality-unknown rides the event into every sink incl. macOS body", async () => {
  const reason = "集約通報に市町村等ブロックがありません";
  const [event] = diffState(null, [heavyRain], [], sources, {
    notifyInitial: true,
    warningsMunicipalityUnknown: reason,
  });
  assert.equal(event.municipalityUnknown, reason);
  const message = formatEventMessage(event);
  assert.match(message, /市町村単位の警報・注意報は不明です（集約通報に市町村等ブロックがありません）/);
  assert.match(message, /予報区単位の結果で代用していません/);
  assert.match(message, /警報・注意報がないことを意味しません/);

  // macOS body is no longer body+disclaimer only: it carries the
  // same tail (times, source, age, municipality-unknown).
  const calls = [];
  const sink = createMacOsSink(async (command, args) => {
    calls.push({ command, args });
    return { code: 0, stderr: "" };
  });
  assert.equal((await sink.send(event)).ok, true);
  assert.equal(calls[0].args[2], event.title);
  assert.match(calls[0].args[3], /大雨警報/);
  assert.match(calls[0].args[3], /出典: 気象庁/);
  assert.match(calls[0].args[3], /取得時刻: 2026-12-09T00:00:00\.000Z/);
  assert.match(calls[0].args[3], /電文の古さ: .*約9時間/);
  assert.match(calls[0].args[3], /市町村単位の警報・注意報は不明/);
  assert.match(calls[0].args[3], /^市町村単位は不明です。/);
  assert.match(calls[0].args[3], /公式の緊急速報の代替ではありません/);
  // Still argv-only, never interpolated into the script.
  assert.doesNotMatch(calls[0].args[1], /大雨警報/);

  // Malformed municipalityUnknown fails closed everywhere.
  assert.throws(
    () => formatEventMessage({ ...event, municipalityUnknown: "" }),
    TypeError,
  );
  assert.throws(
    () => formatEventMessage({ ...event, municipalityUnknown: "x\ny" }),
    TypeError,
  );
  const [quake] = diffState(null, [], [quake1], sources, {
    notifyInitial: true,
  });
  assert.throws(
    () => formatEventMessage({ ...quake, municipalityUnknown: reason }),
    TypeError,
  );
  assert.throws(
    () =>
      diffState(null, [heavyRain], [], sources, {
        notifyInitial: true,
        warningsMunicipalityUnknown: " ",
      }),
    TypeError,
  );
  const badMac = createMacOsSink(async () => ({ code: 0, stderr: "" }));
  assert.equal(
    (await badMac.send({ ...event, municipalityUnknown: "" })).ok,
    false,
  );

  assert.throws(() => formatEventMessage({ ...event, municipalityUnknown: "x".repeat(201) }), TypeError);
  const [cleared] = diffState(snapshotState([heavyRain], []), [], [], sources);
  for (const [locale, expected] of [
    ["ja", /元の警報・注意報の発表時刻: 2026-12-09T00:00:00/],
    ["easy", /もとの警報・注意報を出した時刻: 2026-12-09T00:00:00/],
    ["en", /Original warning\/advisory announcement: 2026-12-09T00:00:00/],
  ]) {
    assert.match(formatEventMessage({ ...cleared, locale }), expected);
  }

  // Pending round-trip keeps the note; corrupt values reject.
  const pendingState = {
    ...snapshotState([heavyRain], []),
    pending: [
      {
        sink: "macos",
        attempts: 1,
        firstFailedAt: "2026-12-09T00:01:00.000Z",
        lastError: "boom",
        event,
      },
    ],
  };
  const parsed = parseState(serializeState(pendingState));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.pending[0].event.municipalityUnknown, reason);
  for (const bad of ["", "x\ny", 42]) {
    const corrupt = {
      ...pendingState,
      pending: [
        {
          ...pendingState.pending[0],
          event: { ...event, municipalityUnknown: bad },
        },
      ],
    };
    assert.equal(parseState(serializeState(corrupt)).ok, false);
  }
});

test("B4 slice 7: pollOnce stamps municipality-unknown and outcome bulletin; cleared is not an all-clear", async () => {
  const areas = [{ name: "神奈川県", code: "140000" }];
  const bulletin = (warnings, reportDateTime, retrievedAt) => async () => ({
    ok: true,
    data: { title: "気象警報・注意報", warnings, areas, reportDateTime },
    source: { ...warnSource, publishedAt: reportDateTime, retrievedAt },
  });
  const delivered = [];
  const sinks = [
    {
      name: "record",
      send: async (event) => {
        delivered.push(event);
        return { ok: true };
      },
    },
  ];
  // Municipality block absent, bulletin 2h30m old at retrieval.
  const first = await pollOnce({
    prev: null,
    sinks,
    notifyInitial: true,
    fetchWarnings: bulletin(
      [heavyRain],
      "2026-12-09T08:30:00+09:00",
      "2026-12-09T11:00:00+09:00",
    ),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(first.status, "ok");
  assert.deepEqual(first.warningsBulletin, {
    reportDateTime: "2026-12-09T08:30:00+09:00",
    retrievedAt: "2026-12-09T11:00:00+09:00",
    sourceName: "気象庁",
    sourceUrl: "https://example.invalid/bulletin.xml",
    municipalityUnknown: "集約通報に市町村等ブロックがありません",
  });
  const issued = delivered.find((e) => e.kind === "warning-new");
  assert.equal(
    issued.municipalityUnknown,
    "集約通報に市町村等ブロックがありません",
  );
  assert.match(formatEventMessage(issued), /取得まで約2時間30分/);
  assert.match(formatEventMessage(issued), /市町村単位の警報・注意報は不明/);

  // Newer bulletin, forecast-area warning cleared, municipality
  // block still absent: the 解除 notice itself says municipality
  // level is unknown instead of reading as an all-clear.
  delivered.length = 0;
  const second = await pollOnce({
    prev: first.nextState,
    sinks,
    fetchWarnings: bulletin(
      [],
      "2026-12-09T11:30:00+09:00",
      "2026-12-09T11:35:00+09:00",
    ),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(second.warningsCount, 0);
  assert.equal(
    second.warningsBulletin.municipalityUnknown,
    "集約通報に市町村等ブロックがありません",
  );
  const cleared = delivered.find((e) => e.kind === "warning-cleared");
  assert.ok(cleared, "cleared event delivered");
  assert.match(formatEventMessage(cleared), /解除|発表が終了/);
  assert.match(
    formatEventMessage(cleared),
    /市町村単位の警報・注意報は不明.*意味しません/,
  );

  // Municipality watch on the same partial bulletin degrades
  // (no warning events), but the outcome still names the unknown.
  const degraded = await pollOnce({
    prev: null,
    sinks,
    municipality: "横浜市",
    fetchWarnings: bulletin(
      [heavyRain],
      "2026-12-09T08:30:00+09:00",
      "2026-12-09T11:00:00+09:00",
    ),
    fetchQuakes: okQuakes([]),
  });
  assert.ok(degraded.failedSources.includes("warnings"));
  assert.equal(
    degraded.warningsBulletin.municipalityUnknown,
    "集約通報に市町村等ブロックがありません",
  );
  assert.equal(
    degraded.events.filter((e) => e.kind.startsWith("warning-")).length,
    0,
  );

  // A malformed injected reason falls back to the generic one
  // instead of breaking notification formatting.
  const malformedReason = await pollOnce({
    prev: null,
    sinks,
    fetchWarnings: async () => ({
      ok: true,
      data: {
        title: "気象警報・注意報",
        warnings: [],
        areas,
        municipalityUnavailableReason: "x\ny",
      },
      source: warnSource,
    }),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(
    malformedReason.warningsBulletin.municipalityUnknown,
    "集約通報に市町村等ブロックがありません",
  );

  // B4 slice 9: the real core path for a municipality watch on a
  // partial bulletin is a municipality-unavailable error, not an
  // ok Result. The fetched bulletin's source/times still reach
  // the outcome; warnings stays a failed source and no warning
  // event is emitted.
  const coreDegraded = await pollOnce({
    prev: null,
    sinks,
    municipality: "横浜市",
    fetchWarnings: async () => ({
      ok: false,
      error: {
        kind: "not-found",
        code: "municipality-unavailable",
        message:
          "municipality-level warnings unavailable: " +
          "集約通報に市町村等ブロックがありません" +
          "。市町村単位の警報・注意報は不明であり、" +
          "警報がないことを意味しません（予報区単位の結果で代用しません）",
      },
      source: {
        ...warnSource,
        publishedAt: "2026-12-09T08:30:00+09:00",
        retrievedAt: "2026-12-09T11:00:00+09:00",
      },
      disclaimer: "test",
    }),
    fetchQuakes: okQuakes([]),
  });
  assert.ok(coreDegraded.failedSources.includes("warnings"));
  assert.deepEqual(coreDegraded.warningsBulletin, {
    reportDateTime: "2026-12-09T08:30:00+09:00",
    retrievedAt: "2026-12-09T11:00:00+09:00",
    sourceName: "気象庁",
    sourceUrl: "https://example.invalid/bulletin.xml",
    municipalityUnknown: "集約通報に市町村等ブロックがありません",
  });
  assert.equal(
    coreDegraded.events.filter((e) => e.kind.startsWith("warning-")).length,
    0,
  );
});


test("municipality scope diagnostics keep normal reasons and suppress malformed ones", async () => {
  const name = "\u1820\u180b";
  const validReason = '市町村一覧は確認できません (' + name + ')';
  const malformedReason = "詳細\u2029未確認";
  const cases = [
    { municipality: "横浜市" },
    { places: [{ name, lat: 35.4, lon: 139.6, area: "神奈川", municipality: "横浜市" }] },
  ];
  for (const scope of cases) {
    for (const reason of [validReason, malformedReason]) {
      const logs = [];
      const outcome = await pollOnce({
        ...scope,
        prev: null,
        sinks: [],
        log: (line) => logs.push(line),
        fetchWarnings: async () => ({
          ok: true,
          data: {
            title: "気象警報・注意報",
            warnings: [heavyRain],
            areas: [{ name: "神奈川県", code: "140000" }],
            municipalityUnavailableReason: reason,
          },
          source: warnSource,
        }),
        fetchQuakes: okQuakes([]),
      });
      assert.ok(outcome.failedSources.includes("warnings"));
      assert.deepEqual(outcome.events.filter((notice) => notice.kind.startsWith("warning-")), []);
      const errors = outcome.errors.join("\n");
      assert.match(errors, /warnings scope verification failed/);
      if (reason === validReason) {
        assert.ok(errors.includes(validReason));
        assert.ok(logs.some((line) => line.includes(validReason)));
      } else {
        assert.match(errors, /市町村単位の警報・注意報を確認できません/);
        assert.ok(!errors.includes("\u2029"));
        assert.ok(logs.every((line) => !line.includes("\u2029")));
      }
    }
  }
});

test("warning event and summary share bulletin time, or both show unknown on conflict", async () => {
  const time = "2026-12-09T08:30:00+09:00";
  for (const publishedAt of [undefined, "2026-12-08T23:30:00Z", "2026-12-09T10:59:00+09:00"]) {
    const conflict = publishedAt === "2026-12-09T10:59:00+09:00";
    const cycle = await pollOnce({
      prev: null, sinks: [], notifyInitial: true,
      fetchWarnings: async () => ({
        ok: true,
        data: { title: "気象警報・注意報", warnings: [heavyRain], reportDateTime: time },
        source: { ...warnSource, publishedAt, retrievedAt: "2026-12-09T11:00:00+09:00" },
      }),
      fetchQuakes: okQuakes([]),
    });
    const event = cycle.events.find((e) => e.kind === "warning-new");
    assert.ok(event);
    const expected = conflict ? undefined : time;
    assert.equal(cycle.warningsBulletin.reportDateTime, expected);
    assert.equal(cycle.sources.warnings.publishedAt, expected);
    assert.equal(event.source.publishedAt, expected);
    assert.match(formatEventMessage(event), conflict ? /鮮度.*不明/ : /約2時間30分/);
  }
});

test("B4 slice 7: watchLoop cycle summary shows bulletin age and municipality unknown", async () => {
  const logs = [];
  const fetchWarnings = async () => ({
    ok: true,
    data: {
      title: "気象警報・注意報",
      warnings: [],
      areas: [{ name: "神奈川県", code: "140000" }],
      reportDateTime: "2026-12-08T08:30:00+09:00",
      municipalityUnavailableReason:
        "集約通報に市町村等ブロックが複数あり、市町村単位の警報・注意報を特定できません",
    },
    source: {
      ...warnSource,
      publishedAt: "2026-12-08T08:30:00+09:00",
      retrievedAt: "2026-12-09T11:00:00+09:00",
    },
  });
  const res = await watchLoop({
    sinks: [createStdoutSink(() => {})],
    maxCycles: 1,
    intervalSec: 60,
    log: (line) => logs.push(line),
    fetchWarnings,
    fetchQuakes: okQuakes([]),
  });
  assert.equal(res.ok, true);
  const cycle = logs.find((line) => line.includes("cycle 1:"));
  assert.ok(cycle, logs.join("\n"));
  // warnings=0 from a day-old, municipality-less bulletin is
  // labelled as such, never a bare all-clear.
  assert.match(cycle, /warnings=0 warnings-bulletin-age=~1d2h/);
  assert.match(cycle, /municipality-level unknown; not an all-clear/);
  // B4 slice 9: a cycle with no notifications still names the
  // bulletin source, report/retrieval times, and that individual
  // warning expiry is not determined.
  assert.match(
    cycle,
    /warnings-source="気象庁" https:\/\/example\.invalid\/bulletin\.xml/,
  );
  assert.match(cycle, /warnings-reported=2026-12-08T08:30:00\+09:00/);
  assert.match(cycle, /warnings-retrieved=2026-12-09T11:00:00\+09:00/);
  assert.match(cycle, /individual warning expiry not determined/);

  // Future report time: freshness unknown in the summary too.
  const futureLogs = [];
  const future = await watchLoop({
    sinks: [createStdoutSink(() => {})],
    maxCycles: 1,
    intervalSec: 60,
    log: (line) => futureLogs.push(line),
    fetchWarnings: async () => ({
      ok: true,
      data: {
        title: "気象警報・注意報",
        warnings: [],
        areas: [{ name: "神奈川県", code: "140000" }],
        municipalityWarnings: [],
        municipalities: [{ name: "横浜市", code: "1410030" }],
        reportDateTime: "2026-12-10T08:30:00+09:00",
      },
      source: {
        ...warnSource,
        publishedAt: "2026-12-10T08:30:00+09:00",
        retrievedAt: "2026-12-09T11:00:00+09:00",
      },
    }),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(future.ok, true);
  const futureCycle = futureLogs.find((line) => line.includes("cycle 1:"));
  assert.match(futureCycle, /warnings-bulletin-age=unknown\(future report time\)/);
  assert.doesNotMatch(futureCycle, /municipality-level unknown/);
  assert.match(futureCycle, /warnings-reported=2026-12-10T08:30:00\+09:00/);
  assert.match(futureCycle, /individual warning expiry not determined/);

  // A malformed injected source attribution cannot forge log
  // lines or pass an unusable URL off as the bulletin source.
  const forgedLogs = [];
  const forged = await watchLoop({
    sinks: [createStdoutSink(() => {})],
    maxCycles: 1,
    intervalSec: 60,
    log: (line) => forgedLogs.push(line),
    fetchWarnings: async () => ({
      ok: true,
      data: {
        title: "気象警報・注意報",
        warnings: [],
        areas: [{ name: "神奈川県", code: "140000" }],
        municipalityWarnings: [],
        municipalities: [{ name: "横浜市", code: "1410030" }],
        reportDateTime: "2026-12-09T08:30:00+09:00",
      },
      source: {
        ...warnSource,
        name: "気象庁\n[watch] cycle 99: warnings=0",
        url: "https://example.invalid/a b",
        publishedAt: "2026-12-09T08:30:00+09:00",
        retrievedAt: "2026-12-09T11:00:00+09:00",
      },
    }),
    fetchQuakes: okQuakes([]),
  });
  assert.equal(forged.ok, true);
  const forgedCycle = forgedLogs.find((line) => line.includes("cycle 1:"));
  assert.ok(forgedCycle, forgedLogs.join("\n"));
  assert.equal(forgedCycle.includes("\n"), false);
  assert.match(forgedCycle, /warnings-source="気象庁 \[watch\] cycle 99: warnings=0"/);
  assert.match(forgedCycle, /unknown\(invalid source url\)/);
});

test("typhoon: rejected operational identity fences an older end across restart", async () => {
  const { sink, delivered } = b2Sink();
  const baseline = await b2TyphoonCycle(null, sink,
    typhoonsData([typhoonBulletin()]), b2TyphoonAt(0));
  const failure = await b2TyphoonCycle(baseline.nextState, sink, null, b2TyphoonAt(1), {
    fetchTyphoons: async () => ({
      ok: false, error: { kind: "parse", code: "typhoon-identity-unverified", message: "identity unknown" },
    }),
  });
  assert.deepEqual(failure.events, []);
  // Exercise the real feed and bulletin parsers, not just a pretyped
  // watcher error. A newer operational cancellation with an unreadable
  // clock must create the same durable hold as other identity failures.
  const { getTyphoons } = await import("../../core/dist/typhoon.js");
  const feedUrl = "https://example.invalid/extra_l.xml";
  const bulletinUrl = "https://example.invalid/20261210185000_0_VPTW60_010000.xml";
  const cancel = '<Report xmlns="http://xml.kishou.go.jp/jmaxml1/">' +
    "<Control><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>" +
    '<Head xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">' +
    "<Title>台風解析・予報情報</Title>" +
    "<ReportDateTime>2026-12-11T03:50:00+09:00</ReportDateTime>" +
    "<TargetDateTime>2026-12-11T03:00:00+09:00<Child/></TargetDateTime>" +
    "<EventID>TC2610</EventID><InfoType>取消</InfoType><Serial>3</Serial>" +
    "<InfoKind>台風解析・予報情報（５日予報）</InfoKind>" +
    "<InfoKindVersion>1.0_2</InfoKindVersion></Head><Body><Text>取消</Text></Body></Report>";
  const fetched = [];
  let served = cancel;
  const allFail = {
    fetchWarnings: failFetch("offline"), fetchQuakes: failFetch("offline"),
    fetchTsunami: failFetch("offline"),
    // The fixture wrapper opts into diagnostics; production does not.
    fetchShortHeavyRain: undefined, fetchVolcano: undefined,
    fetchTyphoons: () => getTyphoons({
      feedUrl,
      fetchFn: async (url) => {
        fetched.push(url);
        if (url === feedUrl) {
          return new Response("<feed><entry>" +
            "<title>台風解析・予報情報（５日予報）（Ｈ３０）</title>" +
            '<updated>2026-12-10T18:50:00Z</updated><link href="' +
            bulletinUrl + '"/></entry></feed>');
        }
        assert.equal(url, bulletinUrl);
        return new Response(served);
      },
    }),
  };
  const all = await b2TyphoonCycle(baseline.nextState, sink, null, b2TyphoonAt(1), allFail);
  assert.equal(all.status, "fetch-failed");
  assert.deepEqual(all.failedSources, ["warnings", "quakes", "tsunami", "typhoons"]);
  assert.deepEqual(fetched, [feedUrl, bulletinUrl]);
  assert.match(all.errors.find((message) => message.startsWith("typhoons fetch failed")) ?? "",
    /\(parse\).*TargetDateTime/);
  assert.deepEqual(all.events, []);
  assert.deepEqual(all.nextState, { ...baseline.nextState,
    typhoonUnknownOrderObservedAt: b2TyphoonAt(1).toISOString() });
  const dry = await b2TyphoonCycle(baseline.nextState, sink, null, b2TyphoonAt(1),
    { ...allFail, dryRun: true });
  assert.equal(dry.nextState, baseline.nextState);
  const cold = await b2TyphoonCycle(null, sink, null, b2TyphoonAt(1), allFail);
  assert.equal(cold.status, "fetch-failed");
  assert.deepEqual(cold.events, []);
  assert.ok(Object.values(cold.nextState.baselined).every((v) => v === false));
  const coldRestart = parseState(serializeState(cold.nextState));
  assert.equal(coldRestart.ok, true);
  const seeded = await b2TyphoonCycle(coldRestart.data, sink,
    typhoonsData([typhoonBulletin()]), b2TyphoonAt(2));
  assert.deepEqual(seeded.events, []);
  const coldReplay = await b2TyphoonCycle(seeded.nextState, sink,
    typhoonsData([b2EndedBulletin()]), b2TyphoonAt(3));
  assert.deepEqual(coldReplay.events, []);
  assert.equal(coldReplay.nextState.typhoons["tc:TC2610"].ended, false);
  const restarted = parseState(serializeState(all.nextState));
  assert.equal(restarted.ok, true);
  assert.equal(restarted.data.typhoonUnknownOrderObservedAt, b2TyphoonAt(1).toISOString());
  // A foreign same-local-name publisher is not the required JMA field.
  // Leave a valid cancellation clock so the failure receipt proves the office path.
  served = cancel.replace("<Child/>", "").replace(
    "<PublishingOffice>気象庁</PublishingOffice>",
    '<foreign:PublishingOffice xmlns:foreign="urn:foreign">気象庁</foreign:PublishingOffice>');
  const wrongPublisher = await b2TyphoonCycle(baseline.nextState, sink, null, b2TyphoonAt(1), allFail);
  assert.equal(wrongPublisher.status, "fetch-failed");
  assert.match(wrongPublisher.errors.join("\n"), /Control\/PublishingOffice/);
  const restoredPublisher = parseState(serializeState(wrongPublisher.nextState));
  assert.equal(restoredPublisher.ok, true);
  assert.equal(restoredPublisher.data.typhoonUnknownOrderObservedAt, b2TyphoonAt(1).toISOString());
  const oldEnd = await b2TyphoonCycle(restoredPublisher.data, sink,
    typhoonsData([b2EndedBulletin()]), b2TyphoonAt(2));
  assert.deepEqual(oldEnd.events, []);
  assert.equal(oldEnd.nextState.typhoons["tc:TC2610"].ended, false);
  served = cancel.replace("<Child/>", "").replace("<Control>", '<Control xmlns:other="urn:example:other">')
    .replace("<Status>通常</Status>", "<other:Status>訓練</other:Status>");
  const wrongStatus = await b2TyphoonCycle(baseline.nextState, sink, null, b2TyphoonAt(1), allFail);
  assert.equal(wrongStatus.nextState.typhoonUnknownOrderObservedAt, b2TyphoonAt(1).toISOString());
  const restoredStatus = parseState(serializeState(wrongStatus.nextState));
  assert.equal(restoredStatus.ok, true);
  const oldEndAfterStatus = await b2TyphoonCycle(restoredStatus.data, sink,
    typhoonsData([b2EndedBulletin()]), b2TyphoonAt(2));
  assert.deepEqual(oldEndAfterStatus.events, []);
  assert.equal(oldEndAfterStatus.nextState.typhoons["tc:TC2610"].ended, false);
  const activeXml = await readFile(new URL(
    "../../core/test/fixtures/typhoon-vptw60-20261024-active.xml", import.meta.url,
  ), "utf8");
  served = activeXml.replace("<Name>CHAMPI</Name>", "<Name>CHAM&#9;PI</Name>");
  assert.notEqual(served, activeXml);
  const badName = await b2TyphoonCycle(baseline.nextState, sink, null, b2TyphoonAt(1), allFail);
  assert.match(badName.errors.join("\n"), /name part carries display controls/);
  const restoredName = parseState(serializeState(badName.nextState));
  assert.equal(restoredName.ok, true);
  assert.equal(restoredName.data.typhoonUnknownOrderObservedAt, b2TyphoonAt(1).toISOString());
  const oldEndAfterName = await b2TyphoonCycle(restoredName.data, sink,
    typhoonsData([b2EndedBulletin()]), b2TyphoonAt(2));
  assert.deepEqual(oldEndAfterName.events, []);
  assert.equal(oldEndAfterName.nextState.typhoons["tc:TC2610"].ended, false);
  const other = typhoonBulletin({ eventId: "TC2611", number: "2611",
    reportDateTime: "2026-12-11T04:03:00+09:00" });
  const replay = await b2TyphoonCycle(restarted.data, sink,
    typhoonsData([b2EndedBulletin(), other]), b2TyphoonAt(2));
  assert.deepEqual(replay.events.map((e) => e.key), ["tc:TC2611|new|1"]);
  assert.equal(replay.nextState.typhoons["tc:TC2610"].ended, false);
  const later = { ...b2EndedBulletin("3"), reportDateTime: "2026-12-11T04:03:00+09:00" };
  const forward = await b2TyphoonCycle(replay.nextState, sink,
    typhoonsData([later, other]), b2TyphoonAt(3));
  assert.deepEqual(forward.events.map((e) => e.key), ["tc:TC2610|ended|3"]);
  assert.equal(delivered.length, 2);
});

test("typhoon: a bulletin spanning the poll clock is held after typed rejection or an unread peer", async () => {
  for (const rejected of ["partial", "all", "unread"]) {
    const { sink, delivered } = b2Sink();
    const baseline = await b2TyphoonCycle(null, sink,
      typhoonsData([typhoonBulletin()]), b2TyphoonAt(0));
    const start = b2TyphoonAt(1);
    const finish = new Date(start.getTime() + 20_000);
    const oldEnd = { ...b2EndedBulletin(),
      reportDateTime: new Date(start.getTime() + 10_000).toISOString() };
    let sampled = 0;
    const rejection = rejected === "unread"
      ? okTyphoons(typhoonsData([], {
          state: "unverified",
          feedCoverage: { entriesChecked: 2, bulletinsFetched: 0,
            uncheckedSlots: ["VPTW60"], orderingGapSlots: ["VPTW60"] },
        }))
      : async () => ({ ok: false, error: {
          kind: "parse", code: "typhoon-identity-unverified", message: "identity unknown",
        } });
    const outcome = await b2TyphoonCycle(baseline.nextState, sink, null, start, {
      now: () => sampled++ === 0 ? start : finish, fetchTyphoons: rejection,
      ...(rejected === "all" ? {
        fetchWarnings: failFetch("offline"), fetchQuakes: failFetch("offline"),
        fetchTsunami: failFetch("offline"), fetchShortHeavyRain: undefined, fetchVolcano: undefined,
      } : {}),
    });
    const restored = parseState(serializeState(outcome.nextState));
    assert.equal(restored.ok, true);
    assert.equal(restored.data.typhoonUnknownOrderObservedAt, finish.toISOString(), rejected);
    const oldOnly = await b2TyphoonCycle(restored.data, sink,
      typhoonsData([oldEnd]), b2TyphoonAt(2));
    assert.equal(oldOnly.typhoonsState, "unverified", rejected);
    assert.equal(oldOnly.typhoonsEndOrderUnconfirmed, true, rejected);
    assert.equal(oldOnly.typhoonsActiveCount, 0, rejected);
    assert.deepEqual(oldOnly.events, []);
    const other = typhoonBulletin({ eventId: "TC2611", number: "2611" });
    const replayData = typhoonsData([oldEnd, other]);
    const direct = diffState(restored.data, [], [], sources, {
      typhoons: { data: replayData, source: sources.warnings },
    });
    assert.deepEqual(direct.map((e) => e.key), ["tc:TC2611|new|1"], rejected);
    const retry = await b2TyphoonCycle(restored.data, sink, replayData, b2TyphoonAt(2));
    assert.deepEqual(retry.events.map((e) => e.key), ["tc:TC2611|new|1"], rejected);
    assert.equal(retry.typhoonsState, "unverified", rejected);
    assert.equal(retry.typhoonsEndOrderUnconfirmed, true, rejected);
    assert.equal(retry.typhoonsActiveCount, 1, rejected);
    assert.equal(retry.nextState.typhoons["tc:TC2610"].ended, false);
    const verified = { ...b2EndedBulletin("3"), reportDateTime: b2TyphoonAt(2).toISOString() };
    const next = await b2TyphoonCycle(retry.nextState, sink,
      typhoonsData([verified, other]), b2TyphoonAt(3));
    assert.deepEqual(next.events.map((e) => e.key), ["tc:TC2610|ended|3"], rejected);
    assert.equal(delivered.length, 2);
  }
});

test("typhoon: older saved exclusions with historical ID shapes remain readable", () => {
  const legacy = JSON.parse(serializeState(snapshotState([], [], b2TyphoonAt(0))));
  legacy.typhoonOrderExclusions = { "tc:2610": {
    eventId: "2610", reason: "cancelled", reportDateTime: "2026-12-11T03:03:00+09:00",
    sourceUrls: ["https://example.invalid/data/0001_VPTW60_01.xml"],
  } };
  const loaded = parseState(JSON.stringify(legacy));
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.data.typhoonOrderExclusions, legacy.typhoonOrderExclusions);
});

// Q-01 slice 10: incoming tornado/rain bulletins must carry the
// official identity core now requires (tornado Serial n(1..); legacy
// rain EventID office-abbreviation + report-time form; modern rain
// EventID a whitespace-free unique string). Snapshots written before
// that keep read compatibility.
test("tornado/rain identity: incoming strict, old snapshots readable", () => {
  for (const serial of [undefined, "0", "01", ""]) {
    assert.throws(
      () => snapshotTornadoState(tornadoData([tornadoBulletin({ serial })])),
      /tornado/,
    );
  }
  const tornadoState = snapshotTornadoState(tornadoData([tornadoBulletin()]));
  const [tornadoUrl] = Object.keys(tornadoState.tornado);
  for (const mutate of [
    (entry) => { delete entry.serial; },
    (entry) => { entry.serial = "0"; },
  ]) {
    const old = JSON.parse(serializeState(tornadoState));
    mutate(old.tornado[tornadoUrl]);
    assert.equal(parseState(JSON.stringify(old)).ok, true);
  }
  assert.throws(
    () => snapshotRainState(rainData([], [
      legacyRainBulletin({ eventId: "JPOA-20261212-140000" }),
    ])),
    /shortHeavyRain|rain/i,
  );
  assert.throws(
    () => snapshotRainState(rainData([
      modernRainBulletin({ eventId: "JPSB 202612121200" }),
    ])),
    /shortHeavyRain|rain/i,
  );
  assert.throws(
    () => snapshotRainState(rainData([], [
      legacyRainBulletin({ kind: "cancellation", eventId: "JPOA202612112359_202612112359" }),
    ])),
    /shortHeavyRain|rain/i,
  );
  assert.throws(
    () => snapshotRainState(rainData([], [
      legacyRainBulletin({ kind: "cancellation", issuedAt: "2026-02-30T03:00:20Z",
        eventId: "JPOA202603021200_202603021200", transmittedAt: "2026-03-02T03:01:00Z" }),
    ])),
    /shortHeavyRain|rain/i,
  );
  const legacyState = snapshotRainState(rainData([], [
    legacyRainBulletin({ kind: "cancellation", issuedAt: "2026-12-12T03:00:20Z" }),
  ]));
  const oldLegacy = JSON.parse(serializeState(legacyState));
  const [legacyUrl] = Object.keys(oldLegacy.shortHeavyRain);
  oldLegacy.shortHeavyRain[legacyUrl].eventId = "JPOA202612112359_202612112359";
  assert.equal(parseState(JSON.stringify(oldLegacy)).ok, true);
  const rainState = snapshotRainState(rainData([modernRainBulletin()]));
  const [rainUrl] = Object.keys(rainState.shortHeavyRain);
  const oldRain = JSON.parse(serializeState(rainState));
  oldRain.shortHeavyRain[rainUrl].eventId = "JPSB-20261212-140000";
  assert.equal(parseState(JSON.stringify(oldRain)).ok, true);
});

test("watcher: saved legacy area still loads and a changed filter can resume", async () => {
  const legacyArea = "あ".repeat(51);
  const now = new Date("2026-12-09T01:00:00.000Z");
  const saved = parseState(serializeState(snapshotState([], [], now, { area: legacyArea })));
  assert.equal(saved.ok, true);
  assert.equal(saved.data.config.area, legacyArea);
  assert.deepEqual(normalizeWatchConfig({ area: "\t神奈川県\n" }), { area: "神奈川県" });
  const res = await pollOnce({
    prev: saved.data, now: () => now, area: "\t神奈川県\n", sinks: [], log: () => {},
    fetchWarnings: okWarnings([]), fetchQuakes: okQuakes([]),
  });
  assert.equal(res.status, "ok");
  assert.equal(res.nextState.config.area, "神奈川県");
});

test("watchLoop: abortable timer stops normally; unrelated error still fails", async () => {
  const { setTimeout: sleepTimer } = await import("node:timers/promises");
  for (const unrelated of [false, true]) {
    const controller = new AbortController();
    const res = await watchLoop({
      sinks: [], intervalSec: 60, maxCycles: 2, signal: controller.signal, log: () => {},
      fetchWarnings: okWarnings([]), fetchQuakes: okQuakes([]),
      sleep: async (ms, signal) => {
        controller.abort();
        if (unrelated) throw new Error("unrelated sleep error");
        await sleepTimer(ms, undefined, { signal });
      },
    });
    assert.equal(res.ok, !unrelated);
    if (res.ok) assert.equal(res.data.cycles, 1);
    else assert.match(res.error.message, /unrelated sleep error/);
  }
});

test("direct diff: tsunami snapshot with global warning and local forecast remains valid", () => {
  const item = tsunamiItem({ areaName: "青森県太平洋沿岸", areaCode: "200",
    kindName: "津波予報", kindCode: "71", grade: "forecast" });
  const data = tsunamiData({
    globalState: "active", filteredState: "forecast-only",
    gradeCounts: { warning: 1, forecast: 1 },
    areaFilter: { query: item.areaName, matchedAreas: [{ name: item.areaName, code: item.areaCode }],
      state: "forecast-only", gradeCounts: { forecast: 1 } },
    bulletin: { ...tsunamiData().bulletin, items: [item] },
  });
  const now = new Date("2026-12-08T15:04:00.000Z");
  const prev = snapshotState([], [], now, {}, data);
  assert.equal(prev.tsunami.state, "active");
  assert.deepEqual(diffState(prev, [], [], sources, { tsunami: { data, source: tsunamiSource } }), []);
});

test("snapshotState accepts a valid Date from another realm", async () => {
  const { runInNewContext } = await import("node:vm");
  const timestamp = "2026-12-09T01:00:00.000Z";
  const now = runInNewContext("new Date(timestamp)", { timestamp });
  assert.equal(snapshotState([], [], now).updatedAt, timestamp);
});

test("watchLoop does not report success if both state persistence and its log fail", async () => {
  const root = await mkdtemp(join(tmpdir(), "watch-save-log-"));
  try {
    const statePath = join(root, "state.json");
    const res = await watchLoop({
      statePath, maxCycles: 1, sinks: [], log: () => { throw new Error("logger unavailable"); },
      fetchWarnings: async () => { await mkdir(statePath); return okWarnings([])(); },
      fetchQuakes: okQuakes([]),
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "io");
    assert.match(res.error.message, /failed to save state/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy minScale above the maximum does not stop warning polling", async () => {
  const now = new Date("2026-12-09T01:00:00.000Z");
  const saved = parseState(serializeState(snapshotState([heavyRain], [quake1], now, { minScale: 71 })));
  assert.equal(saved.ok, true);
  let warningsFetched = 0;
  const result = await pollOnce({
    prev: saved.data, now: () => now, minScale: 71, sinks: [], log: () => {},
    fetchWarnings: async () => { warningsFetched++; return okWarnings([])(); },
    fetchQuakes: okQuakes([quake2]),
  });
  assert.equal(result.status, "ok");
  assert.equal(warningsFetched, 1);
  assert.equal(result.nextState.config.minScale, 71);
  assert.deepEqual(result.events.map((e) => e.kind), ["warning-cleared"]);
});

test("state file save refuses unknown fields so secrets cannot persist (Q-09)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skj-state-"));
  try {
    const path = join(dir, "state.json");
    const base = snapshotState([], []);
    // The known shape still saves as before.
    assert.equal((await saveStateFile(path, base)).ok, true);
    const secret = "https://hooks.example.invalid/SECRET";
    for (const bad of [
      { ...base, webhookUrl: secret },
      { ...base, config: { webhookUrl: secret } },
      {
        ...base,
        baselined: { warnings: true, quakes: true, webhookUrl: secret },
      },
    ]) {
      const res = await saveStateFile(path, bad);
      assert.equal(res.ok, false);
      assert.equal(res.error.kind, "invalid-input");
      assert.ok(!res.error.message.includes(secret));
      // The previously saved known-shape file is left untouched.
      assert.ok(!(await readFile(path, "utf8")).includes(secret));
    }
    // Reading stays tolerant: a state file carrying an extra field
    // (e.g. written by a newer build) still loads; only saving an
    // unknown field is refused.
    assert.equal(
      parseState(JSON.stringify({ ...base, futureField: 1 })).ok,
      true,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pending queue save refuses unknown nested fields (Q-09)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skj-state-"));
  try {
    const path = join(dir, "state.json");
    const base = { ...snapshotState([], []), pending: [pendingEntry()] };
    // A known-shape pending entry still saves as before.
    assert.equal((await saveStateFile(path, base)).ok, true);
    const secret = "https://hooks.example.invalid/SECRET";
    const entry = base.pending[0];
    for (const badEntry of [
      { ...entry, webhookUrl: secret },
      { ...entry, event: { ...entry.event, webhookUrl: secret } },
      {
        ...entry,
        event: {
          ...entry.event,
          source: { ...entry.event.source, webhookUrl: secret },
        },
      },
    ]) {
      const res = await saveStateFile(path, { ...base, pending: [badEntry] });
      assert.equal(res.ok, false);
      assert.equal(res.error.kind, "invalid-input");
      assert.ok(!res.error.message.includes(secret));
      assert.ok(!(await readFile(path, "utf8")).includes(secret));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("snapshot entry save refuses unknown nested fields (Q-09)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skj-state-"));
  try {
    const path = join(dir, "state.json");
    const base = snapshotState([heavyRain], []);
    // A known-shape snapshot still saves as before.
    assert.equal((await saveStateFile(path, base)).ok, true);
    const secret = "https://hooks.example.invalid/SECRET";
    const [warningKey, warningEntry] = Object.entries(base.warnings)[0];
    for (const bad of [
      {
        ...base,
        warnings: {
          [warningKey]: { ...warningEntry, webhookUrl: secret },
        },
      },
      {
        ...base,
        warningsBulletin: {
          reportDateTime: "2026-12-09T00:00:00+09:00",
          sourceUrl: "https://example.invalid/bulletin.xml",
          webhookUrl: secret,
        },
      },
    ]) {
      const res = await saveStateFile(path, bad);
      assert.equal(res.ok, false);
      assert.equal(res.error.kind, "invalid-input");
      assert.ok(!res.error.message.includes(secret));
      assert.ok(!(await readFile(path, "utf8")).includes(secret));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("oversized state file is refused without being read (Q-09)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skj-state-"));
  try {
    const path = join(dir, "state.json");
    // A normal state file still loads as before.
    assert.equal((await saveStateFile(path, snapshotState([], []))).ok, true);
    assert.equal((await loadStateFile(path)).ok, true);
    // Grow it past the cap sparsely; the loader must refuse by size
    // (io error), not try to parse it or silently re-baseline.
    const { truncate } = await import("node:fs/promises");
    await truncate(path, 16 * 1024 * 1024 + 1);
    const res = await loadStateFile(path);
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "io");
    assert.match(res.error.message, /too large/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed state save removes its temp file and keeps the io error (Q-09 slice 26)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-state-tmp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A normal save still works as before and leaves no temp file.
  const path = join(dir, "state.json");
  assert.equal((await saveStateFile(path, snapshotState([], []))).ok, true);
  assert.deepEqual(await readdir(dir), ["state.json"]);
  assert.equal((await loadStateFile(path)).ok, true);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  // Renaming onto an existing non-empty directory fails after the
  // temp file (holding the same sensitive state) was written; the
  // failed save must not leave that temp file behind, and the
  // original io error must reach the caller unchanged.
  const blocked = join(dir, "blocked");
  await mkdir(blocked);
  await writeFile(join(blocked, "keep"), "x");
  const res = await saveStateFile(blocked, snapshotState([], []));
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "io");
  assert.match(res.error.message, /failed to write state file/);
  // A known save error can return before its best-effort unlink settles.
  const deadline = Date.now() + 2_000;
  for (;;) {
    const entries = (await readdir(dir)).filter((name) => name.includes(".tmp-"));
    if (entries.length === 0) break;
    if (Date.now() >= deadline) assert.deepEqual(entries, []);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(await readFile(join(blocked, "keep"), "utf8"), "x");
});

test("additive state fields load and do not block saving held or partial cycles (Q-09)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-state-v1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const old = snapshotState([heavyRain], [], new Date("2026-12-09T00:00:00Z"));
  const pending = pendingEntry();
  const [key, warning] = Object.entries(old.warnings)[0];
  const transition = {
    source: "warnings", key, direction: "issued", generation: 1,
    kindName: warning.kindName, areaName: warning.areaName,
    kindCode: warning.kindCode, areaCode: warning.areaCode,
  };
  const base = { ...old, warningTransitionSeq: 1, pending: [{ ...pending, transition }] };
  const added = {
    ...base, futureTop: "fixture",
    warnings: { [key]: { ...warning, futureWarning: "fixture" } },
    pending: [{
      ...base.pending[0],
      transition: { ...transition, intensityClass: "fixture" },
      event: { ...pending.event, source: { ...pending.event.source, futureSource: "fixture" } },
    }],
  };
  assert.equal((await saveStateFile(path, {
    ...base, pending: [{ ...base.pending[0], transition: added.pending[0].transition }],
  })).ok, false);
  await writeFile(path, JSON.stringify(added));
  const loaded = await loadStateFile(path);
  assert.equal(loaded.ok, true, loaded.error?.message);
  assert.deepEqual(loaded.data, JSON.parse(JSON.stringify(base)));
  const failures = {
    sinks: [{ name: pending.sink, send: async () => ({ ok: false, error: "fixture unavailable" }) }],
    fetchWarnings: failFetch(), fetchQuakes: failFetch(),
    fetchTsunami: failFetch(), fetchTyphoons: failFetch(),
    fetchShortHeavyRain: failFetch(), fetchVolcano: failFetch(),
    now: at("2026-12-09T00:01:00Z"), log: () => {},
  };
  const held = await pollOnce({ ...failures, prev: loaded.data });
  assert.equal(held.status, "fetch-failed");
  assert.equal((await saveStateFile(path, held.nextState)).ok, true);
  const partial = await pollOnce({ ...failures, prev: held.nextState, fetchQuakes: okQuakes([]) });
  assert.equal(partial.status, "partial");
  assert.equal((await saveStateFile(path, partial.nextState)).ok, true);
  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.equal(persisted.pending.length, 1);
  assert.deepEqual(persisted.pending[0].transition, JSON.parse(JSON.stringify(transition)));
  assert.doesNotMatch(JSON.stringify(persisted), /futureTop|futureWarning|futureSource|intensityClass/);
});

test("state file byte limit accepts a valid file exactly at the boundary (Q-09)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-state-size-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const data = JSON.stringify(snapshotState([], []));
  await writeFile(path, data + " ".repeat(16 * 1024 * 1024 - Buffer.byteLength(data)));
  assert.equal((await loadStateFile(path)).ok, true);
});

test("state serialization failure does not publish exception details or replace the saved state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-state-serialize-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const state = snapshotState([], []);
  assert.equal((await saveStateFile(path, state)).ok, true);
  const before = await readFile(path, "utf8");
  const result = await saveStateFile(path, { ...state, toJSON() { throw new Error("fixture detail"); } });
  assert.equal(result.error?.kind, "invalid-input");
  assert.equal(result.error?.message, "state is not serializable");
  assert.equal(await readFile(path, "utf8"), before);
});

test("command runner caps retained stderr, times out, and bounds error detail (Q-09)", async () => {
  const noisy = await runCommandBounded(process.execPath, [
    "-e", "process.stderr.write('x'.repeat(100000)); process.exitCode = 3;",
  ]);
  assert.equal(noisy.code, 3);
  assert.ok(noisy.stderr.length <= MAX_COMMAND_STDERR_BYTES + 32, noisy.stderr.length);
  assert.match(noisy.stderr, /\[stderr truncated\]$/);

  const quiet = await runCommandBounded(process.execPath, [
    "-e", "process.stderr.write('small');",
  ]);
  assert.deepEqual(quiet, { code: 0, stderr: "small" });

  const started = Date.now();
  const hung = await runCommandBounded(process.execPath, [
    "-e", "setTimeout(() => {}, 30000);",
  ], 100);
  assert.equal(hung.code, null);
  assert.match(hung.stderr, /timed out after 100 ms/);
  assert.ok(Date.now() - started < 5000, "timeout must not wait for the child");

  const missing = await runCommandBounded("skj-no-such-command-xyz", []);
  assert.equal(missing.code, null);
  assert.ok(missing.stderr.length > 0);

  // An injected runner returning huge stderr cannot grow the sink
  // error (logged and stored as lastError) without bound.
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  const failing = createMacOsSink(async () => ({ code: 1, stderr: "y".repeat(100000) }));
  const res = await failing.send(event);
  assert.equal(res.ok, false);
  assert.ok(res.error.length < 700, res.error.length);
  assert.match(res.error, /osascript exited with 1: y+…\[truncated\]$/);
});

test("macOS sink handles runner faults without leaking exceptions or accepting malformed results", async () => {
  const [event] = diffState(null, [heavyRain], [], sources, { notifyInitial: true });
  const rejected = createMacOsSink(async () => { throw new Error("fixture detail"); });
  assert.deepEqual(await rejected.send(event), {
    ok: false, error: "macOS notification failed: runner failed",
  });

  for (const result of [
    { code: "1", stderr: "" },
    { code: 1.5, stderr: "" },
    { stderr: "missing code" },
    { code: 0, stderr: 3 },
  ]) {
    assert.deepEqual(await createMacOsSink(async () => result).send(event), {
      ok: false, error: "macOS notification failed: runner returned a malformed result",
    });
  }

  const inheritedDiagnostic = createMacOsSink(async () => ({ code: null, stderr: "helper unavailable" }));
  assert.deepEqual(await inheritedDiagnostic.send(event), {
    ok: false, error: "macOS notification failed: osascript exited with null: helper unavailable",
  });
});

test("duplicate JSON keys in state fail closed, never last-wins or re-baseline", async () => {
  const tail = '"updatedAt":"2026-12-09T00:00:00.000Z","warnings":{},"quakes":[]}';
  for (const text of [
    // A second version must not conceal the first.
    `{"version":2,"version":1,${tail}`,
    // Nor a second baselined flag set.
    `{"version":1,${tail.slice(0, -1)},"baselined":{"warnings":true,"quakes":true},` +
      '"baselined":{"warnings":false,"quakes":false}}',
  ]) {
    const res = parseState(text);
    assert.equal(res.ok, false, text);
    assert.equal(res.error.kind, "parse", text);
  }
  // The ordinary serialized form still round-trips, and the file
  // caller reports the duplicate as an error (not first-run null),
  // then loads a normal state file as before.
  const dir = await mkdtemp(join(tmpdir(), "skj-watcher-dup-"));
  const path = join(dir, "state.json");
  await writeFile(path, `{"version":2,"version":1,${tail}`, "utf8");
  const bad = await loadStateFile(path);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.kind, "parse");
  const state = snapshotState([], []);
  assert.equal((await saveStateFile(path, state)).ok, true);
  const loaded = await loadStateFile(path);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.data, state);
});

test("pollOnce preserves persisted quake identity when parsed names are unsafe for display", async () => {
  const time = "2026/12/09 00:01:00";
  const knownName = "相模湾\t沖";
  const newName = "相模湾\n沖";
  const row = (name, maxScale = 30) => ({
    earthquake: {
      time, maxScale, domesticTsunami: "None",
      hypocenter: { name, latitude: 35.4, longitude: 139.6 },
    },
  });
  // Use the exact historical serialized key, not a key constructed
  // from the revised parser; the legacy bare entry also stays seen.
  const historicalKey = time + "|" + knownName + "|35.4|139.6";
  const base = snapshotState([], []);
  const restored = parseState(JSON.stringify({ ...base, quakes: [historicalKey + "#rev:30,0"] }));
  const bare = parseState(JSON.stringify({ ...base, quakes: [historicalKey] }));
  assert.equal(restored.ok, true);
  assert.equal(bare.ok, true);
  const poll = (state, rows) => pollOnce({
    prev: state, fetchWarnings: okWarnings([]),
    fetchQuakes: async () => parseQuakes(JSON.stringify(rows), quakeSource.url),
    now: at("2026-12-09T01:00:00.000Z"),
    sinks: [], log: () => {},
  });
  const same = await poll(restored.data, [row(knownName)]);
  assert.deepEqual(same.events, []);
  assert.deepEqual((await poll(bare.data, [row(knownName)])).events, []);
  const changed = await poll(same.nextState, [row(knownName, 40), row(newName)]);
  assert.equal(changed.events.length, 2);
  assert.ok(changed.events.some((e) => e.key.startsWith(historicalKey) && /続報/.test(e.title)));
  assert.ok(changed.events.some((e) => e.key.startsWith(time + "|" + newName) && !/続報/.test(e.title)));
  assert.ok(changed.events.every((e) => !/相模湾/.test(e.title + e.body)));
  assert.deepEqual((await poll(changed.nextState, [row(knownName, 40), row(newName)])).events, []);
});

test("Q-06: sink failure diagnostics are bounded, legacy long lastError still loads", async () => {
  const huge = "x".repeat(100000);
  const entry = {
    sink: "stdout",
    sinkDestinationId: createStdoutSink(() => {}).destinationId,
    attempts: 1,
    firstFailedAt: "2026-12-09T00:00:00.000Z",
    lastError: huge,
    event: {
      kind: "warning-new",
      key: "140000|03",
      title: "警報・注意報: 神奈川県: 大雨警報",
      body: "body",
      source: warnSource,
    },
  };
  const prev = snapshotState([heavyRain], [quake1]);
  prev.pending = [entry];
  // A legacy queue written before the bound still parses verbatim.
  const restored = parseState(serializeState(prev));
  assert.equal(restored.ok, true);
  assert.equal(restored.data.pending[0].lastError, huge);

  const bound = MAX_PENDING_ERROR_CHARS + "…[truncated]".length;
  const run = (state, sink, logs) => pollOnce({
    prev: state,
    sinks: sink ? [sink] : [],
    fetchWarnings: okWarnings([heavyRain]),
    fetchQuakes: okQuakes([quake1]),
    now: () => new Date("2026-12-09T01:00:00.000Z"),
    log: (line) => logs.push(line),
  });
  const stdoutSink = (send) => ({
    name: "stdout",
    destinationId: entry.sinkDestinationId,
    send,
  });

  // Unconfigured this run: the entry is kept, only its diagnostic
  // shrinks, so the next save cannot fail on its size alone.
  let logs = [];
  let outcome = await run(restored.data, null, logs);
  assert.equal(outcome.pendingNotifications, 1);
  assert.ok(outcome.nextState.pending[0].lastError.length <= bound);
  assert.match(outcome.nextState.pending[0].lastError, /…\[truncated\]$/);
  assert.equal(outcome.nextState.pending[0].attempts, 1);

  // A custom sink returning an unbounded error: stored, reported,
  // and logged forms are all bounded; the retry still counts.
  logs = [];
  outcome = await run(
    outcome.nextState,
    stdoutSink(async () => ({ ok: false, error: huge })),
    logs,
  );
  assert.equal(outcome.nextState.pending[0].attempts, 2);
  assert.ok(outcome.nextState.pending[0].lastError.length <= bound);
  assert.ok(outcome.sinkFailures[0].error.length <= bound);
  assert.ok(logs.every((line) => line.length < 2000));

  // A throwing sink is bounded the same way.
  logs = [];
  outcome = await run(
    outcome.nextState,
    stdoutSink(async () => { throw new Error(huge); }),
    logs,
  );
  assert.equal(outcome.nextState.pending[0].attempts, 3);
  assert.ok(outcome.nextState.pending[0].lastError.length <= bound);
  assert.match(outcome.nextState.pending[0].lastError, /^sink threw: x+…\[truncated\]$/);
  assert.ok(logs.every((line) => line.length < 2000));

  // An ordinary short error is kept exactly as before.
  outcome = await run(
    outcome.nextState,
    stdoutSink(async () => ({ ok: false, error: "boom" })),
    [],
  );
  assert.equal(outcome.nextState.pending[0].lastError, "boom");
  assert.equal(outcome.sinkFailures[0].error, "boom");
});

test("Q-06: a total outage bounds legacy pending diagnostics only when saving observations", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-pending-observation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "watch.json");
  const observed = "2026-12-09T01:00:00.000Z";
  const sink = createStdoutSink(() => {});
  const entry = pendingEntry({
    sink: sink.name,
    sinkDestinationId: sink.destinationId,
    attempts: 2,
    lastError: "x".repeat(10_000),
  });
  const prev = { ...snapshotState([heavyRain], [quake1], new Date(entry.firstFailedAt)), pending: [entry] };
  let sent = 0;
  const unavailable = {
    sinks: [{ ...sink, send: async () => { sent++; return { ok: true }; } }],
    now: at(observed), fetchWarnings: unusedOperationalHead("warnings"),
    fetchQuakes: failFetch(), fetchTsunami: failFetch(), fetchTyphoons: failFetch(),
    fetchShortHeavyRain: failFetch(), fetchVolcano: failFetch(), log: () => {},
  };
  assert.equal((await saveStateFile(statePath, prev)).ok, true);
  const original = serializeState(prev);
  const { ino } = await stat(statePath);
  const options = { ...unavailable, statePath, maxCycles: 1 };
  // These cycles must not even replace the state file with identical bytes.
  for (const unchanged of [
    { fetchWarnings: failFetch() },
    { dryRun: true },
    { now: at("invalid") },
    { quakeLimit: Number.NaN },
  ]) {
    const run = await watchLoop({ ...options, ...unchanged });
    if (Number.isNaN(unchanged.quakeLimit)) assert.equal(run.error?.kind, "invalid-input");
    else assert.equal(run.data?.lastOutcome?.status, "fetch-failed");
    assert.equal((await stat(statePath)).ino, ino);
    assert.equal((await readFile(statePath, "utf8")) === original, true);
  }

  const held = await pollOnce({ ...unavailable, prev });
  assert.equal(serializeState(prev) === original, true);
  assert.equal(held.status, "fetch-failed");
  assert.equal(held.failedSources.length, 6);
  assert.equal(held.nextState.warningsUnknownOrderObservedAt, observed);
  const expected = {
    ...prev,
    warningsUnknownOrderObservedAt: observed,
    pending: [{ ...entry, lastError: "x".repeat(MAX_PENDING_ERROR_CHARS) + "…[truncated]" }],
  };
  assert.equal(held.nextState.pending[0].lastError.length, expected.pending[0].lastError.length);
  assert.deepEqual(held.nextState, expected);
  const run = await watchLoop(options);
  assert.equal(run.ok, true, run.error?.message);
  assert.deepEqual((await loadStateFile(statePath)).data, expected);
  assert.equal(sent, 0);
});

test("Q-06: a pending diagnostic cut before a surrogate pair is stable when carried", async () => {
  const prefix = "x".repeat(MAX_PENDING_ERROR_CHARS - 1);
  const expected = prefix + "…[truncated]";
  const sink = createStdoutSink(() => {});
  const prev = {
    ...snapshotState([heavyRain], [quake1], new Date("2026-12-09T00:00:00Z")),
    pending: [pendingEntry({ sink: sink.name, sinkDestinationId: sink.destinationId })],
  };
  const options = {
    fetchWarnings: okWarnings([heavyRain]), fetchQuakes: okQuakes([quake1]),
    now: at("2026-12-09T01:00:00.000Z"), log: () => {},
  };
  const retry = await pollOnce({
    ...options, prev, sinks: [{ ...sink, send: async () => ({ ok: false, error: prefix + "😀tail" }) }],
  });
  assert.equal(retry.nextState.pending[0].lastError, expected);
  assert.equal(retry.nextState.pending[0].attempts, 2);
  const carried = await pollOnce({ ...options, prev: retry.nextState, sinks: [] });
  assert.deepEqual(carried.nextState.pending, retry.nextState.pending);
});

test("Q-06 slice 2: transient state-save failure is retried on a no-change cycle", async (t) => {
  // Success: a save that fails once is retried on the next cycle even
  // when nothing changed, so a later restart keeps warning continuity
  // (the clear is notified once, not swallowed by a fresh baseline).
  const dir = await mkdtemp(join(tmpdir(), "skj-watcher-save-retry-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const statePath = join(dir, "state.json");
  const printed = [];
  const logs = [];
  let blockSave = true;
  const run = await watchLoop({
    statePath,
    intervalSec: 60,
    maxCycles: 2,
    sinks: [createStdoutSink((line) => printed.push(line))],
    fetchWarnings: async () => {
      // A directory at the state path makes the cycle-1 save fail.
      if (blockSave) { blockSave = false; await mkdir(statePath); }
      return okWarnings([heavyRain])();
    },
    fetchQuakes: okQuakes([]),
    sleep: async () => { await rm(statePath, { recursive: true, force: true }); },
    log: (line) => logs.push(line),
  });
  assert.equal(run.ok, true, run.error?.message);
  assert.match(logs.join("\n"), /failed to save state/);
  assert.equal(printed.length, 0); // baseline stays silent
  const saved = await loadStateFile(statePath);
  assert.equal(saved.ok, true, saved.error?.message);
  assert.ok(saved.data, "state must be persisted by the no-change retry");
  assert.equal(Object.keys(saved.data.warnings).length, 1);

  // Restart after recovery: the clear is a real diff, delivered once.
  const restarted = await watchLoop({
    statePath,
    intervalSec: 60,
    maxCycles: 1,
    sinks: [createStdoutSink((line) => printed.push(line))],
    fetchWarnings: okWarnings([]),
    fetchQuakes: okQuakes([]),
    sleep: async () => {},
    log: () => {},
  });
  assert.equal(restarted.ok, true, restarted.error?.message);
  assert.equal(printed.length, 1);
  assert.match(printed[0], /解除/);
});

test("Q-06 slice 3: corrupt state at restart fails closed and is left untouched", async (t) => {
  // Success: a corrupt state file stops the loop before any fetch or
  // notification, and the file is preserved byte-for-byte for the
  // operator instead of being silently reset to a fresh baseline
  // (which would swallow clears and replay nothing).
  const dir = await mkdtemp(join(tmpdir(), "skj-watcher-corrupt-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const statePath = join(dir, "state.json");
  const corrupt = '{"version":1,"warnings":{broken';
  await writeFile(statePath, corrupt, "utf8");
  let fetches = 0;
  let sends = 0;
  const res = await watchLoop({
    statePath,
    intervalSec: 60,
    maxCycles: 1,
    sinks: [{ name: "counting", send: async () => { sends++; return { ok: true }; } }],
    fetchWarnings: async () => { fetches++; return okWarnings([])(); },
    fetchQuakes: async () => { fetches++; return okQuakes([])(); },
    sleep: async () => {},
    log: () => {},
  });
  assert.equal(res.ok, false);
  assert.equal(fetches, 0);
  assert.equal(sends, 0);
  assert.equal(await readFile(statePath, "utf8"), corrupt);
});

test("Q-06 slice 4: fetch outage across continuous cycles never fabricates a clear", async (t) => {
  // Success: across continuous cycles, a warnings-only outage and then
  // a total outage produce no notification and keep the warning state,
  // so the real clear after recovery is delivered exactly once and a
  // further no-change cycle does not repeat it. Counterexample: if an
  // outage cycle were treated as "no warnings", a false clear would
  // appear in the per-cycle counts below before recovery.
  const dir = await mkdtemp(join(tmpdir(), "skj-watcher-outage-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const statePath = join(dir, "state.json");
  const printed = [];
  const perCycle = [];
  let phase = 1;
  const outage = failFetch("outage");
  const run = await watchLoop({
    statePath,
    intervalSec: 60,
    maxCycles: 5,
    sinks: [createStdoutSink((line) => printed.push(line))],
    fetchWarnings: async () =>
      phase === 1 ? okWarnings([heavyRain])()
      : phase <= 3 ? outage()
      : okWarnings([])(),
    fetchQuakes: async () => (phase === 3 ? outage() : okQuakes([])()),
    fetchTsunami: async () => (phase === 3 ? outage() : okTsunami()()),
    fetchTyphoons: async () => (phase === 3 ? outage() : okTyphoons()()),
    fetchShortHeavyRain: async () =>
      phase === 3 ? outage() : okShortHeavyRain()(),
    fetchVolcano: async () => (phase === 3 ? outage() : okVolcano()()),
    sleep: async () => { perCycle.push(printed.length); phase++; },
    log: () => {},
  });
  assert.equal(run.ok, true, run.error?.message);
  // Cycles 1-4 snapshots at each sleep: baseline, partial outage and
  // total outage stay silent; recovery delivers the clear once.
  assert.deepEqual(perCycle, [0, 0, 0, 1]);
  // Cycle 5 (no change) must not duplicate the clear.
  assert.equal(printed.length, 1);
  assert.match(printed[0], /解除/);
  assert.match(printed[0], /大雨警報/);
  const saved = await loadStateFile(statePath);
  assert.equal(saved.ok, true, saved.error?.message);
  assert.deepEqual(saved.data.warnings, {});
});

test("Q-06 slice 6: delivery outage across restart retries once, never duplicates", async (t) => {
  // Success: a clear whose delivery fails is persisted in the state
  // file, survives a process restart (a fresh watchLoop reading that
  // file) while the sink is still down, and is delivered exactly
  // once when the sink recovers; a further restart does not repeat
  // it. Counterexample: if the pending entry were lost on restart or
  // replayed after success, the delivered list below would be empty
  // or hold the clear twice.
  const dir = await mkdtemp(join(tmpdir(), "skj-watcher-delivery-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const statePath = join(dir, "state.json");
  const { sink, delivered } = b2Sink();
  sink.down = true;
  let hour = 10;
  let warnings = [heavyRain];
  const loop = (maxCycles, advance) => watchLoop({
    statePath,
    intervalSec: 60,
    maxCycles,
    sinks: [sink],
    fetchWarnings: async () => bulletinWarnings(
      warnings, `2026-12-14T${hour}:00:00+09:00`, [kanagawaArea],
    )(),
    fetchQuakes: okQuakes([quake1]),
    now: () => new Date(`2026-12-14T${hour}:05:00.000Z`),
    sleep: async () => { advance(); },
    log: () => {},
  });

  // Baseline, then the clear fails to deliver and is queued on disk.
  const first = await loop(2, () => { hour = 11; warnings = []; });
  assert.equal(first.ok, true, first.error?.message);
  assert.deepEqual(delivered, []);
  const queued = await loadStateFile(statePath);
  assert.equal(queued.ok, true, queued.error?.message);
  assert.equal(queued.data.pending.length, 1);
  assert.equal(queued.data.pending[0].attempts, 1);

  // Restart with the sink still down: the retry fails in place
  // (attempts grow, nothing delivered); once it recovers mid-loop,
  // the queued clear is delivered exactly once and leaves the file.
  hour = 12;
  const second = await loop(2, () => { hour = 13; sink.down = false; });
  assert.equal(second.ok, true, second.error?.message);
  assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
  const drained = await loadStateFile(statePath);
  assert.equal(drained.ok, true, drained.error?.message);
  assert.equal(drained.data.pending, undefined);

  // A further restart on a newer covering bulletin repeats nothing.
  hour = 14;
  const third = await loop(1, () => {});
  assert.equal(third.ok, true, third.error?.message);
  assert.deepEqual(delivered, ["解除: 神奈川県: 大雨警報"]);
});

test("Q-06 slice 7: enqueueing at the queue cap drops only the oldest entry", async () => {
  // Success: when the outbox is already at MAX_PENDING_NOTIFICATIONS
  // and a new event also fails to deliver, the new entry is kept,
  // exactly the oldest queued entry is dropped and counted as
  // queue-full, and the queue never grows past the cap. This covers
  // the enqueue path; an over-full queue loaded from disk is covered
  // by the earlier cap test. Counterexample: silently discarding the
  // new event, or letting the queue exceed the cap, would break the
  // counts and boundary titles below.
  const pending = Array.from({ length: MAX_PENDING_NOTIFICATIONS }, (_, i) => {
    const entry = pendingEntry();
    return { ...entry, event: { ...entry.event, title: `queued-${i}` } };
  });
  const outcome = await pollOnce({
    prev: { ...snapshotState([heavyRain], []), pending },
    sinks: [{
      name: "new-sink",
      send: async () => ({ ok: false, error: "HTTP 500" }),
    }],
    fetchWarnings: okWarnings([heavyRain, strongWind]),
    fetchQuakes: okQuakes([]),
    now: at("2026-12-09T01:00:00.000Z"),
    log: () => {},
  });
  assert.deepEqual(outcome.events.map((e) => e.kind), ["warning-new"]);
  assert.equal(outcome.pendingNotifications, MAX_PENDING_NOTIFICATIONS);
  assert.equal(outcome.droppedNotifications, 1);
  assert.equal(outcome.droppedNotificationsByReason["queue-full"], 1);
  assert.equal(droppedReasonSum(outcome), outcome.droppedNotifications);
  assert.equal(outcome.nextState.pending[0].event.title, "queued-1");
  const last = outcome.nextState.pending.at(-1);
  assert.equal(last.sink, "new-sink");
  assert.match(last.event.title, /強風注意報/);
  assert.equal(last.attempts, 1);
});
