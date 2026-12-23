import { test } from "node:test";
import { assertPrivateChunkStructure, hazardTileMockResponse } from "./fixtures/hazard-tiles-synthetic.mjs";
import assert from "node:assert/strict";
import {
  clearDefaultHazardTileCache,
  getHazardAt,
  HazardTileCache,
} from "../dist/index.js";
// Internal helpers, not part of the public API (see public-api.test.mjs).
import {
  HAZARD_TILE_SIZE_PX,
  hazardTilePixelAt,
  inundationDepthBandForPixel,
  landslideZoneForPixel,
  pngPixelAt,
  tilePixelForLatLon,
} from "../dist/hazard.js";

// 2x2 RGBA PNG: (255,0,0,255) (0,0,0,0) / (0,128,255,128) (10,20,30,40)
const PNG_2X2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGP4z8AARCDQ8L+BS0ROAwArtQRi/cq2HgAAAABJRU5ErkJggg==",
  "base64",
);
// 2x1 RGBA PNG with Sub filter: (100,0,0,255) (110,5,0,255)
const PNG_SUB = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGNMYWD4z8XKwAAACGQBdIZW5wgAAAAASUVORK5CYII=",
  "base64",
);

test("tilePixelForLatLon matches known tile for Yokohama station z17", () => {
  const res = tilePixelForLatLon(35.4657, 139.6223, 17);
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, {
    zoom: 17,
    tileX: 116370,
    tileY: 51709,
    pixelX: 237,
    pixelY: 192,
  });
});

test("tilePixelForLatLon rejects out-of-range input", () => {
  assert.equal(tilePixelForLatLon(91, 139).ok, false);
  assert.equal(tilePixelForLatLon(35, 181).ok, false);
  assert.equal(tilePixelForLatLon(35, 139, 18).ok, false);
  assert.equal(tilePixelForLatLon(Number.NaN, 139).ok, false);
});

test("pngPixelAt reads RGBA pixels including transparency", () => {
  assert.deepEqual(pngPixelAt(PNG_2X2, 0, 0).data, { r: 255, g: 0, b: 0, a: 255 });
  assert.deepEqual(pngPixelAt(PNG_2X2, 1, 0).data, { r: 0, g: 0, b: 0, a: 0 });
  assert.deepEqual(pngPixelAt(PNG_2X2, 0, 1).data, { r: 0, g: 128, b: 255, a: 128 });
  assert.deepEqual(pngPixelAt(PNG_2X2, 1, 1).data, { r: 10, g: 20, b: 30, a: 40 });
});

test("pngPixelAt undoes Sub filter", () => {
  assert.deepEqual(pngPixelAt(PNG_SUB, 1, 0).data, { r: 110, g: 5, b: 0, a: 255 });
});

test("pngPixelAt fails closed on garbage and out-of-bounds pixel", () => {
  assert.equal(pngPixelAt(new Uint8Array([1, 2, 3]), 0, 0).ok, false);
  assert.equal(pngPixelAt(PNG_2X2, 5, 0).ok, false);
});

// Tile-sized fixture for getHazardAt tests, built with node:zlib.
import { deflateSync } from "node:zlib";

// PNG CRC-32, so synthetic fixtures carry valid chunk CRCs like the
// tiles the portal serves (the decoder verifies them).
function pngCrc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeTilePng(rgba, width = 256, height = 256) {
  // width x height RGBA, every pixel = rgba, filter 0.
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      raw.set(rgba, rowStart + 1 + x * 4);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("getHazardAt reports colored / not-colored / no-tile per layer", async () => {
  const colored = makeTilePng([255, 0, 0, 200]);
  const clear = makeTilePng([0, 0, 0, 0]);
  const res = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami", "landslide-debris-flow"],
    includeLandslide: true,
    tileCache: false,
    fetchFn: async (url) => {
      if (url.includes("01_flood")) return new Response(colored);
      if (url.includes("04_tsunami")) return new Response(clear);
      return new Response("not found", { status: 404 });
    },
  });
  assert.equal(res.ok, true);
  const byId = Object.fromEntries(res.data.layers.map((l) => [l.layer, l]));
  assert.equal(byId["flood-l2"].status, "colored");
  assert.deepEqual(byId["flood-l2"].rgba, { r: 255, g: 0, b: 0, a: 200 });
  assert.match(byId["flood-l2"].tileUrl, /\/17\/116370\/51709\.png$/);
  assert.equal(byId["tsunami"].status, "not-colored");
  // 404 must be "no-tile" (unknown), never reported as safe/not-colored.
  assert.equal(byId["landslide-debris-flow"].status, "no-tile");
  assert.match(res.data.disclaimer, /安全を意味しません/);
  assert.match(res.data.disclaimer, /配信タイルをもとにsafety-kit-jp が加工して作成/);
  assert.equal(res.source.name, "ハザードマップポータルサイト（国土地理院）");
  assert.ok(res.source.retrievedAt);
});

test("getHazardAt keeps per-layer errors without fabricating results", async () => {
  const res = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
    tileCache: false,
    fetchFn: async (url) => {
      if (url.includes("01_flood")) return new Response("err", { status: 503 });
      return new Response("not found", { status: 404 });
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.layers[0].status, "error");
  assert.match(res.data.layers[0].error, /503/);
  assert.equal(res.data.layers[1].status, "no-tile");
});

