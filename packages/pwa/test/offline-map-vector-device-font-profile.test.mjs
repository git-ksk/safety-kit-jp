import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { OFM_FIXTURE } from "../experiments/offline-map/offline-map-vector-provider.mjs";
import {
  buildOfflineVectorResourceList,
  buildOfflineVectorDeviceFontResourceList,
  isBuiltOfflineVectorResourceList,
  isBuiltOfflineVectorDeviceFontResourceList,
} from "../experiments/offline-map/offline-map-vector-resources.mjs";
import {
  DEVICE_FONT_PROFILE_ID,
  prepareOfflineVectorDeviceFontProfile,
} from "../experiments/offline-map/offline-map-vector-device-font-profile.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 14,
});
const bilingualLabel = separator =>
  ["concat", ["get", "name:latin"], separator, ["get", "name:nonlatin"]];
const libertyLabel = separator => ["case", ["has", "name:nonlatin"],
  bilingualLabel(separator), ["coalesce", ["get", "name_en"], ["get", "name"]]];

function providerStyle() {
  return {
    version: 8,
    name: "Liberty",
    center: [139.638, 35.4437, 12],
    zoom: 12,
    sources: {
      openmaptiles: {
        type: "vector", url: `${host}/planet`,
        minzoom: 0, maxzoom: 14,
      },
    },
    sprite: `${host}/sprites/ofm_f384/ofm`,
    glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
    layers: [
      { id: "background", type: "background", paint: { "background-color": "#f8f4f0" } },
      { id: "label-newline", type: "symbol", source: "openmaptiles",
        "source-layer": "place",
        filter: ["==", ["get", "class"], "park"],
        layout: {
          "text-field": libertyLabel("\n"),
          "text-font": ["Noto Sans Regular"],
          "text-size": 12,
        },
        paint: { "text-color": "#111111" } },
      { id: "label-space", type: "symbol", source: "openmaptiles",
        "source-layer": "place",
        layout: {
          "text-field": libertyLabel(" "),
          "text-font": ["Noto Sans Bold"],
        } },
      { id: "label-bilingual", type: "symbol", source: "openmaptiles",
        "source-layer": "place",
        layout: {
          "text-field": bilingualLabel("\n"),
          "text-font": ["Noto Sans Italic"],
          "text-offset": [0, 1],
        } },
      { id: "icon-only", type: "symbol", source: "openmaptiles",
        "source-layer": "poi",
        layout: {
          "icon-image": "park",
          "icon-size": 1,
          "text-field": "{name:ja}",
          "text-font": ["Noto Sans Regular"],
        } },
      { id: "icon-without-text", type: "symbol", source: "openmaptiles",
        "source-layer": "poi",
        layout: { "icon-image": "park", "icon-size": 1 } },
    ],
  };
}

function tilejson() {
  return {
    tilejson: "3.0.0",
    tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
    attribution: "© OpenMapTiles Data from OpenStreetMap",
    minzoom: 0, maxzoom: 14,
  };
}

const encode = value => encoder.encode(JSON.stringify(value));
const clone = value => JSON.parse(JSON.stringify(value));
const styleBytes = (style = providerStyle()) => encode(style);
const tilejsonBytes = (doc = tilejson()) => encode(doc);
const buildDevice = (extra = {}) => buildOfflineVectorDeviceFontResourceList({
  plan, styleBytes: styleBytes(), tilejsonBytes: tilejsonBytes(), ...extra,
});

function assertDeepFrozen(value, seen = new WeakSet()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], seen);
  }
}

function assertNoCandidate(result) {
  assert.equal(result.prepared, false);
  assert.equal(typeof result.reason, "string");
  assert.ok(result.reason.length > 0);
  assert.equal(result.localizedStyle, null);
  assert.equal(result.renderOptions, null);
  assert.equal(Object.hasOwn(result, "style"), false);
  assert.equal(Object.hasOwn(result, "glyphVerified"), false);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  assertDeepFrozen(result);
}

function assertNoDeviceList(result) {
  assert.equal(result.built, false);
  assert.equal(typeof result.reason, "string");
  assert.ok(result.reason.length > 0);
  assert.equal(result.resources.length, 0);
  assert.equal(result.localizedStyle, null);
  assert.equal(result.renderOptions, null);
  assert.equal(Object.hasOwn(result, "style"), false);
  assert.equal(Object.hasOwn(result, "glyphVerified"), false);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  assertDeepFrozen(result);
}

