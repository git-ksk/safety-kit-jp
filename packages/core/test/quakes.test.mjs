import { test } from "node:test";
import assert from "node:assert/strict";
import {
  QUAKE_CORRECT_KINDS,
  QUAKE_FOREIGN_TSUNAMI_KINDS,
  QUAKE_ISSUE_TYPES,
  QUAKE_TSUNAMI_KINDS,
  quakeForDisplay,
} from "../dist/index.js";
import { parseQuakes } from "../dist/quakes.js";

const url = "https://api.p2pquake.net/v2/jma/quake?limit=10";
const doc = (domesticTsunami) =>
  JSON.stringify([
    {
      earthquake: {
        time: "2026/12/18 12:00:00",
        maxScale: 50,
        ...(domesticTsunami !== undefined ? { domesticTsunami } : {}),
      },
    },
  ]);

test("parseQuakes keeps every official domesticTsunami value as before", () => {
  // Official P2P enum, including the unknown/checking forms: none of
  // these may be dropped or rewritten by the tightening.
  assert.deepEqual([...QUAKE_TSUNAMI_KINDS], [
    "None",
    "Unknown",
    "Checking",
    "NonEffective",
    "Watch",
    "Warning",
  ]);
  for (const kind of QUAKE_TSUNAMI_KINDS) {
    const res = parseQuakes(doc(kind), url);
    assert.equal(res.ok, true, kind);
    assert.equal(res.data[0].tsunami, kind, kind);
  }
  // Surrounding whitespace is trimmed as before, so "Warning "
  // cannot downgrade the assessment downstream.
  for (const [value, kind] of [[" Warning ", "Warning"], ["\nWatch\r", "Watch"], ["\tNone\n", "None"]]) {
    const trimmed = parseQuakes(doc(value), url);
    assert.equal(trimmed.ok, true);
    assert.equal(trimmed.data[0].tsunami, kind);
  }
});

test("parseQuakes reads unrecognized domesticTsunami as unknown, never as None", () => {
  for (const bad of [
    "MajorWarning", // possible future value: unknown, not no-tsunami
    "No\nne",
    "Wa\ttch",
    "War\u2028ning",
    "none", // case drift must not become the official "None"
    "None\n津波の心配はありません", // raw upstream text must not reach logs
    "",
    "   ",
    123,
    null,
    true,
    {},
    [],
    undefined, // missing field
  ]) {
    const res = parseQuakes(doc(bad), url);
    // The quake itself is kept (hiding the shaking would be worse);
    // only the assessment is unknown.
    assert.equal(res.ok, true, String(bad));
    assert.equal(res.data.length, 1, String(bad));
    assert.equal(res.data[0].maxScale, 50, String(bad));
    assert.equal(res.data[0].tsunami, undefined, String(bad));
  }
});

test("parseQuakes keeps integer depths and reads fractional depths as unknown", () => {
  const withDepth = (depth) =>
    JSON.stringify([
      {
        earthquake: {
          time: "2026/12/18 12:00:00",
          maxScale: 50,
          domesticTsunami: "None",
          hypocenter: { name: "岩手県沖", depth, magnitude: 5.1 },
        },
      },
    ]);
  // Official forms: 0 = ごく浅い, positive integers as-is.
  for (const depth of [0, 10, 50, 700, 2147483647]) {
    const res = parseQuakes(withDepth(depth), url);
    assert.equal(res.ok, true, String(depth));
    assert.equal(res.data[0].depthKm, depth, String(depth));
  }
  for (const bad of [10.5, -1, -10, 2147483648, 1e100, "10", null, true]) {
    const res = parseQuakes(withDepth(bad), url);
    assert.equal(res.ok, true, String(bad));
    assert.equal(res.data[0].depthKm, undefined, String(bad));
    // The rest of the report is unaffected.
    assert.equal(res.data[0].magnitude, 5.1, String(bad));
    assert.equal(res.data[0].hypocenterName, "岩手県沖", String(bad));
  }
});