test("getHazardAt fails closed when every layer errors or input is invalid", async () => {
  const offline = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    tileCache: false,
    fetchFn: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(offline.ok, false);

  let called = false;
  const invalid = await getHazardAt({
    lat: 999,
    lon: 139.6223,
    fetchFn: async () => {
      called = true;
      return new Response("x");
    },
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.kind, "invalid-input");
  assert.equal(called, false);
});

test("inundationDepthBandForPixel maps exact flood legend colors", () => {
  const band = (r, g, b, a = 255) =>
    inundationDepthBandForPixel("flood-l2", { r, g, b, a });
  assert.deepEqual(band(255, 255, 179), {
    labelJa: "0.3m未満",
    minMeters: 0,
    maxMeters: 0.3,
  });
  // Ambiguous between standard/detailed legends: wider true band wins.
  assert.equal(band(247, 245, 169).labelJa, "0.5m未満");
  assert.equal(band(255, 216, 192).labelJa, "0.5m以上3.0m未満");
  assert.equal(band(248, 225, 166).labelJa, "0.5m以上1.0m未満");
  assert.equal(band(255, 183, 183).labelJa, "3.0m以上5.0m未満");
  assert.equal(band(255, 145, 145).labelJa, "5.0m以上10.0m未満");
  assert.equal(band(242, 133, 201).labelJa, "10.0m以上20.0m未満");
  assert.deepEqual(band(220, 122, 220), {
    labelJa: "20.0m以上",
    minMeters: 20,
    maxMeters: null,
  });
});

test("inundationDepthBandForPixel maps exact tsunami legend colors (8 bands)", () => {
  const band = (r, g, b, a = 255) =>
    inundationDepthBandForPixel("tsunami", { r, g, b, a });
  assert.equal(band(255, 255, 179).labelJa, "0.3m未満");
  // Tsunami is always the 8-band legend, so colors that are ambiguous
  // on the flood layer have exact narrower bands here.
  assert.deepEqual(band(247, 245, 169), {
    labelJa: "0.3m以上0.5m未満",
    minMeters: 0.3,
    maxMeters: 0.5,
  });
  assert.equal(band(248, 225, 166).labelJa, "0.5m以上1.0m未満");
  assert.deepEqual(band(255, 216, 192), {
    labelJa: "1.0m以上3.0m未満",
    minMeters: 1,
    maxMeters: 3,
  });
  assert.equal(band(255, 183, 183).labelJa, "3.0m以上5.0m未満");
  assert.equal(band(255, 145, 145).labelJa, "5.0m以上10.0m未満");
  assert.equal(band(242, 133, 201).labelJa, "10.0m以上20.0m未満");
  assert.deepEqual(band(220, 122, 220), {
    labelJa: "20.0m以上",
    minMeters: 20,
    maxMeters: null,
  });
});

test("inundationDepthBandForPixel fails closed on unverified input", () => {
  // Unknown / anti-aliased colors are not guessed.
  assert.equal(
    inundationDepthBandForPixel("flood-l2", { r: 255, g: 0, b: 0, a: 255 }),
    undefined,
  );
  assert.equal(
    inundationDepthBandForPixel("flood-l2", { r: 254, g: 183, b: 183, a: 255 }),
    undefined,
  );
  // Semi-transparent pixels (tile edges) are not interpreted.
  assert.equal(
    inundationDepthBandForPixel("flood-l2", { r: 255, g: 183, b: 183, a: 128 }),
    undefined,
  );
  // Landslide layers encode zone kinds, not depth.
  for (const layer of [
    "landslide-debris-flow",
    "landslide-steep-slope",
    "landslide-landslide",
  ]) {
    assert.equal(
      inundationDepthBandForPixel(layer, { r: 255, g: 183, b: 183, a: 255 }),
      undefined,
    );
  }
});

test("inundationDepthBandForPixel maps exact storm-surge legend colors (wide bands)", () => {
  const band = (r, g, b, a = 255) =>
    inundationDepthBandForPixel("storm-surge-l2", { r, g, b, a });
  assert.equal(band(255, 255, 179).labelJa, "0.3m未満");
  // Prefectures publish detailed/standard/other legends, so colors whose
  // meaning differs are reported with the wider band true under all.
  assert.equal(band(247, 245, 169).labelJa, "0.5m未満");
  assert.equal(band(248, 225, 166).labelJa, "0.5m以上1.0m未満");
  assert.equal(band(255, 216, 192).labelJa, "0.5m以上3.0m未満");
  assert.equal(band(255, 183, 183).labelJa, "3.0m以上5.0m未満");
  assert.equal(band(255, 145, 145).labelJa, "5.0m以上10.0m未満");
  assert.equal(band(242, 133, 201).labelJa, "10.0m以上20.0m未満");
  assert.deepEqual(band(220, 122, 220), {
    labelJa: "20.0m以上",
    minMeters: 20,
    maxMeters: null,
  });
  assert.equal(band(255, 183, 183, 128), undefined);
});

test("landslideZoneForPixel maps exact legend colors per layer", () => {
  const zone = (layer, r, g, b, a = 255) =>
    landslideZoneForPixel(layer, { r, g, b, a });
  assert.deepEqual(zone("landslide-debris-flow", 165, 0, 33), {
    labelJa: "土砂災害特別警戒区域（指定済）",
    kind: "special-warning",
    designation: "designated",
  });
  assert.equal(
    zone("landslide-debris-flow", 183, 51, 77).labelJa,
    "土砂災害特別警戒区域（指定予定）",
  );
  assert.equal(
    zone("landslide-debris-flow", 230, 200, 50).labelJa,
    "土砂災害警戒区域（指定済）",
  );
  assert.equal(
    zone("landslide-debris-flow", 235, 211, 91).labelJa,
    "土砂災害警戒区域（指定予定）",
  );
  assert.equal(
    zone("landslide-steep-slope", 250, 40, 0).kind,
    "special-warning",
  );
  assert.equal(zone("landslide-steep-slope", 251, 83, 51).designation, "planned");
  assert.equal(zone("landslide-steep-slope", 250, 230, 0).kind, "warning");
  assert.equal(zone("landslide-steep-slope", 251, 235, 51).designation, "planned");
  assert.equal(
    zone("landslide-landslide", 180, 0, 40).kind,
    "special-warning",
  );
  assert.equal(zone("landslide-landslide", 195, 51, 83).designation, "planned");
  assert.deepEqual(zone("landslide-landslide", 255, 153, 0), {
    labelJa: "土砂災害警戒区域（指定済）",
    kind: "warning",
    designation: "designated",
  });
  assert.equal(zone("landslide-landslide", 255, 173, 51).designation, "planned");
});

test("landslideZoneForPixel fails closed on unverified input", () => {
  // Planned-zone dotted outline: does not say which zone kind it bounds.
  assert.equal(
    landslideZoneForPixel("landslide-steep-slope", { r: 0, g: 0, b: 139, a: 255 }),
    undefined,
  );
  // Anti-aliased / near-miss colors are not guessed.
  assert.equal(
    landslideZoneForPixel("landslide-debris-flow", { r: 230, g: 199, b: 50, a: 255 }),
    undefined,
  );
  // Semi-transparent pixels are not interpreted.
  assert.equal(
    landslideZoneForPixel("landslide-debris-flow", { r: 230, g: 200, b: 50, a: 128 }),
    undefined,
  );
  // Palettes differ per layer: another layer's color is not read here.
  assert.equal(
    landslideZoneForPixel("landslide-steep-slope", { r: 230, g: 200, b: 50, a: 255 }),
    undefined,
  );
  // Non-landslide layers have no zone interpretation.
  for (const layer of ["flood-l2", "tsunami", "storm-surge-l2"]) {
    assert.equal(
      landslideZoneForPixel(layer, { r: 250, g: 40, b: 0, a: 255 }),
      undefined,
    );
  }
});

test("getHazardAt attaches depthBand/zone only for exact legend colors", async () => {
  const legend = makeTilePng([255, 183, 183, 255]);
  const tsunamiLegend = makeTilePng([247, 245, 169, 255]);
  const stormLegend = makeTilePng([255, 216, 192, 255]);
  const zoneLegend = makeTilePng([250, 40, 0, 255]);
  const unknown = makeTilePng([255, 0, 0, 200]);
  const res = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: [
      "flood-l2",
      "tsunami",
      "storm-surge-l2",
      "landslide-steep-slope",
      "landslide-debris-flow",
    ],
    includeLandslide: true,
    tileCache: false,
    fetchFn: async (url) =>
      new Response(
        url.includes("01_flood")
          ? legend
          : url.includes("04_tsunami")
            ? tsunamiLegend
            : url.includes("03_hightide")
              ? stormLegend
              : url.includes("05_kyukeisha")
                ? zoneLegend
                : unknown,
      ),
  });
  assert.equal(res.ok, true);
  const byId = Object.fromEntries(res.data.layers.map((l) => [l.layer, l]));
  assert.equal(byId["flood-l2"].status, "colored");
  assert.equal(byId["flood-l2"].depthBand.labelJa, "3.0m以上5.0m未満");
  assert.equal(byId["flood-l2"].zone, undefined);
  assert.equal(byId["tsunami"].status, "colored");
  assert.equal(byId["tsunami"].depthBand.labelJa, "0.3m以上0.5m未満");
  assert.equal(byId["storm-surge-l2"].status, "colored");
  // Wide band: prefectural storm-surge legends differ.
  assert.equal(byId["storm-surge-l2"].depthBand.labelJa, "0.5m以上3.0m未満");
  assert.equal(byId["landslide-steep-slope"].status, "colored");
  assert.equal(
    byId["landslide-steep-slope"].zone.labelJa,
    "土砂災害特別警戒区域（指定済）",
  );
  assert.equal(byId["landslide-steep-slope"].depthBand, undefined);
  assert.equal(byId["landslide-debris-flow"].status, "colored");
  assert.equal(byId["landslide-debris-flow"].zone, undefined);
  assert.equal(byId["landslide-debris-flow"].depthBand, undefined);
});


// --- Hazard tile cache ---------------------------------------------------
// The tests above pass tileCache: false because each mocks a different
// tile for the same coordinate; the tests below exercise the cache.

test("getHazardAt caches tiles: second call in same tile does not refetch", async () => {
  const tile = makeTilePng([255, 183, 183, 255]);
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return new Response(tile);
  };
  const cache = new HazardTileCache({ now: () => 1_700_000_000_000 });
  const first = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: cache,
    fetchFn,
  });
  // A nearby point in the same z17 tile reuses the cached tile.
  const second = await getHazardAt({
    lat: 35.4658,
    lon: 139.6224,
    layers: ["flood-l2"],
    tileCache: cache,
    fetchFn,
  });
  assert.equal(calls, 1);
  assert.equal(first.data.layers[0].tileFromCache, false);
  assert.equal(second.data.layers[0].tileFromCache, true);
  assert.equal(second.data.layers[0].status, "colored");
  assert.equal(second.data.layers[0].depthBand.labelJa, "3.0m以上5.0m未満");
  const fetchedAt = new Date(1_700_000_000_000).toISOString();
  assert.equal(first.data.layers[0].tileFetchedAt, fetchedAt);
  assert.equal(second.data.layers[0].tileFetchedAt, fetchedAt);
  // Source freshness reflects the tile fetch time, not the call time.
  assert.equal(second.source.retrievedAt, fetchedAt);
  assert.equal(cache.size, 1);
});


test("hazard tile cache rejects future-dated entries instead of looking fresh", async () => {
  const tile = makeTilePng([255, 183, 183, 255]);
  let calls = 0;
  let now = 1_700_000_000_000;
  const cache = new HazardTileCache({ now: () => now });
  const opts = {
    lat: 35.4657, lon: 139.6223, layers: ["flood-l2"], tileCache: cache,
    fetchFn: async () => { calls++; return new Response(tile); },
  };
  await getHazardAt(opts);
  assert.equal(calls, 1);
  // Clock moves backwards: the cached entry is now future-dated and
  // must be refetched, not replayed as fresh.
  now -= 60_000;
  const refetched = await getHazardAt(opts);
  assert.equal(calls, 2);
  assert.equal(refetched.data.layers[0].tileFromCache, false);
  // Direct future-dated set is refused.
  cache.set("k", { kind: "no-tile", fetchedAtMs: now + 60_000 });
  assert.equal(cache.get("k"), undefined);
  // Same-instant entry is legitimate and still hits.
  cache.set("k2", { kind: "no-tile", fetchedAtMs: now });
  assert.equal(cache.get("k2")?.kind, "no-tile");
});