test("device font profile: explicit id, all three mappings, preserved labels and immutable output", () => {
  assert.equal(DEVICE_FONT_PROFILE_ID, "device-font-6.23.1-v1");
  const input = styleBytes();
  const original = input.slice();
  const before = providerStyle();
  const result = prepareOfflineVectorDeviceFontProfile(input);
  assert.equal(result.prepared, true);
  assert.equal(result.reason, null);
  assert.equal(result.profileId, "device-font-6.23.1-v1");
  assert.deepEqual(input, original);
  assert.deepEqual(providerStyle(), before);
  assert.equal(typeof result.then, "undefined");
  const style = result.localizedStyle;
  assert.equal(Object.hasOwn(result, "style"), false);
  assert.equal(Object.hasOwn(style, "glyphs"), false);
  assert.equal(style.sprite, "sprite:ofm");
  assert.deepEqual(Object.keys(style.sources), ["openmaptiles"]);
  assert.deepEqual(style.sources.openmaptiles, {
    type: "vector",
    tiles: ["{z}/{x}/{y}"],
    attribution: OFM_FIXTURE.attribution,
    minzoom: 0, maxzoom: 14,
  });
  const byId = id => style.layers.find(layer => layer.id === id);
  assert.deepEqual(byId("label-newline").layout["text-font"],
    ["Noto Sans CJK JP", "Hiragino Sans", "sans-serif"]);
  assert.deepEqual(byId("label-space").layout["text-font"],
    ["Noto Sans CJK JP Bold", "Noto Sans CJK JP", "Hiragino Sans", "sans-serif"]);
  assert.deepEqual(byId("label-bilingual").layout["text-font"],
    ["Noto Sans CJK JP Italic", "Noto Sans CJK JP", "Hiragino Sans", "sans-serif"]);
  assert.deepEqual(byId("label-newline").layout["text-field"], libertyLabel("\n"));
  assert.deepEqual(byId("label-space").layout["text-field"], libertyLabel(" "));
  assert.deepEqual(byId("label-bilingual").layout["text-field"], bilingualLabel("\n"));
  assert.equal(byId("icon-only").layout["text-field"], "{name:ja}");
  assert.equal(byId("icon-without-text").layout["text-font"], undefined);
  assert.deepEqual(byId("background"), before.layers[0]);
  assert.deepEqual(byId("label-newline").filter, before.layers[1].filter);
  assert.deepEqual(byId("label-newline").paint, before.layers[1].paint);
  const text = JSON.stringify(style);
  assert.ok(!text.includes("/fonts/"));
  assert.ok(!text.includes("font-faces"));
  assert.ok(!text.includes(host));
  assert.deepEqual(result.renderOptions, { localIdeographFontFamily: false });
  assert.deepEqual(result.fontstacks,
    ["Noto Sans Bold", "Noto Sans Italic", "Noto Sans Regular"]);
  assert.equal(Object.hasOwn(result, "glyphVerified"), false);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.styleVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  assertDeepFrozen(result);
  input.fill(0);
  assert.equal(byId("label-newline").layout["text-field"][0], "case");
});

test("device font profile: reviewed raster pair is dropped and icon-only stays valid", () => {
  const style = providerStyle();
  style.sources.ne2_shaded = {
    type: "raster", tileSize: 256, maxzoom: 6,
    tiles: [`${host}/natural_earth/ne2sr/{z}/{x}/{y}.png`],
  };
  style.layers.splice(1, 0, {
    id: "natural_earth", type: "raster", source: "ne2_shaded",
    maxzoom: 7, paint: { "raster-opacity": 0.5 },
  });
  const result = prepareOfflineVectorDeviceFontProfile(styleBytes(style));
  assert.equal(result.prepared, true, result.reason);
  assert.deepEqual(Object.keys(result.localizedStyle.sources), ["openmaptiles"]);
  assert.ok(result.localizedStyle.layers.every(layer => layer.type !== "raster"));
});