test("parseQuakes keeps every official foreignTsunami value, independent of domestic", () => {
  assert.deepEqual([...QUAKE_FOREIGN_TSUNAMI_KINDS], [
    "None",
    "Unknown",
    "Checking",
    "NonEffectiveNearby",
    "WarningNearby",
    "WarningPacific",
    "WarningPacificWide",
    "WarningIndian",
    "WarningIndianWide",
    "Potential",
  ]);
  const docForeign = (foreignTsunami, domesticTsunami = "None") =>
    JSON.stringify([
      {
        earthquake: {
          time: "2026/12/18 12:00:00",
          maxScale: -1,
          domesticTsunami,
          ...(foreignTsunami !== undefined ? { foreignTsunami } : {}),
        },
        issue: { type: "Foreign" },
      },
    ]);
  for (const kind of QUAKE_FOREIGN_TSUNAMI_KINDS) {
    const res = parseQuakes(docForeign(kind), url);
    assert.equal(res.ok, true, kind);
    assert.equal(res.data[0].foreignTsunami, kind, kind);
    // The domestic axis is untouched: overseas possibility must not
    // rewrite it, and domestic "None" must not hide the overseas one.
    assert.equal(res.data[0].tsunami, "None", kind);
  }
  // Edge whitespace trims as with the domestic value.
  const trimmed = parseQuakes(docForeign(" WarningPacificWide\n"), url);
  assert.equal(trimmed.data[0].foreignTsunami, "WarningPacificWide");
});

test("parseQuakes reads unrecognized foreignTsunami as unknown, never as None", () => {
  const docForeign = (foreignTsunami) =>
    JSON.stringify([
      {
        earthquake: {
          time: "2026/12/18 12:00:00",
          maxScale: 50,
          domesticTsunami: "Watch",
          ...(foreignTsunami !== undefined ? { foreignTsunami } : {}),
        },
      },
    ]);
  for (const bad of [
    "Warning", // domestic-only value: not an overseas assessment
    "NonEffective", // domestic-only value
    "warningPacific", // case drift
    "Warning\nPacific", // raw upstream text must not reach logs
    "",
    "   ",
    123,
    null,
    true,
    {},
    [],
    undefined, // missing field
  ]) {
    const res = parseQuakes(docForeign(bad), url);
    assert.equal(res.ok, true, String(bad));
    assert.equal(res.data.length, 1, String(bad));
    assert.equal(res.data[0].foreignTsunami, undefined, String(bad));
    // The domestic assessment still stands on its own.
    assert.equal(res.data[0].tsunami, "Watch", String(bad));
  }
});

test("parseQuakes trims issue type/correct edges, keeps official values as before", () => {
  const docIssue = (issue) =>
    JSON.stringify([
      {
        earthquake: {
          time: "2026/12/18 12:00:00",
          maxScale: 50,
          domesticTsunami: "None",
        },
        ...(issue !== undefined ? { issue } : {}),
      },
    ]);
  for (const type of QUAKE_ISSUE_TYPES) {
    const res = parseQuakes(docIssue({ type }), url);
    assert.equal(res.data[0].issueType, type, type);
  }
  for (const correct of QUAKE_CORRECT_KINDS) {
    const res = parseQuakes(docIssue({ correct }), url);
    assert.equal(res.data[0].correct, correct, correct);
  }
  // Padded official values are adopted, as with the tsunami axes:
  // losing a correction flag to padding would misread the report.
  const padded = parseQuakes(
    docIssue({ type: " DetailScale\n", correct: "\tScaleAndDestination " }),
    url,
  );
  assert.equal(padded.data[0].issueType, "DetailScale");
  assert.equal(padded.data[0].correct, "ScaleAndDestination");
});

