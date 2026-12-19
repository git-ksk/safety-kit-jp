import assert from "node:assert/strict";
import { test } from "node:test";
import { createDiscordSink, createNtfySink, createSlackSink, formatEventMessage } from "../dist/index.js";

const url = "https://hooks.slack.com/services/TMOCK/BMOCK/SECRET-MOCK";
const event = {
  kind: "warning-new",
  key: "warning-test",
  urgency: "critical",
  locale: "ja",
  title: "テスト用の警報",
  body: "",
  occurredAt: "2026-12-10T11:00:00Z",
  source: {
    name: "気象庁",
    url: "https://example.invalid/bulletin.xml",
    retrievedAt: "2026-12-10T11:00:10Z",
  },
};

test("Slack preserves the exact-limit message and truncates only escaped body after the limit", async () => {
  const payloads = [];
  const sink = createSlackSink(url, {
    fetchFn: async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return new Response("ok");
    },
  }).data;
  const room = 4000 - formatEventMessage(event).length;
  assert.equal((await sink.send({ ...event, body: "a".repeat(room - 4) + "<" })).ok, true);
  assert.equal(payloads[0].text.length, 4000);
  assert.match(payloads[0].text, /&lt;\n/);
  assert.doesNotMatch(payloads[0].text, /本文を省略/);

  assert.equal((await sink.send({ ...event, body: "😺<".repeat(room) })).ok, true);
  const { text } = payloads[1];
  assert.ok(text.length <= 4000);
  assert.doesNotMatch(text, /[\uD800-\uDFFF]/u);
  assert.match(text, /【重大】テスト用の警報/);
  assert.match(text, /本文を省略/);
  assert.match(text, /発表・発生時刻: 2026-12-10T11:00:00Z/);
  assert.match(text, /出典: 気象庁 https:\/\/example\.invalid\/bulletin\.xml/);
  assert.match(text, /取得時刻: 2026-12-10T11:00:10Z/);
  assert.match(text, /公式の緊急速報の代替ではありません/);
});

test("Slack never posts events with invalid attribution or invalid locale", async () => {
  let attempted = 0;
  const sink = createSlackSink(url, {
    fetchFn: async () => { attempted++; return new Response("ok"); },
  }).data;
  for (const invalid of [
    { ...event, source: { ...event.source, name: "" } },
    { ...event, source: { ...event.source, retrievedAt: "invalid" } },
    { ...event, source: { ...event.source, url: "" } },
    { ...event, locale: "invalid" },
  ]) {
    assert.equal((await sink.send(invalid)).ok, false);
  }
  assert.equal(attempted, 0);
});

test("Slack uses bounded fallback for missing, invalid and overflowing Retry-After", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  for (const value of [null, "-1", "later", "9".repeat(30)]) {
    const start = now;
    let calls = 0;
    const sink = createSlackSink(url, {
      fetchFn: async () => {
        calls++;
        return calls === 1
          ? new Response(null, { status: 429, headers: value === null ? {} : { "Retry-After": value } })
          : new Response("ok");
      },
    }).data;
    assert.equal((await sink.send(event)).ok, false);
    now = start + 59_999;
    assert.equal((await sink.send(event)).ok, false);
    assert.equal(calls, 1);
    now++;
    assert.equal((await sink.send(event)).ok, true);
    assert.equal(calls, 2);
  }
});

test("Slack 429 with unreadable Retry-After still defers (Q-09)", async () => {
  let calls = 0;
  let cancels = 0;
  const sink = createSlackSink(url, {
    fetchFn: async () => {
      calls++;
      return {
        ok: false,
        status: 429,
        headers: { get() { throw new Error("headers boom"); } },
        body: { cancel: async () => { cancels += 1; } },
      };
    },
  }).data;
  const first = await sink.send(event);
  assert.equal(first.ok, false);
  assert.match(first.error, /429 \(rate limited\)/);
  assert.equal(cancels, 1);
  // The bounded fallback deferral is in effect: no second fetch.
  const second = await sink.send(event);
  assert.equal(second.ok, false);
  assert.equal(second.deferred, true);
  assert.equal(calls, 1);
});

test("Slack acknowledgement body is read with a size cap (Q-09)", async () => {
  const send = (body) =>
    createSlackSink(url, {
      fetchFn: async () => new Response(body),
    }).data.send(event);
  // The real acknowledgement, with or without surrounding space,
  // still counts as delivered.
  assert.equal((await send("ok")).ok, true);
  assert.equal((await send(" ok\n")).ok, true);
  // An oversized body is not an acknowledgement, however it starts:
  // it must not be read unbounded into memory nor counted delivered.
  assert.equal((await send("ok" + "x".repeat(100_000))).ok, false);
  assert.equal((await send("x".repeat(100_000))).ok, false);
});

