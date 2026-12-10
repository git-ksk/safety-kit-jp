import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeVolcanoHistory as summarize } from "../dist/volcano-history.js";

const instant = n => `2026-12-01T00:00:0${n}Z`;
const now = Date.parse(instant(9));
const notice = (code, name) => ({ area: { code, name }, kind: { code: "41", name: "警報" } });
function entry(code, time, feedTime, status = "issued") {
  const issuedAt = instant(time);
  const title = status === "withdrawn" ? "電文取消" : "噴火警報・予報";
  const common = { eventId: code, title, issuedAt, status };
  const bulletin = status === "withdrawn" ? common : {
    ...common, editorialOffice: "気象庁本庁", reportDateTime: issuedAt, volcano: notice(code, `火山${code}`), municipalities: [notice("2021900", "同一市町村")],
  };
  return { bulletin, feedUpdatedAt: instant(feedTime), source: { name: "気象庁", url: "https://example.invalid", retrievedAt: instant(9) } };
}
function sample(bulletins, truncated = false) {
  return { state: bulletins.length ? "bulletins-observed" : "no-bulletin-in-feed", feedEntriesChecked: 10,
    matchingDocuments: bulletins.length + Number(truncated), documentsFetched: bulletins.length, nonOperationalSkipped: 0,
    truncated, interpretation: "", bulletins };
}
test("groups by volcano despite shared municipality; never represents active state", () => {
  const earlier = entry("306", 2, 3);
  const correction = entry("306", 4, 5, "corrected");
  const otherVolcano = entry("315", 1, 2);
  assert.deepEqual(summarize(sample([earlier, otherVolcano, correction], true), now), {
    scope: "inspected-transmissions-only", truncated: true,
    byVolcano: [{ eventId: "306", kind: "observed", entry: correction }, { eventId: "315", kind: "observed", entry: otherVolcano }],
  });
  assert.deepEqual(summarize(sample([]), now).byVolcano, []);
});
test("later withdrawal is preserved, never substitutes old warning or explicit release", () => {
  const before = entry("306", 1, 2);
  const withdrawal = entry("306", 5, 6, "withdrawn");
  assert.deepEqual(summarize(sample([before, withdrawal]), now).byVolcano,
    [{ eventId: "306", kind: "withdrawal-observed", entry: withdrawal }]);
  const release = entry("306", 7, 8);
  release.bulletin.volcano.kind = { code: "12", name: "噴火予報（警報解除）" };
  assert.deepEqual(summarize(sample([before, withdrawal, release]), now).byVolcano,
    [{ eventId: "306", kind: "observed", entry: release }]);
});
test("withholds ambiguous equal-time, inverted feed, and invalid/future dates", () => {
  const normal = entry("306", 3, 5);
  const withdrawal = entry("306", 3, 6, "withdrawn");
  const invertedEarlier = entry("306", 2, 7);
  const invalid = { ...normal, feedUpdatedAt: "2026-02-31T00:00:00Z" };
  for (const [rows, nowMs, reason] of [
    [[normal, withdrawal], now, "simultaneous-transmissions"],
    [[normal, invertedEarlier], now, "inconsistent-order"],
    [[normal, invalid], now, "invalid-time"],
    [[normal], Date.parse(instant(4)), "invalid-time"],
  ]) {
    assert.deepEqual(summarize(sample(rows), nowMs).byVolcano, [{ eventId: "306", kind: "ambiguous", reason }]);
  }
});
test("a later correction from a different editorial series cannot supersede an earlier report", () => {
  const publication = entry("306", 3, 4);
  const correction = entry("306", 5, 6, "corrected");
  correction.bulletin.editorialOffice = "別の発表官署";
  assert.deepEqual(summarize(sample([correction, publication]), now).byVolcano,
    [{ eventId: "306", kind: "ambiguous", reason: "editorial-series-unresolved" }]);
});