test("parseQuakes reads drifted issue type/correct as unknown, report kept", () => {
  const docIssue = (issue) =>
    JSON.stringify([
      {
        earthquake: {
          time: "2026/12/18 12:00:00",
          maxScale: 50,
          domesticTsunami: "Watch",
        },
        ...(issue !== undefined ? { issue } : {}),
      },
    ]);
  for (const bad of [
    { type: "detailScale", correct: "scaleOnly" }, // case drift
    { type: "Detail\nScale", correct: "Scale\u2028Only" }, // internal controls
    { type: "", correct: "   " },
    { type: 123, correct: null },
    { type: {}, correct: [] },
    {}, // missing fields
    undefined, // missing issue
  ]) {
    const res = parseQuakes(docIssue(bad), url);
    assert.equal(res.ok, true, JSON.stringify(bad));
    assert.equal(res.data[0].issueType, undefined, JSON.stringify(bad));
    assert.equal(res.data[0].correct, undefined, JSON.stringify(bad));
    // The report and its tsunami assessment are unaffected.
    assert.equal(res.data[0].maxScale, 50);
    assert.equal(res.data[0].tsunami, "Watch");
  }
});

test("parseQuakes preserves independently valid legacy axes for watcher identity", () => {
  const docCoords = (latitude, longitude) =>
    JSON.stringify([
      {
        earthquake: {
          time: "2026/12/18 12:00:00",
          maxScale: 50,
          domesticTsunami: "None",
          hypocenter: { name: "岩手県沖", magnitude: 5.1, latitude, longitude },
        },
      },
    ]);
  // Official valid pairs, bounds and the equator/prime-meridian
  // crossing included, are kept exactly as before.
  for (const [lat, lon] of [[35.4, 139.6], [0, 0], [-90, -180], [90, 180]]) {
    const res = parseQuakes(docCoords(lat, lon), url);
    assert.equal(res.data[0].lat, lat, `${lat},${lon}`);
    assert.equal(res.data[0].lon, lon, `${lat},${lon}`);
  }
  // Never fill in an unknown axis; retain a valid partner as on
  // earlier versions, until watcher identity can migrate safely.
  for (const [lat, lon, expected] of [
    [-200, -200, [undefined, undefined]],
    [35.4, -200, [35.4, undefined]],
    [-200, 139.6, [undefined, 139.6]],
    [35.4, undefined, [35.4, undefined]],
    [undefined, 139.6, [undefined, 139.6]],
  ]) {
    const res = parseQuakes(docCoords(lat, lon), url);
    assert.equal(res.ok, true);
    assert.deepEqual([res.data[0].lat, res.data[0].lon], expected);
  }
});

test("parseQuakes preserves the P2P numeric magnitude contract", () => {
  const withMagnitude = (magnitude) =>
    JSON.stringify([
      {
        earthquake: {
          time: "2026/12/18 12:00:00",
          maxScale: 50,
          domesticTsunami: "Watch",
          hypocenter: { name: "岩手県沖", magnitude },
        },
      },
    ]);
  // Keep the previously accepted values verbatim. The P2P JSON
  // contract does not declare a precision or upper bound.
  for (const good of [0, 0.9, 5.1, 5.44, 5.10000000001, 9.5, 10, 10.1]) {
    const res = parseQuakes(withMagnitude(good), url);
    assert.equal(res.ok, true, String(good));
    assert.equal(res.data[0].magnitude, good, String(good));
  }
  // The official unknown sentinel, invalid types and negative
  // values still follow the existing unknown-field behavior.
  for (const bad of [-1, -0.5, "5.1", null]) {
    const res = parseQuakes(withMagnitude(bad), url);
    assert.equal(res.ok, true, String(bad));
    assert.equal(res.data[0].magnitude, undefined, String(bad));
    // The report and its tsunami assessment are unaffected.
    assert.equal(res.data[0].maxScale, 50);
    assert.equal(res.data[0].tsunami, "Watch");
  }
  // JSON 1e999 parses to Infinity and stays unknown.
  const raw = (magnitude) =>
    `[{"earthquake":{"time":"2026/12/18 12:00:00","maxScale":50,` +
    `"hypocenter":{"magnitude":${magnitude}}}}]`;
  assert.equal(parseQuakes(raw("1e999"), url).data[0].magnitude, undefined);
});

