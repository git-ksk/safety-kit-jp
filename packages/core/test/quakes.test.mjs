import { test } from "node:test";
import assert from "node:assert/strict";
import { QUAKE_TSUNAMI_KINDS } from "../dist/index.js";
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