test("device font profile: missing nonempty text-field fails closed; icon-only with text stays valid", () => {
  const backgroundOnly = providerStyle();
  backgroundOnly.layers = [backgroundOnly.layers[0]];
  assertNoCandidate(prepareOfflineVectorDeviceFontProfile(
    styleBytes(backgroundOnly)));

  const iconOnly = providerStyle();
  iconOnly.layers = [iconOnly.layers[0], {
    id: "icon", type: "symbol", source: "openmaptiles",
    "source-layer": "poi", layout: { "icon-image": "park" },
  }];
  assertNoCandidate(prepareOfflineVectorDeviceFontProfile(styleBytes(iconOnly)));

  const emptyText = providerStyle();
  emptyText.layers = [emptyText.layers[0], {
    id: "empty-label", type: "symbol", source: "openmaptiles",
    "source-layer": "place",
    layout: { "text-field": "", "text-font": ["Noto Sans Regular"] },
  }];
  assertNoCandidate(prepareOfflineVectorDeviceFontProfile(
    styleBytes(emptyText)));

  const withRealLabel = providerStyle();
  withRealLabel.layers.push({
    id: "extra-icon", type: "symbol", source: "openmaptiles",
    "source-layer": "poi", layout: { "icon-image": "park" },
  });
  const valid = prepareOfflineVectorDeviceFontProfile(
    styleBytes(withRealLabel));
  assert.equal(valid.prepared, true, valid.reason);
  assert.equal(valid.localizedStyle.layers.find(
    layer => layer.id === "extra-icon").layout["text-font"], undefined);
});

test("device font profile: source zoom bounds are strict fixed OFM values and localized explicitly", () => {
  for (const mutate of [
    style => {
      delete style.sources.openmaptiles.minzoom;
      delete style.sources.openmaptiles.maxzoom;
    },
    style => {
      style.sources.openmaptiles.minzoom = 0;
      style.sources.openmaptiles.maxzoom = OFM_FIXTURE.sourceMaxZoom;
    },
    style => { delete style.sources.openmaptiles.minzoom; },
    style => { delete style.sources.openmaptiles.maxzoom; },
  ]) {
    const style = providerStyle();
    mutate(style);
    const result = prepareOfflineVectorDeviceFontProfile(styleBytes(style));
    assert.equal(result.prepared, true, result.reason);
    assert.equal(result.localizedStyle.sources.openmaptiles.minzoom, 0);
    assert.equal(result.localizedStyle.sources.openmaptiles.maxzoom,
      OFM_FIXTURE.sourceMaxZoom);
  }

  for (const mutate of [
    style => { style.sources.openmaptiles.maxzoom = 10; },
    style => { style.sources.openmaptiles.minzoom = 14; },
    style => { style.sources.openmaptiles.minzoom = 1; },
    style => { style.sources.openmaptiles.maxzoom = 13; },
    style => { style.sources.openmaptiles.minzoom = "0"; },
    style => { style.sources.openmaptiles.maxzoom = "14"; },
    style => { style.sources.openmaptiles.minzoom = null; },
    style => { style.sources.openmaptiles.maxzoom = null; },
    style => { style.sources.openmaptiles.minzoom = false; },
    style => { style.sources.openmaptiles.maxzoom = 14.5; },
  ]) {
    const style = providerStyle();
    mutate(style);
    const bytes = styleBytes(style);
    assertNoCandidate(prepareOfflineVectorDeviceFontProfile(bytes));
    assertNoDeviceList(buildDevice({ styleBytes: bytes }));
  }
});