test("getHazardAt caches 404 no-tile but never caches errors", async () => {
  let calls = 0;
  const noTileCache = new HazardTileCache();
  const noTileFetch = async () => {
    calls++;
    return new Response("not found", { status: 404 });
  };
  const opts = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: noTileCache,
    fetchFn: noTileFetch,
  };
  assert.equal((await getHazardAt(opts)).data.layers[0].status, "no-tile");
  const again = await getHazardAt(opts);
  assert.equal(again.data.layers[0].status, "no-tile");
  assert.equal(again.data.layers[0].tileFromCache, true);
  assert.equal(calls, 1);

  // HTTP error and unparseable body are retried, not replayed from cache.
  const tile = makeTilePng([255, 0, 0, 200]);
  const responses = [
    () => new Response("err", { status: 503 }),
    () => new Response(new Uint8Array([1, 2, 3])),
    () => new Response(tile),
  ];
  let errorCalls = 0;
  const errorOpts = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: new HazardTileCache(),
    fetchFn: async () => responses[errorCalls++](),
  };
  assert.equal((await getHazardAt(errorOpts)).ok, false);
  assert.equal((await getHazardAt(errorOpts)).ok, false);
  const recovered = await getHazardAt(errorOpts);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.data.layers[0].status, "colored");
  assert.equal(errorCalls, 3);
  // The successful tile is cached now.
  await getHazardAt(errorOpts);
  assert.equal(errorCalls, 3);
});

test("HazardTileCache evicts least-recently-used tiles beyond maxEntries", async () => {
  const tile = makeTilePng([0, 0, 0, 0]);
  const callsByUrl = new Map();
  const fetchFn = async (url) => {
    callsByUrl.set(url, (callsByUrl.get(url) ?? 0) + 1);
    return new Response(tile);
  };
  const cache = new HazardTileCache({ maxEntries: 2, ttlMs: null });
  // z14 tiles are ~0.022 degrees of longitude wide; 0.03 steps change tile.
  const at = (lon) =>
    getHazardAt({
      lat: 35.4657,
      lon,
      zoom: 14,
      layers: ["flood-l2"],
      tileCache: cache,
      fetchFn,
    });
  await at(139.6223); // tile A
  await at(139.6523); // tile B
  await at(139.6223); // A hit, B becomes least recently used
  await at(139.6823); // tile C evicts B
  assert.equal(cache.size, 2);
  await at(139.6523); // B was evicted: refetch
  const counts = [...callsByUrl.values()].sort();
  assert.deepEqual(counts, [1, 1, 2]);
});

test("HazardTileCache entries expire after ttlMs", async () => {
  const tile = makeTilePng([0, 0, 0, 0]);
  let calls = 0;
  let now = 1_700_000_000_000;
  const cache = new HazardTileCache({ ttlMs: 1000, now: () => now });
  const opts = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: cache,
    fetchFn: async () => {
      calls++;
      return new Response(tile);
    },
  };
  await getHazardAt(opts);
  now += 999;
  await getHazardAt(opts);
  assert.equal(calls, 1);
  now += 1; // exactly ttlMs old: expired
  const refetched = await getHazardAt(opts);
  assert.equal(calls, 2);
  assert.equal(refetched.data.layers[0].tileFromCache, false);
  assert.equal(
    refetched.data.layers[0].tileFetchedAt,
    new Date(now).toISOString(),
  );
});

test("tileCache: false always fetches; default cache is shared and clearable", async () => {
  const tile = makeTilePng([0, 0, 0, 0]);
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return new Response(tile);
  };
  const base = { lat: 35.4657, lon: 139.6223, layers: ["flood-l2"], fetchFn };
  await getHazardAt({ ...base, tileCache: false });
  await getHazardAt({ ...base, tileCache: false });
  assert.equal(calls, 2);

  clearDefaultHazardTileCache();
  try {
    await getHazardAt(base);
    const hit = await getHazardAt(base);
    assert.equal(calls, 3);
    assert.equal(hit.data.layers[0].tileFromCache, true);
    clearDefaultHazardTileCache();
    await getHazardAt(base);
    assert.equal(calls, 4);
  } finally {
    clearDefaultHazardTileCache();
  }
});

test("HazardTileCache and tileCache option reject invalid values", async () => {
  assert.throws(() => new HazardTileCache({ maxEntries: 0 }), RangeError);
  assert.throws(() => new HazardTileCache({ maxEntries: 1.5 }), RangeError);
  assert.throws(() => new HazardTileCache({ ttlMs: 0 }), RangeError);
  assert.throws(() => new HazardTileCache({ ttlMs: Number.NaN }), RangeError);
  // Q-01 slice 79: null maxEntries is not "omitted"; ttlMs: null
  // remains the official no-expiry form and still constructs.
  assert.throws(() => new HazardTileCache({ maxEntries: null }), RangeError);
  assert.throws(() => new HazardTileCache({ maxEntries: Symbol("invalid") }), RangeError);
  assert.ok(new HazardTileCache({ ttlMs: null }));
  let called = false;
  const res = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: {},
    fetchFn: async () => {
      called = true;
      return new Response("x");
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "invalid-input");
  assert.equal(called, false);
  // Q-01 slice 79: a null zoom must not silently judge at zoom 17.
  const nullZoom = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    zoom: null,
    tileCache: false,
    fetchFn: async () => {
      called = true;
      return new Response("x");
    },
  });
  assert.equal(nullZoom.ok, false);
  assert.equal(nullZoom.error.kind, "invalid-input");
  assert.equal(called, false);
});

test("hazardTilePixelAt validates tile dimensions before reading a pixel", () => {
  assert.equal(HAZARD_TILE_SIZE_PX, 256);
  const tile = makeTilePng([255, 0, 0, 200]);
  assert.deepEqual(hazardTilePixelAt(tile, 237, 192).data, {
    r: 255,
    g: 0,
    b: 0,
    a: 200,
  });
  // A 512x512 tile must not be read at 256-based coordinates (that
  // would sample the wrong place) nor silently rescaled: the extent
  // semantics of a different size are unverified, so fail closed.
  for (const [width, height] of [
    [512, 512],
    [256, 128],
    [128, 256],
    [255, 256],
    [256, 257],
  ]) {
    const res = hazardTilePixelAt(
      makeTilePng([255, 0, 0, 200], width, height),
      0,
      0,
    );
    assert.equal(res.ok, false, `${width}x${height} must be rejected`);
    assert.equal(res.error.kind, "parse");
    assert.match(
      res.error.message,
      new RegExp(`unexpected hazard tile dimensions ${width}x${height}`),
    );
  }
  // Garbage and out-of-range pixels also fail closed.
  assert.equal(hazardTilePixelAt(new Uint8Array([1, 2, 3]), 0, 0).ok, false);
  assert.equal(hazardTilePixelAt(tile, 256, 0).ok, false);
  assert.equal(hazardTilePixelAt(tile, 0, -1).ok, false);
  assert.equal(hazardTilePixelAt(tile, 1.5, 0).ok, false);
  // The generic decoder stays generic; only hazard tiles are pinned.
  assert.equal(pngPixelAt(PNG_2X2, 0, 0).ok, true);
});

test("double IHDR cannot bypass tile dimension validation", () => {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = (width, height, extra = 0) => {
    const data = Buffer.alloc(13 + extra);
    data.writeUInt32BE(width, 0);
    data.writeUInt32BE(height, 4);
    data[8] = 8;
    data[9] = 6;
    return chunk("IHDR", data);
  };
  const tile = makeTilePng([255, 0, 0, 200]); // valid 256x256
  const sigAndFirstIhdr = 8 + 4 + 4 + 13 + 4;
  // A second IHDR declaring 512x512 inserted after the validated
  // 256x256 header must not override the dimensions the pixel read
  // uses. Both decoders fail closed.
  const doubleIhdr = Buffer.concat([
    tile.subarray(0, sigAndFirstIhdr),
    ihdr(512, 512),
    tile.subarray(sigAndFirstIhdr),
  ]);
  assert.equal(hazardTilePixelAt(doubleIhdr, 0, 0).ok, false);
  assert.equal(pngPixelAt(doubleIhdr, 0, 0).ok, false);
  // IHDR must be the first chunk and exactly 13 bytes.
  const notFirst = Buffer.concat([
    tile.subarray(0, 8),
    chunk("tEXt", Buffer.from("k\0v")),
    tile.subarray(8),
  ]);
  assert.equal(hazardTilePixelAt(notFirst, 0, 0).ok, false);
  assert.equal(pngPixelAt(notFirst, 0, 0).ok, false);
  const longIhdr = Buffer.concat([
    tile.subarray(0, 8),
    ihdr(256, 256, 1),
    tile.subarray(sigAndFirstIhdr),
  ]);
  assert.equal(hazardTilePixelAt(longIhdr, 0, 0).ok, false);
  assert.equal(pngPixelAt(longIhdr, 0, 0).ok, false);
  // The untouched tile still reads fine.
  assert.equal(hazardTilePixelAt(tile, 0, 0).ok, true);
});