test("Slack byte limit includes UTF-8 whitespace and accepts the exact edge (Q-09)", async () => {
  const send = (body) => createSlackSink(url, { fetchFn: async () => new Response(body) }).data.send(event);
  assert.equal((await send("ok" + " ".repeat(1022))).ok, true);
  assert.equal((await send("ok" + " ".repeat(1023))).ok, false);
  assert.equal((await send("ok" + "　".repeat(341))).ok, false);
});

test("Slack expects a stream and treats an ordinary late acknowledgement as timed out (Q-09)", async () => {
  let textCalls = 0;
  const noStream = createSlackSink(url, {
    fetchFn: async () => ({ ok: true, status: 200, text: async () => { textCalls++; return "ok"; } }),
  }).data;
  assert.equal((await noStream.send(event)).ok, false);
  assert.equal(textCalls, 0);
  let ackTimer;
  let cancelled = false;
  const delayed = createSlackSink(url, {
    timeoutMs: 25,
    fetchFn: async () => new Response(new ReadableStream({
      start(controller) {
        ackTimer = setTimeout(() => {
          controller.enqueue(new TextEncoder().encode("ok"));
          controller.close();
        }, 250);
      },
      cancel() {
        cancelled = true;
        clearTimeout(ackTimer);
      },
    })),
  }).data;
  try {
    assert.deepEqual(await delayed.send(event), { ok: false, error: "Slack webhook request failed: timeout" });
    assert.equal(cancelled, true);
  } finally {
    clearTimeout(ackTimer);
  }
});

test("Slack timeout initialization still fails by value for a non-integer delay", async () => {
  const sink = createSlackSink(url, {
    timeoutMs: 1.5,
    fetchFn: async () => assert.fail("must not post with an invalid runtime timeout"),
  }).data;
  assert.deepEqual(await sink.send(event), { ok: false, error: "Slack webhook request failed" });
});

test("HTTP sinks cancel unread response bodies on every path (Q-09)", async () => {
  let cancels = 0;
  const unread = (fields) => ({
    type: "basic",
    headers: { get: () => null },
    body: { cancel: async () => { cancels += 1; } },
    ...fields,
  });
  const send = async (make, fields) => {
    const sink = make(async () => unread(fields));
    assert.equal(sink.ok, true);
    return sink.data.send(event);
  };
  const ntfy = (fetchFn) => createNtfySink("https://ntfy.example.invalid/topic", { fetchFn });
  const discord = (fetchFn) => createDiscordSink("https://discord.example.invalid/hook", { fetchFn });
  const slack = (fetchFn) => createSlackSink(url, { fetchFn });

  assert.equal((await send(ntfy, { ok: true, status: 200 })).ok, true);
  assert.equal((await send(discord, { ok: true, status: 204 })).ok, true);
  assert.equal((await send(ntfy, { ok: false, status: 500 })).ok, false);
  assert.equal((await send(discord, { ok: false, status: 302 })).ok, false);
  assert.equal((await send(slack, { ok: false, status: 429 })).ok, false);
  // Slack 204 is not an ack: refused as before, body still cancelled.
  assert.equal((await send(slack, { ok: true, status: 204 })).ok, false);
  assert.equal(cancels, 6);

  // A normal Slack "ok" ack is still read and accepted.
  const ackSink = createSlackSink(url, { fetchFn: async () => new Response("ok") }).data;
  assert.equal((await ackSink.send(event)).ok, true);
});

test("Slack ack cancel/releaseLock failure does not mask the delivery result (Q-09)", async () => {
  // Normal ack still accepted as before.
  const normal = createSlackSink(url, { fetchFn: async () => new Response("ok") }).data;
  assert.equal((await normal.send(event)).ok, true);
  for (const cancel of [() => { throw new Error("boom"); }, () => undefined]) {
    let released = 0;
    const sink = createSlackSink(url, {
      fetchFn: async () => ({
        type: "basic", ok: true, status: 200, headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value: new Uint8Array(2048) }),
            cancel,
            releaseLock: () => { released += 1; throw new Error("cleanup"); },
          }),
        },
      }),
    }).data;
    const result = await sink.send(event);
    assert.equal(result.ok, false);
    assert.match(result.error, /delivery not acknowledged/);
    assert.equal(released, 1);
  }
});

