import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { main } from "../dist/index.js";

const FEED = "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml";
// Real 2026-08-13 Chiba issuance in both generations (see core tests).
// Observe two minutes after the feed timestamps so no entry is future-dated.
const fixtureNowMs = Date.parse("2026-08-13T09:30:00Z");
const modernXml = readFileSync(new URL(
  "../../core/test/fixtures/record-rain-vpbs50-20260813-chiba.xml", import.meta.url,
), "utf8");
const legacyXml = readFileSync(new URL(
  "../../core/test/fixtures/record-rain-vpoa50-20260813-chiba.xml", import.meta.url,
), "utf8");

async function run(t, args, network) {
  const output = [], errors = [], requests = [];
  const log = t.mock.method(console, "log", (...v) => output.push(v.join(" ")));
  const error = t.mock.method(console, "error", (...v) => errors.push(v.join(" ")));
  const fetch = t.mock.method(globalThis, "fetch", async (input, init) => {
    requests.push(String(input));
    assert.equal(init?.redirect, "error", "do not follow redirects");
    const body = network.get(String(input));
    if (body === undefined) throw new Error("unexpected offline request");
    return new Response(body);
  });
  const now = t.mock.method(Date, "now", () => fixtureNowMs);
  try {
    const code = await main(["short-heavy-rain", ...args]);
    return { code, text: output.join("\n"), errors: errors.join("\n"), requests };
  } finally {
    now.mock.restore();
    log.mock.restore();
    error.mock.restore();
    fetch.mock.restore();
  }
}

test("short-heavy-rain CLI keeps unchecked entries in both generations visible (Q-05 slice 15)", async (t) => {
  // Counterexample to "both generations were fully checked": 5 modern and
  // 5 legacy entries share one 8-document cap, so one entry of each
  // generation stays unfetched. Neither representation may read as a
  // complete check or as rain having ended. The feed is synthetic and
  // reuses the real paired bulletins at distinct serial URLs.
  const links = Array.from({ length: 10 }, (_, i) =>
    `https://www.data.jma.go.jp/developer/xml/data/20260813092815_${i}_` +
    `${i % 2 ? "VPOA50" : "VPBS50"}_120000.xml`);
  const entries = links.map((href, i) =>
    `<entry><title>気象情報</title><updated>2026-08-13T09:28:${String(15 + i).padStart(2, "0")}Z</updated><link href="${href}"/></entry>`,
  ).join("");
  const fetched = links.slice(2).reverse();
  const network = new Map([[FEED, `<feed>${entries}</feed>`],
    ...fetched.map((link) => [link, link.includes("VPBS50") ? modernXml : legacyXml])]);
  const human = await run(t, ["--quiet"], network);
  assert.equal(human.code, 0, human.errors);
  assert.deepEqual(human.requests, [FEED, ...fetched]);
  assert.match(human.text, /記録的短時間大雨の確認: 新形式 4\/5件（未取得 1件）、旧形式 4\/5件（未取得 1件）/);
  assert.match(human.text, /新旧の同一事象は未確認（個別の電文を表示）/);
  assert.match(human.text, /未掲載・取消は安全や降雨の終了を意味しません/);
  const json = await run(t, ["--json"], network);
  assert.equal(json.code, 0, json.errors);
  assert.deepEqual(json.requests, [FEED, ...fetched]);
  const parsed = JSON.parse(json.text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.state, "bulletins-in-feed");
  assert.deepEqual(
    [parsed.data.matchingEntries, parsed.data.fetched, parsed.data.uncheckedEntries,
      parsed.data.legacyMatchingEntries, parsed.data.legacyFetched,
      parsed.data.uncheckedLegacyEntries],
    [5, 4, 1, 5, 4, 1],
  );
  assert.equal(parsed.data.bulletins.length, 4);
  assert.equal(parsed.data.legacyBulletins.length, 4);
  assert.equal(parsed.data.crossGenerationIdentity.state, "unresolved");
  assert.match(parsed.data.interpretation, /未掲載・取消は安全や降雨の終了を意味しません/);
  assert.ok(parsed.source && parsed.disclaimer);
});