test("corrupted or truncated PNG tiles fail closed, never read as not-colored", async () => {
  const clear = makeTilePng([0, 0, 0, 0]); // transparent: not-colored
  // The intact tile still reads as before.
  assert.equal(hazardTilePixelAt(clear, 0, 0).ok, true);
  assert.equal(pngPixelAt(PNG_2X2, 0, 0).ok, true);
  // A flipped byte in the IHDR CRC, in IDAT data, or in the IEND CRC
  // is a parse error, not a pixel.
  const badIhdrCrc = Buffer.from(clear);
  badIhdrCrc[8 + 8 + 13] ^= 0xff;
  assert.equal(hazardTilePixelAt(badIhdrCrc, 0, 0).ok, false);
  const idatAt = clear.indexOf("IDAT");
  const badIdat = Buffer.from(clear);
  badIdat[idatAt + 6] ^= 0xff;
  assert.equal(hazardTilePixelAt(badIdat, 0, 0).ok, false);
  const badIendCrc = Buffer.from(clear);
  badIendCrc[badIendCrc.length - 1] ^= 0xff;
  assert.equal(hazardTilePixelAt(badIendCrc, 0, 0).ok, false);
  // Truncation inside the IEND CRC, or dropping IEND entirely, is
  // likewise unknown, not not-colored.
  assert.equal(
    hazardTilePixelAt(clear.subarray(0, clear.length - 2), 0, 0).ok,
    false,
  );
  assert.equal(
    hazardTilePixelAt(clear.subarray(0, clear.length - 12), 0, 0).ok,
    false,
  );
  // Downstream: a corrupted flood tile is a per-layer error (not
  // not-colored), is not cached, and the intact tsunami layer still
  // reports normally.
  const cache = new HazardTileCache();
  let floodCalls = 0;
  const fetchFn = async (url) => {
    if (url.includes("01_flood")) {
      floodCalls++;
      return new Response(badIdat, { status: 200 });
    }
    return new Response(clear, { status: 200 });
  };
  const opts = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
    fetchFn,
    tileCache: cache,
  };
  const first = await getHazardAt(opts);
  assert.equal(first.ok, true);
  assert.equal(first.data.layers[0].status, "error");
  assert.match(first.data.layers[0].error, /CRC mismatch/);
  assert.equal(first.data.layers[1].status, "not-colored");
  const second = await getHazardAt(opts);
  assert.equal(second.ok, true);
  assert.equal(floodCalls, 2); // error tile was not cached
});

test("PNG chunk order that would change the pixel read fails closed", () => {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = (colorType) => {
    const data = Buffer.alloc(13);
    data.writeUInt32BE(1, 0);
    data.writeUInt32BE(1, 4);
    data[8] = 8;
    data[9] = colorType;
    return chunk("IHDR", data);
  };
  const iend = chunk("IEND", Buffer.alloc(0));
  // 1x1 palette PNG, pixel = palette index 0. Valid form reads red.
  const paletteIdat = chunk("IDAT", deflateSync(Buffer.from([0, 0])));
  const red = chunk("PLTE", Buffer.from([255, 0, 0]));
  const blue = chunk("PLTE", Buffer.from([0, 0, 255]));
  const valid = Buffer.concat([sig, ihdr(3), red, paletteIdat, iend]);
  assert.deepEqual(pngPixelAt(valid, 0, 0).data, { r: 255, g: 0, b: 0, a: 255 });
  // A second palette must not override the first, and a palette or
  // transparency chunk after IDAT must not recolor the pixel.
  const dupPalette = Buffer.concat([sig, ihdr(3), red, blue, paletteIdat, iend]);
  assert.equal(pngPixelAt(dupPalette, 0, 0).ok, false);
  const latePalette = Buffer.concat([sig, ihdr(3), paletteIdat, red, iend]);
  assert.equal(pngPixelAt(latePalette, 0, 0).ok, false);
  const trns = chunk("tRNS", Buffer.from([0]));
  const dupTrns = Buffer.concat([sig, ihdr(3), red, trns, trns, paletteIdat, iend]);
  assert.equal(pngPixelAt(dupTrns, 0, 0).ok, false);
  const lateTrns = Buffer.concat([sig, ihdr(3), red, paletteIdat, trns, iend]);
  assert.equal(pngPixelAt(lateTrns, 0, 0).ok, false);
  // Split IDATs are fine while consecutive; an ancillary chunk
  // between them is not.
  const compressed = deflateSync(Buffer.from([0, 255, 0, 0, 255]));
  const half = Math.ceil(compressed.length / 2);
  const idatA = chunk("IDAT", compressed.subarray(0, half));
  const idatB = chunk("IDAT", compressed.subarray(half));
  const split = Buffer.concat([sig, ihdr(6), idatA, idatB, iend]);
  assert.deepEqual(pngPixelAt(split, 0, 0).data, { r: 255, g: 0, b: 0, a: 255 });
  const text = chunk("tEXt", Buffer.from("k\0v"));
  const interrupted = Buffer.concat([sig, ihdr(6), idatA, text, idatB, iend]);
  assert.equal(pngPixelAt(interrupted, 0, 0).ok, false);
  // For grayscale and truecolor, matching the transparency key
  // is different from drawing the same color as opaque.
  for (const [type, key, match, other] of [
    [0, [0, 120], [0, 120], [0, 121]],
    [2, [0, 120, 0, 90, 0, 60], [0, 120, 90, 60], [0, 120, 90, 61]],
  ]) {
    for (const [pixel, alpha] of [[match, 0], [other, 255]]) {
      const png = Buffer.concat([
        sig, ihdr(type), chunk("tRNS", Buffer.from(key)),
        chunk("IDAT", deflateSync(Buffer.from(pixel))), iend,
      ]);
      const result = pngPixelAt(png, 0, 0);
      assert.equal(result.ok, true);
      assert.equal(result.data.a, alpha);
    }
    // PNG §11.3.1.1: encoders should zero the high byte, but decoders
    // must mask it. Vary that byte independently for every channel.
    for (const highByte of type === 0 ? [0] : [0, 2, 4]) {
      const highKey = [...key];
      highKey[highByte] = 1;
      for (let index = 1; index < match.length; index++) {
        const differentPixel = [...match];
        differentPixel[index]++;
        for (const [pixel, alpha] of [[match, 0], [differentPixel, 255]]) {
          const png = Buffer.concat([
            sig, ihdr(type), chunk("tRNS", Buffer.from(highKey)),
            chunk("IDAT", deflateSync(Buffer.from(pixel))), iend,
          ]);
          const result = pngPixelAt(png, 0, 0);
          assert.equal(result.ok, true);
          const [r, g = r, b = r] = pixel.slice(1);
          assert.deepEqual(result.data, { r, g, b, a: alpha });
        }
      }
    }
    // A truly invalid chunk length, unlike nonzero ignored bits,
    // must still be rejected with a correctly formed PNG envelope.
    for (const invalidKey of [key.slice(0, -1), [...key, 0]]) {
      const png = Buffer.concat([
        sig, ihdr(type), chunk("tRNS", Buffer.from(invalidKey)),
        chunk("IDAT", deflateSync(Buffer.from(match))), iend,
      ]);
      assert.match(pngPixelAt(png, 0, 0).error?.message ?? "", /invalid PNG tRNS/);
    }
  }
  // Inflated IDAT must be exactly the declared scanlines: extra or
  // missing rows, and non-zero compression/filter methods (PNG only
  // defines 0), fail closed. The valid 1x1 above still reads.
  const extraRow = Buffer.concat([
    sig, ihdr(6),
    chunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0, 255, 0, 0, 0, 0, 255]))),
    iend,
  ]);
  assert.equal(pngPixelAt(extraRow, 0, 0).ok, false);
  const shortRow = Buffer.concat([
    sig, ihdr(6), chunk("IDAT", deflateSync(Buffer.from([0, 255, 0]))), iend,
  ]);
  assert.equal(pngPixelAt(shortRow, 0, 0).ok, false);
  for (const byteIndex of [10, 11]) {
    const data = Buffer.alloc(13);
    data.writeUInt32BE(1, 0);
    data.writeUInt32BE(1, 4);
    data[8] = 8;
    data[9] = 6;
    data[byteIndex] = 1;
    const png = Buffer.concat([sig, chunk("IHDR", data), chunk("IDAT", compressed), iend]);
    assert.equal(pngPixelAt(png, 0, 0).ok, false);
  }
  // IEND is empty and final: data in IEND or bytes after it are not
  // silently ignored.
  const fatIend = Buffer.concat([
    sig, ihdr(6), chunk("IDAT", compressed), chunk("IEND", Buffer.from([0])),
  ]);
  assert.equal(pngPixelAt(fatIend, 0, 0).ok, false);
  const trailing = Buffer.concat([valid, Buffer.from([0])]);
  assert.equal(pngPixelAt(trailing, 0, 0).ok, false);
});