test("HTTP sinks never count contradictory response metadata as delivered (Q-09)", async () => {
  let cancels = 0;
  const body = { cancel: async () => { cancels += 1; } };
  const ntfy = (fetchFn) => createNtfySink("https://ntfy.example.invalid/topic", { fetchFn }).data;
  // Normal lightweight and real responses still deliver as before.
  assert.equal((await ntfy(async () => ({ ok: true, status: 200, body })).send(event)).ok, true);
  assert.equal((await ntfy(async () => new Response(null, { status: 204 })).send(event)).ok, true);
  const malformed = [
    { ok: true, status: 500, body }, // would previously count as delivered
    { ok: false, status: 200, body },
    { ok: true, body },
    { ok: true, status: 200.5, body },
    { ok: true, status: "200", body },
    { ok: true, status: 200, redirected: "yes", body },
    null,
    "ok",
  ];
  for (const response of malformed) {
    const result = await ntfy(async () => response).send(event);
    assert.equal(result.ok, false, JSON.stringify(response));
    assert.match(result.error, /malformed response/);
  }
  // Throwing metadata getters fail closed instead of escaping send().
  const throwing = { body };
  Object.defineProperty(throwing, "ok", { get() { throw new Error("ok boom"); } });
  const thrown = await ntfy(async () => throwing).send(event);
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /malformed response/);
  // A followed redirect is refused even when the final status is 200:
  // delivery to some other destination is not delivery to this one.
  const redirected = await ntfy(async () => ({ ok: true, status: 200, redirected: true, body })).send(event);
  assert.equal(redirected.ok, false);
  assert.match(redirected.error, /redirect refused/);
  // Metadata is read once: a status that changes on re-read cannot
  // turn the first (failing) snapshot into a success.
  let reads = 0;
  const shifting = { ok: false, body };
  Object.defineProperty(shifting, "status", { get() { reads += 1; return reads === 1 ? 500 : 200; } });
  const shifted = await ntfy(async () => shifting).send(event);
  assert.equal(shifted.ok, false);
  assert.match(shifted.error, /HTTP 500/);
  assert.equal(reads, 1);
  assert.ok(cancels >= malformed.length);
});


test("HTTP sink response types agree with delivery status (Q-09)", async () => {
  const send = (response) => createNtfySink("https://ntfy.example.invalid/topic", {
    fetchFn: async () => response,
  }).data.send(event);

  for (const type of [undefined, "basic", "cors", "default"]) {
    assert.equal((await send({ ok: true, status: 204, type })).ok, true);
  }
  for (const type of ["error", "opaque", "opaqueredirect", "unknown", ""]) {
    const result = await send({ ok: true, status: 204, type });
    assert.equal(result.ok, false, type);
    assert.match(result.error, /malformed response/);
  }

  const networkError = await send(Response.error());
  assert.equal(networkError.ok, false);
  assert.match(networkError.error, /HTTP 0$/);
  const opaque = await send({ ok: false, status: 0, type: "opaque" });
  assert.equal(opaque.ok, false);
  assert.match(opaque.error, /HTTP 0$/);
  const opaqueRedirect = await send({ ok: false, status: 0, type: "opaqueredirect" });
  assert.equal(opaqueRedirect.ok, false);
  assert.match(opaqueRedirect.error, /redirect refused/);
});

test("Slack invalid response type neither installs cooldown nor consumes an ACK (Q-09)", async () => {
  let calls = 0;
  let cancelCalls = 0;
  let ackReads = 0;
  let retryAfterReads = 0;
  const responses = [
    {
      ok: false, status: 429, type: "opaque",
      headers: { get() { retryAfterReads++; return "60"; } },
      body: { cancel() { cancelCalls++; } },
    },
    {
      ok: true, status: 200, type: "error",
      body: { cancel() { cancelCalls++; }, getReader() { ackReads++; throw new Error("bad read"); } },
    },
    new Response("ok"),
  ];
  const sink = createSlackSink(url, { fetchFn: async () => responses[calls++] }).data;
  for (let i = 0; i < 2; i++) {
    const result = await sink.send(event);
    assert.equal(result.ok, false);
    assert.match(result.error, /malformed response/);
    assert.notEqual(result.deferred, true);
  }
  assert.equal((await sink.send(event)).ok, true);
  assert.equal(calls, 3);
  assert.equal(cancelCalls, 2);
  assert.equal(ackReads, 0);
  assert.equal(retryAfterReads, 0);
});