test("device font profile: text-field label candidates exclude static empty/whitespace text", () => {
  const onlyLabel = layout => {
    const style = providerStyle();
    style.layers = [style.layers[0], {
      id: "only-label", type: "symbol", source: "openmaptiles",
      "source-layer": "place", layout,
    }];
    return style;
  };
  const backgroundOnly = providerStyle();
  backgroundOnly.layers = [backgroundOnly.layers[0]];
  assertNoCandidate(prepareOfflineVectorDeviceFontProfile(
    styleBytes(backgroundOnly)));

  const iconOnly = providerStyle();
  iconOnly.layers = [iconOnly.layers[0], {
    id: "icon", type: "symbol", source: "openmaptiles",
    "source-layer": "poi", layout: { "icon-image": "park" },
  }];
  assertNoCandidate(prepareOfflineVectorDeviceFontProfile(styleBytes(iconOnly)));

  for (const layout of [
    { "text-field": "   ", "text-font": ["Noto Sans Regular"] },
    { "text-field": "", "text-font": ["Noto Sans Regular"] },
    { "text-field": ["literal", ""], "text-font": ["Noto Sans Regular"] },
    { "text-field": ["literal", "   "], "text-font": ["Noto Sans Regular"] },
  ]) {
    assertNoCandidate(prepareOfflineVectorDeviceFontProfile(
      styleBytes(onlyLabel(layout))));
  }
  for (const textField of [["literal", 1], ["literal"], ["literal", null]]) {
    const result = prepareOfflineVectorDeviceFontProfile(styleBytes(onlyLabel({
      "text-field": textField, "text-font": ["Noto Sans Regular"],
    })));
    assertNoCandidate(result);
    assert.equal(result.reason, "invalid-text-field");
  }

  for (const textField of ["Hello", "  Hello  ", ["literal", "Hello"],
    ["literal", "  Hello  "]]) {
    const result = prepareOfflineVectorDeviceFontProfile(styleBytes(onlyLabel({
      "text-field": textField, "text-font": ["Noto Sans Regular"],
    })));
    assert.equal(result.prepared, true, result.reason);
    assert.deepEqual(result.localizedStyle.layers.find(
      layer => layer.id === "only-label").layout["text-field"], textField);
  }

  const dynamic = prepareOfflineVectorDeviceFontProfile(styleBytes(onlyLabel({
    "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"],
  })));
  assert.equal(dynamic.prepared, true, dynamic.reason);
  assert.deepEqual(dynamic.localizedStyle.layers.find(
    layer => layer.id === "only-label").layout["text-field"], ["get", "name"]);
});

test("device font profile: numeric JSON expression preserved; nested overrides fail", () => {
  const numeric = ["case", ["==", ["get", "rank"], 1], "A", "B"];
  const style = providerStyle();
  style.layers[1].layout["text-field"] = numeric;
  style.layers[2].layout["text-field"] =
    ["case", ["==", ["get", "rank"], 2], null, true, "C"];
  const result = prepareOfflineVectorDeviceFontProfile(styleBytes(style));
  assert.equal(result.prepared, true, result.reason);
  const byId = id => result.localizedStyle.layers.find(layer => layer.id === id);
  assert.deepEqual(byId("label-newline").layout["text-field"], numeric);
  assert.deepEqual(byId("label-space").layout["text-field"],
    ["case", ["==", ["get", "rank"], 2], null, true, "C"]);

  for (const textField of [
    ["case", ["==", ["get", "rank"], 1],
      ["concat", "A", { "text-font": ["Noto Sans Regular"] }], "B"],
    ["case", true, ["format", "A", { "font-scale": 1 }], null],
    ["concat", ["literal", 1], { "font-faces": "https://example.invalid/f" }],
  ]) {
    const bad = providerStyle();
    bad.layers[1].layout["text-field"] = textField;
    assertNoCandidate(prepareOfflineVectorDeviceFontProfile(styleBytes(bad)));
  }
});