test("unknown PNG critical chunk fails closed, unknown ancillary is ignored (Q-05 slice 82)", async () => {
  // Success condition: a tile carrying a chunk this decoder does not
  // understand must read as a pixel only when PNG marks that chunk
  // ancillary (lowercase first letter); an unknown critical chunk
  // (uppercase first letter) is a parse error, never a pixel, and
  // downstream it is a per-layer error that is not cached.
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0);
  ihdrData.writeUInt32BE(1, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const ihdr = chunk("IHDR", ihdrData);
  const idat = chunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0, 255])));
  const iend = chunk("IEND", Buffer.alloc(0));
  // W3C PNG Third Edition §§5.4/13.1/14.2: valid private names
  // VpAB/vpAB differ only in the ancillary bit; fix the payload,
  // image chunks, placement and valid CRCs on both sides.
  const ancillary = chunk("vpAB", Buffer.from([1, 2]));
  const critical = chunk("VpAB", Buffer.from([1, 2]));
  for (const afterIdat of [false, true]) {
    const assemble = (extra) => Buffer.concat(afterIdat
      ? [sig, ihdr, idat, extra, iend] : [sig, ihdr, extra, idat, iend]);
    const normal = pngPixelAt(Buffer.concat([sig, ihdr, idat, iend]), 0, 0);
    assert.deepEqual(normal.data, { r: 255, g: 0, b: 0, a: 255 });
    const ancillaryPng = assemble(ancillary);
    const criticalPng = assemble(critical);
    assertPrivateChunkStructure(ancillaryPng, "vpAB", "core ancillary", afterIdat);
    assertPrivateChunkStructure(criticalPng, "VpAB", "core critical", afterIdat);
    assert.deepEqual(pngPixelAt(ancillaryPng, 0, 0).data, normal.data);
    assert.deepEqual(pngPixelAt(assemble(chunk("tEXt", Buffer.from("k\0v"))), 0, 0).data, normal.data);
    const result = pngPixelAt(criticalPng, 0, 0);
    assert.equal(result.ok, false);
    assert.equal(result.error?.kind, "parse");
    assert.match(result.error?.message ?? "", /unknown PNG critical chunk: VpAB/);
  }
  // Downstream: a flood tile with an unknown critical chunk is a
  // per-layer error (not not-colored), is not cached, and the intact
  // tsunami layer still reports normally.
  const clear = makeTilePng([0, 0, 0, 0]);
  const idatAt = clear.indexOf("IDAT") - 4;
  const badTile = Buffer.concat([
    clear.subarray(0, idatAt), critical, clear.subarray(idatAt),
  ]);
  const cache = new HazardTileCache();
  let floodCalls = 0;
  const fetchFn = async (url) => {
    if (url.includes("01_flood")) {
      floodCalls++;
      return new Response(badTile, { status: 200 });
    }
    return new Response(clear, { status: 200 });
  };
  const opts = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
    fetchFn,
    tileCache: cache,
  };
  const first = await getHazardAt(opts);
  assert.equal(first.ok, true);
  assert.equal(first.data.layers[0].status, "error");
  assert.match(first.data.layers[0].error, /unknown PNG critical chunk/);
  assert.equal(first.data.layers[1].status, "not-colored");
  const second = await getHazardAt(opts);
  assert.equal(second.ok, true);
  assert.equal(floodCalls, 2); // error tile was not cached
});

test("malformed or forbidden PNG PLTE fails closed, suggested palette still reads (Q-05 slice 87)", async () => {
  // For hazard tiles, malformed or forbidden PLTE is a parse error,
  // never a pixel, and a per-layer error is not cached. Our reader
  // applies this fail-closed policy even to the optional suggested
  // palette of truecolor images.
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const rawByType = {
    0: [0, 128],
    2: [0, 255, 0, 0],
    3: [0, 0],
    4: [0, 128, 77],
    6: [0, 255, 0, 0, 73],
  };
  const png = (colorType, plte, samples = rawByType[colorType]) => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(1, 0);
    ihdrData.writeUInt32BE(1, 4);
    ihdrData[8] = 8;
    ihdrData[9] = colorType;
    return Buffer.concat([
      sig,
      chunk("IHDR", ihdrData),
      ...(plte === undefined ? [] : [chunk("PLTE", plte)]),
      chunk("IDAT", deflateSync(Buffer.from(samples))),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  };
  const red = Buffer.from([255, 0, 0]);
  // Indexed PLTE is authoritative. Test both bounds, including actual
  // lookup at the highest legal index.
  const full = Buffer.alloc(768);
  full.set(red, 0);
  full.set([0, 110, 205], 765);
  assert.deepEqual(pngPixelAt(png(3, red), 0, 0).data, { r: 255, g: 0, b: 0, a: 255 });
  assert.deepEqual(pngPixelAt(png(3, full, [0, 255]), 0, 0).data, { r: 0, g: 110, b: 205, a: 255 });

  // Truecolor and RGBA retain the original RGB (and alpha), not the
  // intentionally different green suggested color in PLTE. The only
  // difference from the valid positive control is the added PLTE.
  const green = Buffer.from([0, 255, 0]);
  for (const [type, alpha] of [[2, 255], [6, 73]]) {
    const plain = pngPixelAt(png(type), 0, 0);
    const suggested = pngPixelAt(png(type, green), 0, 0);
    assert.equal(plain.ok, true);
    assert.equal(suggested.ok, true);
    const expected = { r: 255, g: 0, b: 0, a: alpha };
    assert.deepEqual(plain.data, expected);
    assert.deepEqual(suggested.data, expected);
    assert.deepEqual(suggested.data, plain.data);
  }
  for (const [colorType, alpha] of [[0, 255], [4, 77]]) {
    assert.deepEqual(pngPixelAt(png(colorType), 0, 0).data, { r: 128, g: 128, b: 128, a: alpha });
    const result = pngPixelAt(png(colorType, green), 0, 0);
    assert.equal(result.ok, false);
    assert.equal(result.error?.kind, "parse");
    assert.equal(result.error?.message, `PNG PLTE chunk not allowed for color type ${colorType}`);
  }
  // Empty, incomplete RGB entries, and one entry over the limit.
  for (const [colorType, length] of [[3, 0], [3, 1], [3, 2], [3, 4], [3, 771], [2, 4], [6, 4]]) {
    const result = pngPixelAt(png(colorType, Buffer.alloc(length)), 0, 0);
    assert.equal(result.ok, false);
    assert.equal(result.error?.kind, "parse");
    assert.equal(result.error?.message, `invalid PNG PLTE length: ${length}`);
  }
  // Downstream: an RGBA flood tile carrying a 4-byte PLTE is a
  // per-layer error (not not-colored), is not cached, and the intact
  // tsunami layer still reports normally.
  const clear = makeTilePng([0, 0, 0, 0]);
  const idatAt = clear.indexOf("IDAT") - 4;
  const badTile = Buffer.concat([
    clear.subarray(0, idatAt),
    chunk("PLTE", Buffer.from([255, 0, 0, 0])),
    clear.subarray(idatAt),
  ]);
  const cache = new HazardTileCache();
  let floodCalls = 0;
  const fetchFn = async (url) => {
    if (url.includes("01_flood")) {
      floodCalls++;
      return new Response(badTile, { status: 200 });
    }
    return new Response(clear, { status: 200 });
  };
  const opts = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
    fetchFn,
    tileCache: cache,
  };
  const first = await getHazardAt(opts);
  assert.equal(first.ok, true);
  assert.equal(first.data.layers[0].status, "error");
  assert.match(first.data.layers[0].error, /invalid PNG PLTE length: 4/);
  assert.equal(first.data.layers[1].status, "not-colored");
  const second = await getHazardAt(opts);
  assert.equal(second.ok, true);
  assert.equal(floodCalls, 2); // error tile was not cached
});