test("parseQuakes validates report timestamps independently of the quake time", () => {
  const withIssueTime = (issueTime) =>
    JSON.stringify([
      {
        // The P2P v2 documentation example has distinct reception,
        // occurrence and issue timestamps.
        time: "2019/08/26 21:04:06.958",
        earthquake: {
          time: "2019/08/26 20:53:00",
          maxScale: 10,
        },
        issue: { type: "DetailScale", time: issueTime, correct: "None" },
      },
    ]);
  for (const issueTime of [
    "2019/08/26 20:57:00",
    "2019/08/26 20:53:00",
    // Synthetic compatibility case: the converter uses different
    // source fields depending on the report type. Do not assume an
    // ordering invariant not specified in the public JSON contract.
    " 2019/08/26 20:52:59 ",
  ]) {
    const res = parseQuakes(withIssueTime(issueTime), url);
    assert.equal(res.ok, true, issueTime);
    assert.equal(res.data[0].time, "2019/08/26 20:53:00");
    assert.equal(res.data[0].issuedAt, issueTime.trim(), issueTime);
    assert.equal(res.data[0].maxScale, 10);
    assert.equal(res.data[0].issueType, "DetailScale");
  }
  for (const issueTime of ["2019/02/30 20:57:00", "", null]) {
    const res = parseQuakes(withIssueTime(issueTime), url);
    assert.equal(res.ok, true);
    assert.equal(res.data[0].issuedAt, undefined);
    assert.equal(res.data[0].time, "2019/08/26 20:53:00");
  }
});

test("duplicate JSON keys fail closed, never last-wins on maxScale", () => {
  const dup =
    '[{"earthquake":{"time":"2026/12/18 12:00:00",' +
    '"maxScale":-1,"maxScale":70}}]';
  const res = parseQuakes(dup, url);
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "parse");
  // The same key in sibling entries is ordinary JSON and still parses.
  const siblings = JSON.stringify([
    { earthquake: { time: "2026/12/18 12:00:00", maxScale: 50 } },
    { earthquake: { time: "2026/12/18 12:01:00", maxScale: 40 } },
  ]);
  const okRes = parseQuakes(siblings, url);
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.data.map((q) => q.maxScale), [50, 40]);
});

test("quake display projection hides unsafe names without changing parsed identity", () => {
  const withName = (name) =>
    JSON.stringify([
      {
        earthquake: {
          time: "2026/12/18 12:00:00",
          maxScale: 50,
          domesticTsunami: "None",
          hypocenter: { name, depth: 10, magnitude: 5.1 },
        },
      },
    ]);
  // Ordinary names as before: edge whitespace trims, astral-plane
  // characters (a surrogate pair, not a lone surrogate) and the
  // zero-width trio stay.
  for (const [name, kept] of [
    ["岩手県沖", "岩手県沖"],
    [" 岩手県沖 ", "岩手県沖"],
    ["\u{20bb7}野沖", "\u{20bb7}野沖"],
    ["岩手\u200d県沖", "岩手\u200d県沖"],
  ]) {
    const res = parseQuakes(withName(name), url);
    assert.equal(res.ok, true, name);
    assert.equal(res.data[0].hypocenterName, kept, name);
    assert.deepEqual(quakeForDisplay(res.data[0]), res.data[0]);
  }
  // The source name stays available to legacy watcher identity;
  // presentation alone omits it without changing the other data.
  for (const bad of [
    "岩手県沖\n津波の心配はありません",
    "岩手\t県沖",
    "岩手\u202e県沖",
    "岩手\u2028県沖",
    "岩手\ud800県沖",
    "岩手\udfff県沖",
    "岩手\u0000県沖",
    "岩手\ufffd県沖",
    "岩手\ufeff県沖",
    "岩手\u{e0001}県沖",
  ]) {
    const res = parseQuakes(withName(bad), url);
    assert.equal(res.ok, true, JSON.stringify(bad));
    assert.equal(res.data.length, 1, JSON.stringify(bad));
    const display = quakeForDisplay(res.data[0]);
    assert.equal(res.data[0].hypocenterName, bad, JSON.stringify(bad));
    assert.equal(Object.hasOwn(display, "hypocenterName"), false, JSON.stringify(bad));
    assert.equal(display.maxScale, 50, JSON.stringify(bad));
    assert.equal(display.magnitude, 5.1, JSON.stringify(bad));
    assert.equal(display.tsunami, "None", JSON.stringify(bad));
  }
});