test("device font profile: negative font/text-field cases fail closed without candidate", () => {
  const variants = [
    style => { style.layers[1].layout["text-font"] = ["Noto Sans Unknown"]; },
    style => { style.layers[1].layout["text-font"] = ["Noto Sans Regular", "Noto Sans Bold"]; },
    style => { style.layers[1].layout["text-font"] = ["case", ["has", "x"],
      ["literal", ["Noto Sans Regular"]]]; },
    style => { delete style.layers[1].layout["text-font"]; },
    style => { style.layers[1].layout["text-field"] =
      ["format", "Hello", { "text-font": ["Noto Sans Regular"] }]; },
    style => { style.layers[1].layout["text-field"] =
      ["concat", "Hello", ["format", " world", { "font-scale": 1 }]]; },
    style => { style.layers[1].layout["text-field"] =
      ["concat", "Hello", { "text-font": ["Bad Font"] }]; },
    style => { style.layers[1].layout["text-field"] =
      ["concat", "Hello", { "font-faces": "https://example.invalid/font" }]; },
    style => { style.layers[1].layout = ["not", "an", "object"]; },
    style => { style.layers[0].layout = { "text-font": ["Noto Sans Regular"] }; },
    style => { style.sources.openmaptiles.url = "https://example.com/planet"; },
    style => { style.sources.openmaptiles.url = `${host}/other`; },
    style => { style.sources.logo = { type: "vector", url: `${host}/planet` }; },
    style => { style.sprite = "https://example.com/sprite"; },
    style => { style.glyphs = `${host}/other/{fontstack}/{range}.pbf`; },
    style => { style.sources.openmaptiles.minzoom = -1; },
    style => { style.sources.openmaptiles.maxzoom = 15; },
    style => { style.sources.openmaptiles.minzoom = 8;
      style.sources.openmaptiles.maxzoom = 4; },
    style => { style.sources.openmaptiles.maxzoom = "14"; },
    style => { style.logo = "https://example.com/logo"; },
    style => { style.layers[0].logo = "https://example.com/logo"; },
    style => { style["font-faces"] = "https://example.com/font.woff2"; },
  ];
  for (const mutate of variants) {
    const style = providerStyle();
    mutate(style);
    assertNoCandidate(prepareOfflineVectorDeviceFontProfile(styleBytes(style)));
  }
  for (const input of [
    null,
    new Uint8Array(0),
    new Uint8Array([123]),
    new Uint8ClampedArray(styleBytes()),
    new Uint8Array(new ArrayBuffer(8)),
  ]) {
    assertNoCandidate(prepareOfflineVectorDeviceFontProfile(input));
  }
  assertNoCandidate(prepareOfflineVectorDeviceFontProfile(
    new Uint8Array(2_000_001)));
});

test("device font profile: duplicate keys, malformed JSON and external references fail closed", () => {
  const rawStyle = new TextDecoder().decode(styleBytes());
  const malformed = [
    rawStyle.replace('"version":8', '"version":8,"\\u0076ersion":8'),
    rawStyle.replace('"text-font":["Noto Sans Regular"]',
      '"text-font":[],"text-font":["Noto Sans Regular"]'),
    rawStyle.slice(0, -1),
    "{",
  ];
  for (const raw of malformed) {
    assertNoCandidate(prepareOfflineVectorDeviceFontProfile(
      encoder.encode(raw)));
  }
  const external = providerStyle();
  external.layers[0].paint["background-color"] =
    ["get", "https://example.invalid/color"];
  assertNoCandidate(prepareOfflineVectorDeviceFontProfile(
    styleBytes(external)));
});

test("device font resource list: exact style1/sprite4/tile rows, zero glyphs and frozen metadata", () => {
  const styleInput = styleBytes();
  const tileInput = tilejsonBytes();
  const styleBefore = styleInput.slice();
  const tileBefore = tileInput.slice();
  const result = buildOfflineVectorDeviceFontResourceList({
    plan, styleBytes: styleInput, tilejsonBytes: tileInput,
  });
  assert.equal(result.built, true);
  assert.equal(result.reason, null);
  assert.equal(result.profileId, "device-font-6.23.1-v1");
  assert.equal(result.sourceMaxZoom, 14);
  assert.deepEqual(styleInput, styleBefore);
  assert.deepEqual(tileInput, tileBefore);
  assert.equal(typeof result.then, "undefined");
  const byKind = kind => result.resources.filter(r => r.kind === kind);
  assert.equal(byKind("style").length, 1);
  assert.equal(byKind("sprite").length, 4);
  assert.equal(byKind("glyph").length, 0);
  assert.equal(byKind("tile").length, plan.tileCount);
  assert.deepEqual(byKind("style").map(r => [r.id, r.url]),
    [["liberty", OFM_FIXTURE.styleUrl]]);
  assert.deepEqual(byKind("sprite").map(r => r.id),
    ["ofm.json", "ofm.png", "ofm@2x.json", "ofm@2x.png"]);
  assert.deepEqual(byKind("tile").map(r => r.id),
    plan.tiles.map(t => `${t.z}/${t.x}/${t.y}`));
  assert.ok(result.resources.every(r => r.url.startsWith(`${host}/`) &&
    !r.url.includes("?") && !r.url.includes("/fonts/")));
  assert.equal(new Set(result.resources.map(r => r.url)).size,
    result.resources.length);
  assert.deepEqual(result.fontstacks,
    ["Noto Sans Bold", "Noto Sans Italic", "Noto Sans Regular"]);
  assert.equal(Object.hasOwn(result, "style"), false);
  assert.equal(Object.hasOwn(result.localizedStyle, "glyphs"), false);
  assert.deepEqual(result.renderOptions, { localIdeographFontFamily: false });
  assert.equal(Object.hasOwn(result, "glyphVerified"), false);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  assertDeepFrozen(result);
  styleInput.fill(0);
  tileInput.fill(0);
  assert.equal(result.localizedStyle.sprite, "sprite:ofm");
});