test("getHazardAt fails closed per layer on wrong-dimension tiles and does not cache them", async () => {
  const cache = new HazardTileCache();
  const clear = makeTilePng([0, 0, 0, 0]);
  let floodCalls = 0;
  let tsunamiCalls = 0;
  const fetchFn = async (url) => {
    if (url.includes("01_flood")) {
      floodCalls++;
      // First answer is a colored 512x512 tile: must become "error",
      // never "colored"/"not-colored" read at the wrong pixel. The
      // retry then serves a proper 256x256 tile.
      return new Response(
        floodCalls === 1
          ? makeTilePng([255, 0, 0, 200], 512, 512)
          : makeTilePng([255, 0, 0, 200]),
      );
    }
    tsunamiCalls++;
    return new Response(clear);
  };
  const base = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
    tileCache: cache,
    fetchFn,
  };
  const first = await getHazardAt(base);
  assert.equal(first.ok, true);
  const byId = Object.fromEntries(first.data.layers.map((l) => [l.layer, l]));
  assert.equal(byId["flood-l2"].status, "error");
  assert.match(byId["flood-l2"].error, /512x512/);
  assert.equal(byId["flood-l2"].rgba, undefined);
  assert.equal(byId["tsunami"].status, "not-colored");

  // The wrong-dimension tile was not cached: the next call refetches
  // flood (and now succeeds), while the valid tsunami tile is reused.
  const second = await getHazardAt(base);
  assert.equal(second.ok, true);
  assert.equal(second.data.layers[0].status, "colored");
  assert.equal(second.data.layers[0].tileFromCache, false);
  assert.equal(floodCalls, 2);
  assert.equal(tsunamiCalls, 1);
});

test("getHazardAt validates cached tiles too and evicts wrong-dimension entries", async () => {
  const cache = new HazardTileCache();
  // Seed the cache directly with a 512x512 tile under the flood key
  // for Yokohama station z17, as a stale/foreign entry could exist.
  cache.set("flood-l2/17/116370/51709", {
    kind: "tile",
    bytes: makeTilePng([0, 0, 0, 0], 512, 512),
    fetchedAtMs: Date.now(),
  });
  let floodCalls = 0;
  const fetchFn = async (url) => {
    if (url.includes("01_flood")) {
      floodCalls++;
      return new Response(makeTilePng([255, 0, 0, 200]));
    }
    return new Response(makeTilePng([0, 0, 0, 0]));
  };
  const base = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
    tileCache: cache,
    fetchFn,
  };
  // The cached 512x512 transparent tile must not yield "not-colored".
  const first = await getHazardAt(base);
  assert.equal(first.ok, true);
  assert.equal(first.data.layers[0].status, "error");
  assert.match(first.data.layers[0].error, /512x512/);
  assert.equal(floodCalls, 0);
  // It was evicted, so the next call refetches and succeeds.
  const second = await getHazardAt(base);
  assert.equal(second.ok, true);
  assert.equal(second.data.layers[0].status, "colored");
  assert.equal(floodCalls, 1);
});

test("getHazardAt fails closed overall when every tile has wrong dimensions", async () => {
  const res = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: false,
    fetchFn: async () =>
      new Response(makeTilePng([0, 0, 0, 0], 512, 512)),
  });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /unexpected hazard tile dimensions 512x512/);
});

