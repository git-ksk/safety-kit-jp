import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getHazardAt,
  inundationDepthBandForPixel,
  landslideZoneForPixel,
  pngPixelAt,
  tilePixelForLatLon,
} from "../dist/index.js";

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

function makeTilePng(rgba) {
  // 256x256 RGBA, every pixel = rgba, filter 0.
  const stride = 256 * 4;
  const raw = Buffer.alloc(256 * (stride + 1));
  for (let y = 0; y < 256; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < 256; x++) {
      raw.set(rgba, rowStart + 1 + x * 4);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    // CRC is not verified by the decoder; write zeros.
    return Buffer.concat([len, body, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(256, 0);
  ihdr.writeUInt32BE(256, 4);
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
  assert.equal(res.source.name, "ハザードマップポータルサイト（国土地理院）");
  assert.ok(res.source.retrievedAt);
});

test("getHazardAt keeps per-layer errors without fabricating results", async () => {
  const res = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2", "tsunami"],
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