test("legacy 255 glyph list remains separate from device 0 glyph list", () => {
  const style = providerStyle();
  const old = buildOfflineVectorResourceList({
    plan, style, tilejson: tilejson(),
  });
  assert.equal(old.built, true);
  assert.equal(old.reason, null);
  assert.equal(old.resources.filter(r => r.kind === "style").length, 1);
  assert.equal(old.resources.filter(r => r.kind === "sprite").length, 4);
  assert.equal(old.resources.filter(r => r.kind === "glyph").length, 255);
  assert.equal(old.resources.filter(r => r.kind === "tile").length, plan.tileCount);
  assert.deepEqual(old.fontstacks,
    ["Noto Sans Bold", "Noto Sans Italic", "Noto Sans Regular"]);
  assert.equal(old.glyphVerified, undefined);
  assert.equal(old.inventoryVerified, false);
  assert.equal(old.renderingVerified, false);

  const device = buildDevice();
  assert.equal(device.built, true);
  assert.equal(device.resources.filter(r => r.kind === "glyph").length, 0);
  assert.equal(device.resources.length, 1 + 4 + plan.tileCount);

  assert.equal(isBuiltOfflineVectorResourceList(plan, old.resources), true);
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(plan, device.resources), true);
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(plan, old.resources), false);
  assert.equal(isBuiltOfflineVectorResourceList(plan, device.resources), false);
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(plan,
    Object.freeze(device.resources.map(r => Object.freeze({ ...r })))), false);
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(plan,
    Object.freeze([...device.resources])), false);
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(plan,
    Object.freeze([])), false);
  assert.equal(isBuiltOfflineVectorResourceList(plan,
    Object.freeze(old.resources.map(r => Object.freeze({ ...r })))), false);
  const otherPlan = planOfflineMapTiles({
    lat: 35.4437, lon: 139.638, radiusMeters: 2000,
    minZoom: 12, maxZoom: 14,
  });
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(
    otherPlan, device.resources), false);
  assert.equal(isBuiltOfflineVectorResourceList(otherPlan, old.resources), false);
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(null, device.resources), false);
  let toJSONCalls = 0;
  const forgedPlan = {
    toJSON() { toJSONCalls += 1; return plan; },
  };
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(
    forgedPlan, device.resources), false);
  assert.equal(toJSONCalls, 0);
  let getterCalls = 0;
  const descriptors = Object.getOwnPropertyDescriptors(plan);
  descriptors.tileCount = {
    enumerable: true, configurable: true,
    get() { getterCalls += 1; return plan.tileCount; },
  };
  const accessorPlan = Object.defineProperties({}, descriptors);
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(
    accessorPlan, device.resources), false);
  assert.equal(getterCalls, 0);
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(
    { ...plan, extra: true }, device.resources), false);
  assert.equal(isBuiltOfflineVectorDeviceFontResourceList(
    { ...plan, tileCount: plan.tileCount + 1 }, device.resources), false);
});

