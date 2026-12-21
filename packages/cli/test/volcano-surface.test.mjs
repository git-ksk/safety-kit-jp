import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { main } from "../dist/index.js";

const FEED = "https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml";
const URL_FIXED = "https://www.data.jma.go.jp/developer/xml/data/20200522040325_0_VFVO50_010000.xml";
const entry = `<entry><title>噴火警報・予報</title><updated>2020-05-22T04:03:25Z</updated><link href="${URL_FIXED}"/></entry>`;
const atom = (entries = "") => `<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
const fixture = readFileSync(new URL("../../core/test/fixtures/45_01_01_200522_VFVO50.xml", import.meta.url), "utf8");

async function run(t, args, responses) {
  const output = [], errors = [], urls = [];
  const log = t.mock.method(console, "log", (...v) => output.push(v.join(" ")));
  const error = t.mock.method(console, "error", (...v) => errors.push(v.join(" ")));
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    urls.push(String(url));
    assert.equal(options.redirect, "error");
    const response = responses.get(String(url));
    if (response === undefined) throw new Error("unexpected offline request");
    return typeof response === "number" ? new Response(null, { status: response }) : new Response(response);
  });
  try {
    const status = await main(["volcano", ...args]);
    return { status, output: output.join("\n"), errors: errors.join("\n"), urls };
  } finally { log.mock.restore(); error.mock.restore(); fetch.mock.restore(); }
}

test("volcano CLI reads official worked XML with observation provenance and no active status", async (t) => {
  const r = await run(t, ["--json"], new Map([[FEED, atom(entry)], [URL_FIXED, fixture]]));
  assert.equal(r.status, 0, r.errors);
  assert.deepEqual(r.urls, [FEED, URL_FIXED]);
  const parsed = JSON.parse(r.output);
  assert.equal(parsed.data.bulletins[0].bulletin.eventId, "306");
  assert.equal(parsed.data.bulletins[0].source.url, URL_FIXED);
  assert.equal(parsed.data.bulletins[0].source.publishedAt, "2020-05-22T13:03:00+09:00");
  assert.equal(parsed.data.bulletins[0].bulletin.issuedAt, "2020-05-22T04:03:25Z");
  assert.match(parsed.data.interpretation, /現在の警報の有無や安全を示しません/);
  assert.ok(parsed.disclaimer);
});

test("volcano CLI empty is explicitly unconfirmed, unsupported VFVO50 cancellation fails closed, failure stays distinct", async (t) => {
  const empty = await run(t, ["--quiet"], new Map([[FEED, atom(entry.replace("噴火警報・予報", "降灰予報（定時）").replace("_VFVO50_", "_VFVO53_"))]]));
  assert.equal(empty.status, 0, empty.errors);
  assert.match(empty.output, /現在の警報は未確認/);
  const withdrawal = fixture.replace("<InfoType>発表</InfoType>", "<InfoType>取消</InfoType>");
  assert.notEqual(withdrawal, fixture);
  const cancelled = await run(t, ["--quiet"], new Map([[FEED, atom(entry)], [URL_FIXED, withdrawal]]));
  assert.equal(cancelled.status, 1);
  assert.match(cancelled.errors, /Unexpected or malformed JMA VFVO50 bulletin/);
  assert.doesNotMatch(cancelled.output, /対象火山:/);
  const fail = await run(t, ["--json"], new Map([[FEED, 503]]));
  assert.equal(fail.status, 1);
  assert.equal(JSON.parse(fail.output).ok, false);
  const bad = await run(t, ["--limit", "3"], new Map());
  assert.equal(bad.status, 2);
  assert.deepEqual(bad.urls, []);
});

test("volcano CLI keeps truncated history visible in human and JSON (Q-05 slice 13)", async (t) => {
  // Counterexample to "history shown is complete": 5 matching documents
  // exceed the default 4-document sample, so one stays unfetched and the
  // result must not read as the current warning state. The feed is synthetic
  // and reuses the existing worked XML fixture.
  const links = Array.from({ length: 5 }, (_, i) =>
    URL_FIXED.replace("_0_VFVO50_", `_${i}_VFVO50_`));
  const entries = links.map((href) =>
    `<entry><title>噴火警報・予報</title><updated>2020-05-22T04:03:25Z</updated><link href="${href}"/></entry>`,
  ).join("");
  const network = new Map([[FEED, atom(entries)],
    ...links.slice(0, 4).map((link) => [link, fixture])]);
  const human = await run(t, ["--quiet"], network);
  assert.equal(human.status, 0, human.errors);
  assert.deepEqual(human.urls, [FEED, ...links.slice(0, 4)]);
  assert.match(human.output, /噴火警報・予報の配信履歴: 4\/5件、未取得 1件/);
  assert.match(human.output, /電文未掲載・未取得・市町村の記載なしは現在の警報の有無や安全を示しません/);
  const json = await run(t, ["--json"], network);
  assert.equal(json.status, 0, json.errors);
  assert.deepEqual(json.urls, [FEED, ...links.slice(0, 4)]);
  const parsed = JSON.parse(json.output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.state, "bulletins-observed");
  assert.equal(parsed.data.matchingDocuments, 5);
  assert.equal(parsed.data.documentsFetched, 4);
  assert.equal(parsed.data.truncated, true);
  assert.equal(parsed.data.bulletins.length, 4);
  assert.match(parsed.data.interpretation, /現在の警報の有無や安全を示しません/);
  assert.ok(parsed.source && parsed.disclaimer);
});