test("getHazardAt: landslide layers are opt-in, excluded is 未判定 not safe", async () => {
  const clear = makeTilePng([0, 0, 0, 0]);
  const urls = [];
  const res = await getHazardAt({
    lat: 35.4657, lon: 139.6223, tileCache: false,
    fetchFn: async (url) => { urls.push(url); return new Response(clear); },
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.layers.length, 3);
  assert.ok(res.data.layers.every((l) => !l.layer.startsWith("landslide-")));
  assert.equal(res.data.landslideIncluded, false);
  assert.match(res.data.landslideNotice, /未判定/);
  assert.match(res.data.landslideNotice, /神奈川・京都・和歌山・広島・長崎・鳥取/);
  assert.match(res.data.disclaimer, /未判定/);
  assert.equal(urls.length, 3);
  // Explicit landslide layer without opt-in: error, no fetch.
  let called = false;
  const denied = await getHazardAt({
    lat: 35.4657, lon: 139.6223, layers: ["landslide-debris-flow"],
    fetchFn: async () => { called = true; return new Response(clear); },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.kind, "invalid-input");
  assert.match(denied.error.message, /includeLandslide/);
  assert.equal(called, false);
  // Non-boolean opt-in is invalid input.
  const bad = await getHazardAt({
    lat: 35.4657, lon: 139.6223, includeLandslide: "yes",
    fetchFn: async () => new Response(clear),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.kind, "invalid-input");
  // Opt-in with no layers: all 6 judged, terms notice present.
  const all = await getHazardAt({
    lat: 35.4657, lon: 139.6223, includeLandslide: true, tileCache: false,
    fetchFn: async () => new Response(clear),
  });
  assert.equal(all.ok, true);
  assert.equal(all.data.layers.length, 6);
  assert.equal(all.data.landslideIncluded, true);
  assert.match(all.data.landslideNotice, /条件付公開/);
});

test("getHazardAt: partial landslide selection notice names judged/unjudged layers", async () => {
  const clear = makeTilePng([0, 0, 0, 0]);
  const partial = await getHazardAt({
    lat: 35.4657, lon: 139.6223, tileCache: false,
    layers: ["flood-l2", "landslide-debris-flow"],
    includeLandslide: true,
    fetchFn: async () => new Response(clear),
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.data.landslideIncluded, true);
  assert.match(partial.data.landslideNotice, /判定したのは「土砂災害警戒区域（土石流）」のみ/);
  assert.match(partial.data.landslideNotice, /残りの「土砂災害警戒区域（急傾斜地の崩壊）」・「土砂災害警戒区域（地すべり）」は未判定/);
  assert.ok(!partial.data.landslideNotice.includes("土砂災害3レイヤーを含みます"));
  assert.match(partial.data.disclaimer, /未判定/);
  // includeLandslide: true but layers names no landslide layer:
  // nothing judged, and the notice must say so instead of claiming
  // inclusion or plain opt-out.
  const noneJudged = await getHazardAt({
    lat: 35.4657, lon: 139.6223, tileCache: false,
    layers: ["flood-l2"],
    includeLandslide: true,
    fetchFn: async () => new Response(clear),
  });
  assert.equal(noneJudged.ok, true);
  assert.equal(noneJudged.data.landslideIncluded, false);
  assert.match(noneJudged.data.landslideNotice, /土砂災害3レイヤーは未判定/);
  assert.match(noneJudged.data.landslideNotice, /含まれていないため判定していません/);
  assert.ok(!noneJudged.data.landslideNotice.includes("土砂災害3レイヤーを含みます"));
});

test("inundationDepthBandForPixel maps exact inland-flood legend colors", () => {
  // Official inland legend (img/naisui_legend.png): same RGB values as
  // flood, different low bands. 0-0.1m is not drawn at all.
  const band = (r, g, b, a = 255) =>
    inundationDepthBandForPixel("inland-flood", { r, g, b, a });
  assert.deepEqual(band(255, 255, 179), {
    labelJa: "0.1m以上0.3m未満", minMeters: 0.1, maxMeters: 0.3,
  });
  assert.deepEqual(band(247, 245, 169), {
    labelJa: "0.1m以上0.5m未満", minMeters: 0.1, maxMeters: 0.5,
  });
  assert.equal(band(248, 225, 166).labelJa, "0.5m以上1.0m未満");
  assert.equal(band(255, 216, 192).labelJa, "0.5m以上3.0m未満");
  assert.equal(band(255, 183, 183).labelJa, "3.0m以上5.0m未満");
  assert.equal(band(255, 145, 145).labelJa, "5.0m以上10.0m未満");
  assert.equal(band(242, 133, 201).labelJa, "10.0m以上20.0m未満");
  assert.deepEqual(band(220, 122, 220), {
    labelJa: "20.0m以上", minMeters: 20, maxMeters: null,
  });
  // The same colors on flood mean different (wider) bands: the inland
  // mapping must not leak into flood or vice versa.
  assert.equal(
    inundationDepthBandForPixel("flood-l2", { r: 247, g: 245, b: 169, a: 255 }).labelJa,
    "0.5m未満",
  );
  assert.equal(
    inundationDepthBandForPixel("flood-l2", { r: 255, g: 255, b: 179, a: 255 }).labelJa,
    "0.3m未満",
  );
  // Semi-transparent / unknown colors are never guessed.
  assert.equal(band(247, 245, 169, 128), undefined);
  assert.equal(band(1, 2, 3), undefined);
});

test("getHazardAt: inland-flood is explicit-only, unjudged is 未判定 not safe", async () => {
  const clear = makeTilePng([0, 0, 0, 0]);
  // Default: not judged, no inland tile fetched, notice disclosed.
  const urls = [];
  const res = await getHazardAt({
    lat: 35.4657, lon: 139.6223, tileCache: false,
    fetchFn: async (url) => { urls.push(url); return new Response(clear); },
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.layers.length, 3);
  assert.equal(res.data.inlandFloodIncluded, false);
  assert.match(res.data.inlandFloodNotice, /内水（雨水出水）浸水想定レイヤーは未判定です（不明。安全を意味しません）/);
  assert.match(res.data.inlandFloodNotice, /掲載は65市町村のみ/);
  assert.match(res.data.disclaimer, /内水（雨水出水）浸水想定レイヤーは未判定です/);
  assert.ok(urls.every((u) => !u.includes("02_naisui")));
  // includeLandslide does not silently add inland-flood either.
  const all = await getHazardAt({
    lat: 35.4657, lon: 139.6223, includeLandslide: true, tileCache: false,
    fetchFn: async (url) => { urls.push(url); return new Response(clear); },
  });
  assert.equal(all.ok, true);
  assert.equal(all.data.layers.length, 6);
  assert.equal(all.data.inlandFloodIncluded, false);
  assert.ok(urls.every((u) => !u.includes("02_naisui")));
  // Explicit selection judges it, with the inland legend bands and
  // the coverage / scope limits in the notice.
  const inlandUrls = [];
  const explicit = await getHazardAt({
    lat: 35.4657, lon: 139.6223, tileCache: false,
    layers: ["inland-flood"],
    fetchFn: async (url) => {
      inlandUrls.push(url);
      return new Response(makeTilePng([247, 245, 169, 255]));
    },
  });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.data.layers.length, 1);
  assert.equal(explicit.data.layers[0].layer, "inland-flood");
  assert.equal(explicit.data.layers[0].labelJa, "内水（雨水出水）浸水想定区域");
  assert.equal(explicit.data.layers[0].status, "colored");
  assert.equal(explicit.data.layers[0].depthBand.labelJa, "0.1m以上0.5m未満");
  assert.match(inlandUrls[0], /02_naisui_data\/17\/116370\/51709\.png$/);
  assert.equal(explicit.data.inlandFloodIncluded, true);
  assert.match(explicit.data.inlandFloodNotice, /内水（雨水出水）浸水想定レイヤーを含みます。掲載は65市町村のみ/);
  assert.match(explicit.data.inlandFloodNotice, /浸水深0m〜0\.1mの範囲は表示されず/);
  assert.match(explicit.data.inlandFloodNotice, /河川の氾濫・高潮等による浸水は考慮されていません/);
  assert.match(explicit.data.disclaimer, /着色なし・タイルなしは安全を意味しません/);
  // A 404 inland tile is no-tile (unknown), never "no inland risk".
  const noTile = await getHazardAt({
    lat: 35.4657, lon: 139.6223, tileCache: false,
    layers: ["inland-flood"],
    fetchFn: async () => new Response("not found", { status: 404 }),
  });
  assert.equal(noTile.ok, true);
  assert.equal(noTile.data.layers[0].status, "no-tile");
  assert.equal(noTile.data.layers[0].depthBand, undefined);
});

test("Q-01 slice 83: summary names partial-unknown layers explicitly", async () => {
  const clear = makeTilePng([0, 0, 0, 0]);
  let calls = 0;
  const res = await getHazardAt({
    lat: 35.4657, lon: 139.6223, tileCache: false,
    fetchFn: async () => {
      calls++;
      // First layer: no tile (unknown). Rest: judged clear.
      return calls === 1
        ? new Response("not found", { status: 404 })
        : new Response(clear);
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.summary.partialUnknown, true);
  assert.equal(res.data.summary.unknownLayers.length, 1);
  assert.equal(res.data.summary.judgedLayers.length, 2);
  assert.deepEqual(
    [...res.data.summary.judgedLayers, ...res.data.summary.unknownLayers].sort(),
    res.data.layers.map((l) => l.layer).sort(),
  );
  const allClear = await getHazardAt({
    lat: 35.4657, lon: 139.6223, tileCache: false,
    fetchFn: async () => new Response(clear),
  });
  assert.equal(allClear.data.summary.partialUnknown, false);
  assert.deepEqual(allClear.data.summary.unknownLayers, []);
  const allUnknown = await getHazardAt({
    lat: 35.4657, lon: 139.6223, tileCache: false,
    fetchFn: async () => new Response("not found", { status: 404 }),
  });
  assert.equal(allUnknown.ok, true);
  assert.equal(allUnknown.data.summary.partialUnknown, false);
  assert.deepEqual(allUnknown.data.summary.judgedLayers, []);
  assert.equal(allUnknown.data.summary.unknownLayers.length, 3);
});


test("synthetic hazard truncation removes only the final IEND chunk from a 200 body", async () => {
  for (const [layer, option] of [["01_flood_l2_shinsuishin_data", "truncateFlood"], ["04_tsunami_newlegend_data", "truncateTsunami"]]) {
    const url = `https://disaportaldata.gsi.go.jp/raster/${layer}/17/116370/51709.png`;
    const complete = hazardTileMockResponse(url);
    const truncated = hazardTileMockResponse(url, { [option]: true });
    assert.equal(complete.status, 200);
    assert.equal(truncated.status, 200);
    const valid = Buffer.from(await complete.arrayBuffer());
    const partial = Buffer.from(await truncated.arrayBuffer());
    assert.equal(valid.readUInt32BE(valid.length - 12), 0);
    assert.equal(valid.subarray(valid.length - 8, valid.length - 4).toString("ascii"), "IEND");
    assert.deepEqual(partial, valid.subarray(0, -12));
  }
});

test("undefined PNG scanline filter anywhere fails closed, defined filters still read (Q-05 slice 92)", async () => {
  // PNG defines scanline filter types 0-4 only. A tile whose
  // requested pixel row is intact but a later row carries an
  // undefined filter is malformed as a whole: it must become a
  // parse error (unknown), never a colored/not-colored judgment
  // read from the rows before the corruption.
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = (width, height, raw) => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(width, 0);
    ihdrData.writeUInt32BE(height, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 6; // RGBA
    return Buffer.concat([
      sig,
      chunk("IHDR", ihdrData),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  };
  // 1x3 RGBA: red row, then a row whose filter byte varies, then a
  // transparent row. The only difference between cases is that one
  // filter byte.
  for (const filter of [0, 1, 2, 3, 4]) {
    const raw = Buffer.from([
      0, 255, 0, 0, 255,
      filter, 0, 0, 0, 0,
      0, 0, 0, 0, 0,
    ]);
    const tile = png(1, 3, raw);
    assert.deepEqual(pngPixelAt(tile, 0, 0).data, { r: 255, g: 0, b: 0, a: 255 });
    assert.deepEqual(pngPixelAt(tile, 0, 2).data, { r: 0, g: 0, b: 0, a: 0 });
  }
  for (const filter of [5, 255]) {
    const raw = Buffer.from([
      0, 255, 0, 0, 255,
      filter, 0, 0, 0, 0,
      0, 0, 0, 0, 0,
    ]);
    const tile = png(1, 3, raw);
    for (const pixelY of [0, 2]) {
      const result = pngPixelAt(tile, 0, pixelY);
      assert.equal(result.ok, false);
      assert.equal(result.error?.kind, "parse");
      assert.equal(
        result.error?.message,
        `unsupported PNG scanline filter: ${filter}`,
      );
    }
  }
  // Downstream: a 256x256 flood tile whose last row (below the
  // requested pixel) has filter 5 is a per-layer error, is not
  // cached, and the intact tsunami layer still reports normally.
  // The same tile with filter 0 on that row is the positive control.
  const tileWithLastRowFilter = (filter) => {
    const stride = 256 * 4;
    const raw = Buffer.alloc(256 * (stride + 1));
    raw[255 * (stride + 1)] = filter;
    return png(256, 256, raw);
  };
  const clear = tileWithLastRowFilter(0);
  const badTile = tileWithLastRowFilter(5);
  const cache = new HazardTileCache();
  let floodCalls = 0;
  const fetchFn = async (url) => {
    if (url.includes("01_flood")) {
      floodCalls++;
      return new Response(badTile, { status: 200 });
    }
    return new Response(clear, { status: 200 });
  };
  const opts = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
    fetchFn,
    tileCache: cache,
  };
  const first = await getHazardAt(opts);
  assert.equal(first.ok, true);
  assert.equal(first.data.layers[0].status, "error");
  assert.match(first.data.layers[0].error, /unsupported PNG scanline filter: 5/);
  assert.equal(first.data.layers[1].status, "not-colored");
  const second = await getHazardAt(opts);
  assert.equal(second.ok, true);
  assert.equal(floodCalls, 2); // error tile was not cached
});

test("out-of-range PNG palette index anywhere fails closed, valid indices still read (Q-05 slice 97)", async () => {
  // Success means: every pixel index in a palette tile references a
  // PLTE entry. A tile whose requested pixel is intact but a later
  // pixel carries an index with no palette entry is malformed as a
  // whole: a parse error (unknown), never a colored/not-colored
  // judgment read from the intact part. Valid indices, including
  // the last PLTE entry and its tRNS alpha, read exactly as before.
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const palettePng = (width, height, raw, plte, trns) => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(width, 0);
    ihdrData.writeUInt32BE(height, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 3; // palette
    return Buffer.concat([
      sig,
      chunk("IHDR", ihdrData),
      chunk("PLTE", Buffer.from(plte)),
      ...(trns ? [chunk("tRNS", Buffer.from(trns))] : []),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  };
  // 2x2, two entries: index 0 = red a=200, index 1 (last) = green a=128.
  const plte = [255, 0, 0, 0, 255, 0];
  const trns = [200, 128];
  const valid = palettePng(2, 2, Buffer.from([0, 0, 1, 0, 1, 0]), plte, trns);
  assert.deepEqual(pngPixelAt(valid, 0, 0).data, { r: 255, g: 0, b: 0, a: 200 });
  assert.deepEqual(pngPixelAt(valid, 1, 0).data, { r: 0, g: 255, b: 0, a: 128 });
  assert.deepEqual(pngPixelAt(valid, 0, 1).data, { r: 0, g: 255, b: 0, a: 128 });
  // Only the final pixel's index breaks the one condition: 2 is the
  // first index past the last entry, 255 the largest possible.
  for (const badIndex of [2, 255]) {
    const bad = palettePng(2, 2, Buffer.from([0, 0, 1, 0, 1, badIndex]), plte, trns);
    for (const [x, y] of [[0, 0], [1, 1]]) {
      const result = pngPixelAt(bad, x, y);
      assert.equal(result.ok, false);
      assert.equal(result.error?.kind, "parse");
      assert.equal(result.error?.message, `palette index ${badIndex} out of range`);
    }
  }
  // Indices are checked after unfiltering, not on stored bytes:
  // a Sub row storing [1, 1] is indices [1, 2] (bad), while [1, 0]
  // is indices [1, 1] (valid, last entry twice).
  const subBad = palettePng(2, 1, Buffer.from([1, 1, 1]), plte, trns);
  assert.equal(pngPixelAt(subBad, 0, 0).error?.message, "palette index 2 out of range");
  const subValid = palettePng(2, 1, Buffer.from([1, 1, 0]), plte, trns);
  assert.deepEqual(pngPixelAt(subValid, 0, 0).data, { r: 0, g: 255, b: 0, a: 128 });
  // Downstream: a 256x256 one-entry palette flood tile whose very
  // last pixel is index 1 is a per-layer error, is not cached, and
  // the intact tsunami layer still reports normally. The same tile
  // with index 0 there is the positive control (colored, a=200).
  const tileWithLastIndex = (index) => {
    const raw = Buffer.alloc(256 * (1 + 256));
    raw[raw.length - 1] = index;
    return palettePng(256, 256, raw, [255, 0, 0], [200]);
  };
  const clear = makeTilePng([0, 0, 0, 0]);
  const cache = new HazardTileCache();
  let floodCalls = 0;
  let badTile = true;
  const fetchFn = async (url) => {
    if (url.includes("01_flood")) {
      floodCalls++;
      return new Response(tileWithLastIndex(badTile ? 1 : 0), { status: 200 });
    }
    return new Response(clear, { status: 200 });
  };
  const opts = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
    fetchFn,
    tileCache: cache,
  };
  const first = await getHazardAt(opts);
  assert.equal(first.ok, true);
  assert.equal(first.data.layers[0].status, "error");
  assert.match(first.data.layers[0].error, /palette index 1 out of range/);
  assert.equal(first.data.layers[1].status, "not-colored");
  const second = await getHazardAt(opts);
  assert.equal(second.ok, true);
  assert.equal(floodCalls, 2); // error tile was not cached
  badTile = false;
  const repaired = await getHazardAt(opts);
  assert.equal(repaired.ok, true);
  assert.equal(repaired.data.layers[0].status, "colored");
  assert.deepEqual(repaired.data.layers[0].rgba, { r: 255, g: 0, b: 0, a: 200 });
});

test("trailing bytes after the PNG IDAT zlib stream fail closed, split IDAT still reads (Q-05 slice 102)", async () => {
  // Success means: the IDAT chunks hold exactly one zlib stream.
  // Bytes after the stream's end (which Node's inflate silently
  // skips) make the tile malformed as a whole: a parse error
  // (unknown), never a judgment read from the intact stream.
  // Splitting that same stream across IDAT chunks -- the form PNG
  // expressly permits -- and empty IDAT chunks read as before.
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const rgbaPng = (width, height, idatChunks) => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(width, 0);
    ihdrData.writeUInt32BE(height, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 6; // RGBA
    return Buffer.concat([
      sig,
      chunk("IHDR", ihdrData),
      ...idatChunks.map((data) => chunk("IDAT", data)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  };
  // 1x1 red a=200, filter 0.
  const stream = deflateSync(Buffer.from([0, 255, 0, 0, 200]));
  const exact = rgbaPng(1, 1, [stream]);
  assert.deepEqual(pngPixelAt(exact, 0, 0).data, { r: 255, g: 0, b: 0, a: 200 });
  // Only the trailing bytes break the one condition: a single zero
  // byte, then a whole second zlib stream appended after the first.
  for (const trailing of [Buffer.from([0]), stream]) {
    const bad = rgbaPng(1, 1, [Buffer.concat([stream, trailing])]);
    const result = pngPixelAt(bad, 0, 0);
    assert.equal(result.ok, false);
    assert.equal(result.error?.kind, "parse");
    assert.equal(result.error?.message,
      `PNG IDAT has ${trailing.length} trailing byte(s) after zlib stream`);
  }
  // Trailing bytes in a later IDAT chunk are still trailing: the
  // stream ended in the first chunk.
  const lateTrailing = rgbaPng(1, 1, [stream, Buffer.from([0])]);
  assert.equal(pngPixelAt(lateTrailing, 0, 0).error?.message,
    "PNG IDAT has 1 trailing byte(s) after zlib stream");
  // Officially permitted forms still read the same pixel: the
  // stream split across two IDAT chunks, and empty IDAT chunks
  // around it.
  const split = rgbaPng(1, 1, [stream.subarray(0, 3), stream.subarray(3)]);
  assert.deepEqual(pngPixelAt(split, 0, 0).data, { r: 255, g: 0, b: 0, a: 200 });
  const emptyAround = rgbaPng(1, 1, [Buffer.alloc(0), stream, Buffer.alloc(0)]);
  assert.deepEqual(pngPixelAt(emptyAround, 0, 0).data, { r: 255, g: 0, b: 0, a: 200 });
  // Downstream: a 256x256 flood tile with one trailing IDAT byte
  // is a per-layer error, is not cached, and the intact tsunami
  // layer still reports normally. Removing the byte is the
  // positive control (colored, a=200).
  const tileWithTrailing = (trailing) => {
    const png = makeTilePng([255, 0, 0, 200]);
    if (!trailing) return png;
    const idatLength = png.readUInt32BE(33);
    const data = Buffer.concat([
      png.subarray(41, 41 + idatLength), Buffer.from([0]),
    ]);
    return Buffer.concat([
      png.subarray(0, 33), chunk("IDAT", data),
      png.subarray(41 + idatLength + 4),
    ]);
  };
  const clear = makeTilePng([0, 0, 0, 0]);
  const cache = new HazardTileCache();
  let floodCalls = 0;
  let badTile = true;
  const fetchFn = async (url) => {
    if (url.includes("01_flood")) {
      floodCalls++;
      return new Response(tileWithTrailing(badTile), { status: 200 });
    }
    return new Response(clear, { status: 200 });
  };
  const opts = {
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
    fetchFn,
    tileCache: cache,
  };
  const first = await getHazardAt(opts);
  assert.equal(first.ok, true);
  assert.equal(first.data.layers[0].status, "error");
  assert.match(first.data.layers[0].error,
    /PNG IDAT has 1 trailing byte\(s\) after zlib stream/);
  assert.equal(first.data.layers[1].status, "not-colored");
  const second = await getHazardAt(opts);
  assert.equal(second.ok, true);
  assert.equal(floodCalls, 2); // error tile was not cached
  badTile = false;
  const repaired = await getHazardAt(opts);
  assert.equal(repaired.ok, true);
  assert.equal(repaired.data.layers[0].status, "colored");
  assert.deepEqual(repaired.data.layers[0].rgba, { r: 255, g: 0, b: 0, a: 200 });
});
