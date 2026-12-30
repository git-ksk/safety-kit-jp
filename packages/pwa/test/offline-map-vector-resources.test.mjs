import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { buildOfflineVectorResourceList } from "../experiments/offline-map/offline-map-vector-resources.mjs";

const host = "https://tiles.openfreemap.org";
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 14,
});
const style = {
  version: 8,
  sources: { openmaptiles: { type: "vector", url: `${host}/planet` } },
  sprite: `${host}/sprites/ofm_f384/ofm`,
  glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
  layers: [
    { id: "background", type: "background" },
    { id: "place", type: "symbol",
      layout: { "text-font": ["Noto Sans Regular"] } },
    { id: "road", type: "symbol",
      layout: { "text-font": ["Noto Sans Bold"] } },
    { id: "water", type: "symbol",
      layout: { "text-font": ["Noto Sans Regular"] } },
  ],
};
const tilejson = {
  tilejson: "3.0.0",
  tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
  attribution: "© OpenMapTiles Data from OpenStreetMap",
  minzoom: 0, maxzoom: 14,
};
const build = (extra = {}) =>
  buildOfflineVectorResourceList({ plan, style, tilejson, ...extra });

test("offline vector resources: exact list for a confirmed-area plan", () => {
  const result = build();
  assert.equal(result.built, true);
  assert.equal(result.reason, null);
  assert.deepEqual(result.fontstacks,
    ["Noto Sans Bold", "Noto Sans Regular"]);
  assert.equal(result.sourceMaxZoom, 14);
  const byKind = kind => result.resources.filter(r => r.kind === kind);
  assert.equal(byKind("style").length, 1);
  assert.equal(byKind("sprite").length, 4);
  // 85 required Japanese blocks per fontstack (slice 13).
  assert.equal(byKind("glyph").length, 170);
  assert.equal(byKind("tile").length, plan.tileCount);
  assert.ok(byKind("glyph").some(
    r => r.id === "Noto Sans Regular/12288-12543"));
  assert.ok(byKind("glyph").every(r => r.url.startsWith(`${host}/fonts/`)));
  assert.ok(result.resources.every(
    r => r.url.startsWith(`${host}/`) && !r.url.includes("?")));
  assert.equal(new Set(result.resources.map(r => `${r.kind}:${r.id}`)).size,
    result.resources.length);
});

test("offline vector resources: zoom past the source is refused", () => {
  // Counterexample: the adopted plan range reaches zoom 16,
  // but the verified TileJSON publishes layers to zoom 14.
  const deepPlan = planOfflineMapTiles({
    lat: 35.4437, lon: 139.638, radiusMeters: 1000,
    minZoom: 12, maxZoom: 16,
  });
  const result = build({ plan: deepPlan });
  assert.equal(result.built, false);
  assert.equal(result.reason, "plan-zoom-exceeds-source");
  assert.equal(result.sourceMaxZoom, 14);
  assert.equal(result.resources.length, 0);
});

test("offline vector resources: disagreement builds nothing", () => {
  const cases = [
    [{ style: { ...style, sprite: "https://example.com/sprite" } },
      "invalid-style"],
    [{ style: { ...style, glyphs: `${host}/fonts/{range}.pbf` } },
      "invalid-style"],
    [{ style: { ...style, layers: [{ id: "bg", type: "background" }] } },
      "invalid-fontstacks"],
    [{ tilejson: { ...tilejson, attribution: "© Someone" } },
      "invalid-tilejson"],
    [{ tilejson: { ...tilejson,
      tiles: ["https://example.com/{z}/{x}/{y}.pbf"] } },
      "invalid-tilejson"],
    [{ tilejson: { ...tilejson, tiles: [] } }, "invalid-tilejson"],
    [{ plan: null }, "invalid-plan"],
  ];
  for (const [extra, reason] of cases) {
    const result = build(extra);
    assert.equal(result.built, false);
    assert.equal(result.reason, reason);
    assert.equal(result.resources.length, 0);
  }
});

test("offline vector resources: same-host arbitrary paths and oversized localized IDs are refused", () => {
  const cases = [
    { style: { ...style, sources: { openmaptiles: { type: "vector", url: host + "/other" } } } },
    { style: { ...style, sprite: host + "/planet/12/0/0" } },
    { style: { ...style, glyphs: host + "/planet/{fontstack}/{range}.pbf" } },
    { tilejson: { ...tilejson, tiles: [host + "/other/{z}/{x}/{y}.pbf"] } },
    { tilejson: { ...tilejson, maxzoom: 16 } },
    { style: { ...style, layers: [{ layout: { "text-font": ["a".repeat(64), "b".repeat(64)] } }] } },
  ];
  for (const extra of cases) assert.equal(build(extra).built, false);
  const font = ["Noto Sans Regular"];
  Object.defineProperty(font, "0", { enumerable: true, get() { throw Error("getter"); } });
  assert.equal(build({ style: { ...style, layers: [{ layout: { "text-font": font } }] } }).built, false);
});

test("offline vector resources: direct builder enforces shared TileJSON contract", () => {
  const expanded = {
    ...tilejson,
    attribution: '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> ' +
      '<a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> Data from ' +
      '<a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>',
    version: "3.16.0", bounds: [-180, -85.05113, 180, 85.05113], center: [0, 0, 1],
    vector_layers: [{ id: "place", fields: { "name:ja": "String" } }],
  };
  assert.equal(build({ tilejson: expanded }).built, true);
  let getterCalls = 0;
  const getter = { ...expanded, vector_layers: [{ id: "place",
    get fields() { getterCalls++; return {}; } }] };
  for (const input of [
    { ...tilejson, attribution: "notOpenMapTilesX notOpenStreetMapX" },
    { ...expanded, bounds: [0, 0, 1, 1] },
    { ...expanded, vector_layers: [{ id: "place", fields: {} }, { id: "place", fields: {} }] },
    getter,
  ]) {
    const result = build({ tilejson: input });
    assert.equal(result.built, false);
    assert.equal(result.reason, "invalid-tilejson");
    assert.deepEqual(result.resources, []);
  }
  assert.equal(getterCalls, 0);
});