test("device font resource list: strict options, invalid plan, tilejson/byte bounds fail closed", () => {
  let getterCalls = 0;
  const accessorOptions = {
    plan,
    styleBytes: styleBytes(),
    get tilejsonBytes() { getterCalls += 1; return tilejsonBytes(); },
  };
  assert.equal(buildOfflineVectorDeviceFontResourceList(accessorOptions).reason,
    "invalid-options");
  assert.equal(getterCalls, 0);
  for (const options of [
    null,
    {},
    { plan, styleBytes: styleBytes() },
    { plan, styleBytes: styleBytes(), tilejsonBytes: tilejsonBytes(), extra: true },
    Object.assign(Object.create({ plan }), {
      styleBytes: styleBytes(), tilejsonBytes: tilejsonBytes(),
    }),
  ]) {
    assertNoDeviceList(buildOfflineVectorDeviceFontResourceList(options));
  }

  const deepPlan = planOfflineMapTiles({
    lat: 35.4437, lon: 139.638, radiusMeters: 1000,
    minZoom: 12, maxZoom: 16,
  });
  const deep = buildDevice({ plan: deepPlan });
  assert.equal(deep.built, false);
  assert.equal(deep.reason, "plan-zoom-exceeds-source");
  assert.equal(deep.sourceMaxZoom, 14);
  assert.equal(deep.resources.length, 0);

  const invalidPlans = [null, {}, { ...plan, tileCount: plan.tileCount + 1 }];
  for (const badPlan of invalidPlans) {
    const result = buildDevice({ plan: badPlan });
    assert.equal(result.built, false);
    assert.equal(result.reason, "invalid-plan");
    assert.equal(result.resources.length, 0);
  }

  assert.equal(buildDevice({ styleBytes: new Uint8Array(2_000_001) }).reason,
    "style-too-large");
  assert.equal(buildDevice({ tilejsonBytes: new Uint8Array(1_000_001) }).reason,
    "tilejson-too-large");
  assert.equal(buildDevice({ styleBytes: new Uint8ClampedArray(styleBytes()) }).built,
    false);
  assert.equal(buildDevice({ tilejsonBytes: new Uint8ClampedArray(tilejsonBytes()) }).built,
    false);
});

test("device font resource list: tilejson and profile negatives build nothing", () => {
  const styleNegatives = [];
  for (const mutate of [
    style => { style.layers[1].layout["text-font"] = ["Noto Sans Unknown"]; },
    style => { style.layers[1].layout["text-font"] = ["Noto Sans Regular", "Noto Sans Bold"]; },
    style => { delete style.layers[1].layout["text-font"]; },
    style => { style.layers[1].layout["text-field"] =
      ["format", "x", { "text-font": ["Noto Sans Regular"] }]; },
    style => { style.layers.splice(0, style.layers.length,
      style.layers[0], {
        id: "icon", type: "symbol", source: "openmaptiles",
        "source-layer": "poi", layout: { "icon-image": "park" },
      }); },
    style => { style.sources.openmaptiles.maxzoom = 15; },
    style => { style.sources.logo = { type: "vector", url: `${host}/planet` }; },
  ]) {
    const style = providerStyle();
    mutate(style);
    styleNegatives.push(styleBytes(style));
  }
  const rawStyle = new TextDecoder().decode(styleBytes());
  styleNegatives.push(encoder.encode(rawStyle.replace(
    '"version":8', '"version":8,"\\u0076ersion":8')));
  styleNegatives.push(encoder.encode("{"));
  for (const bytes of styleNegatives) {
    assertNoDeviceList(buildDevice({ styleBytes: bytes }));
  }

  const tileNegatives = [
    { ...tilejson(), attribution: "© Someone" },
    { ...tilejson(), tiles: [`${host}/other/{z}/{x}/{y}.pbf`] },
    { ...tilejson(), tiles: [] },
    { ...tilejson(), maxzoom: 15 },
    { ...tilejson(), minzoom: 1 },
    { ...tilejson(), logo: "https://example.com/logo" },
  ];
  for (const doc of tileNegatives) {
    assertNoDeviceList(buildDevice({ tilejsonBytes: tilejsonBytes(doc) }));
  }
  const rawTile = new TextDecoder().decode(tilejsonBytes());
  for (const raw of [
    rawTile.replace('"maxzoom":14', '"maxzoom":14,"maxzoom":14'),
    rawTile.replace('"tilejson":"3.0.0"',
      '"tilejson":"3.0.0","\\u0074ilejson":"3.0.0"'),
    "{",
  ]) {
    assertNoDeviceList(buildDevice({ tilejsonBytes: encoder.encode(raw) }));
  }
});
