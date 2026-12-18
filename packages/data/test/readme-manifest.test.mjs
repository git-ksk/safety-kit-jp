import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("data README defers counts, retrieval date and row format to the manifest", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const manifest = JSON.parse(
    readFileSync(new URL("../data/manifest.json", import.meta.url), "utf8"),
  );
  assert.ok(readme.includes("data/manifest.json"));
  // Hard-coded counts/dates go stale on every weekly data update; the
  // manifest is the single source of truth.
  assert.ok(!readme.includes(manifest.counts.emergency.toLocaleString("en-US")));
  assert.ok(!readme.includes(manifest.counts.shelter.toLocaleString("en-US")));
  assert.ok(!readme.includes(manifest.retrievedAt.slice(0, 10)));
  assert.ok(!readme.includes("現在同梱中のデータは v1"));
});
