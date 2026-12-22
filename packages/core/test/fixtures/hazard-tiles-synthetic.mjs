import { deflateSync, inflateSync } from "node:zlib";
import assert from "node:assert/strict";
import { pngPixelAt } from "../../dist/hazard.js";
import { downstreamOutageUrls } from "./downstream-lookup-contract.mjs";

// Uniform-color 256x256 RGBA PNG (filter 0) with valid chunk CRCs,
// like the tiles the portal serves (the decoder verifies them; same
// approach as packages/core/test/hazard.test.mjs).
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
function makeTilePng(rgba, size = 256, interlaced = false) {
  const width = size;
  const height = size;
  const rows = [];
  if (interlaced) {
    // Genuine Adam7 pass layout (filter 0, uniform color): a valid
    // interlaced PNG the decoder must refuse outright, never misread
    // as non-interlaced scanlines sampling the wrong pixel.
    const passes = [
      [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
      [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
    ];
    for (const [xStart, yStart, xStep, yStep] of passes) {
      const cols = Math.ceil((width - xStart) / xStep);
      const passRows = Math.ceil((height - yStart) / yStep);
      for (let y = 0; y < passRows; y++) {
        const row = Buffer.alloc(1 + cols * 4);
        for (let x = 0; x < cols; x++) row.set(rgba, 1 + x * 4);
        rows.push(row);
      }
    }
  } else {
    for (let y = 0; y < height; y++) {
      const row = Buffer.alloc(1 + width * 4);
      for (let x = 0; x < width; x++) row.set(rgba, 1 + x * 4);
      rows.push(row);
    }
  }
  const raw = Buffer.concat(rows);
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
  ihdr[12] = interlaced ? 1 : 0; // Adam7 interlace method
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Uniform-color 256x256 palette PNG (color type 3, PLTE + tRNS,
// filter 0): the same pixel the RGBA tile carries, encoded the way a
// portal-side re-encode/optimization could legitimately serve it.
function makePaletteTilePng(rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(256, 0);
  ihdr.writeUInt32BE(256, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // palette
  const raw = Buffer.alloc(256 * (1 + 256)); // filter 0 + index 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("PLTE", Buffer.from(rgba.slice(0, 3))),
    chunk("tRNS", Buffer.from([rgba[3]])),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Same 256x256 truecolor (8-bit, non-interlaced) IHDR and IDAT in
// every scenario. Only the tRNS samples and their CRC differ.
function makeTrnsTilePng(mode) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(256, 0);
  ihdr.writeUInt32BE(256, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor
  const row = Buffer.alloc(1 + 256 * 3);
  for (let x = 0; x < 256; x++) row.set([120, 90, 60], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: 256 }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("tRNS", Buffer.from([
      mode === "low-match" ? 0 : 1, 120,
      mode === "low-match" ? 0 : 2, mode === "high-mismatch" ? 91 : 90,
      mode === "low-match" ? 0 : 3, 60,
    ])),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Same length and IEND as the intact tile, but one IDAT data byte
// flipped, so only the chunk CRC-32 check can catch it.
function corruptTile(png) {
  const corrupted = Buffer.from(png);
  corrupted[png.indexOf("IDAT") + 8] ^= 0xff;
  return corrupted;
}

// Same tile with an unknown critical chunk (VPAb: uppercase first
// letter = critical, private) inserted before IDAT. PNG requires a
// decoder that does not understand a critical chunk to reject the
// image; the pixel bytes themselves are unchanged.
function unknownCriticalTile(png) {
  const data = Buffer.from([1, 2]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from("VPAb", "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(body));
  const at = png.indexOf("IDAT") - 4;
  return Buffer.concat([
    png.subarray(0, at), len, body, crc, png.subarray(at),
  ]);
}

// Shared offline response for CLI and MCP tests. Its inputs are tiles,
// not classified results: each surface exercises the real hazard reader.
export function hazardTileMockResponse(input, options = {}) {
  const u = new URL(input);
  if (u.origin !== "https://disaportaldata.gsi.go.jp") {
    throw new Error("unexpected hazard tile origin in offline test");
  }
  if (u.pathname.includes("01_flood")) {
    // An HTTP 200 HTML error page instead of a PNG tile (upstream
    // misconfiguration); the reader must not read it as a pixel.
    if (options.oversizeFlood) return new Response(makeTilePng([255, 0, 0, 200], 512));
    if (options.interlacedFlood) return new Response(makeTilePng([255, 0, 0, 200], 256, true));
    if (options.paletteFlood) return new Response(makePaletteTilePng([255, 0, 0, 200]));
    if (options.unknownCriticalFlood) return new Response(unknownCriticalTile(makeTilePng([255, 0, 0, 200])));
    if (options.trnsMode) return new Response(makeTrnsTilePng(
      options.trnsMode === "flood-high-match" ? "high-match" : options.trnsMode,
    ));
    if (options.emptyFlood) return new Response(new Uint8Array(0));
    if (options.htmlFlood) {
      return new Response("<!doctype html><title>error</title>", {
        headers: { "content-type": "text/html" },
      });
    }
    const png = makeTilePng([255, 0, 0, 200]);
    if (options.corruptFlood) return new Response(corruptTile(png));
    // An HTTP 200 body with only the final empty IEND chunk removed.
    // The IDAT data stays intact; this does not simulate a transport error.
    return new Response(options.truncateFlood ? png.subarray(0, png.length - 12) : png);
  }
  if (u.pathname.includes("02_naisui")) {
    return new Response(makeTilePng([247, 245, 169, 255]));
  }
  if (u.pathname.includes("04_tsunami")) {
    if (options.oversizeTsunami) return new Response(makeTilePng([0, 0, 0, 0], 512));
    if (options.interlacedTsunami) return new Response(makeTilePng([0, 0, 0, 0], 256, true));
    if (options.paletteTsunami) return new Response(makePaletteTilePng([0, 0, 0, 0]));
    if (options.unknownCriticalTsunami) return new Response(unknownCriticalTile(makeTilePng([0, 0, 0, 0])));
    if (options.trnsMode) return new Response(makeTrnsTilePng(
      options.trnsMode === "flood-high-match" ? "low-match" : options.trnsMode,
    ));
    if (options.emptyTsunami) return new Response(new Uint8Array(0));
    if (options.htmlTsunami) {
      return new Response("<!doctype html><title>error</title>", {
        headers: { "content-type": "text/html" },
      });
    }
    const png = makeTilePng([0, 0, 0, 0]);
    if (options.corruptTsunami) return new Response(corruptTile(png));
    return new Response(options.truncateTsunami ? png.subarray(0, png.length - 12) : png);
  }
  return new Response("not found", { status: 404 });
}

// Inspect the Response being returned at the fetch seam, not its fixture
// options. A clone leaves the original body available to the real reader.
const receiptUrls = downstreamOutageUrls.hazard.slice(0, 2);

export async function hazardTileReceipt(url, response) {
  url = String(url);
  if (!receiptUrls.includes(url)) return undefined;
  const copy = response.clone();
  return {
    url,
    status: copy.status,
    contentType: copy.headers.get("content-type"),
    body: Buffer.from(await copy.arrayBuffer()).toString("base64"),
  };
}

function assertRgbaTileHeader(bytes, size, interlace, url) {
  assert.ok(bytes.length >= 33, url + ": complete IHDR");
  assert.equal(bytes.toString("hex", 0, 8), "89504e470d0a1a0a", url + ": PNG signature");
  assert.equal(bytes.readUInt32BE(8), 13, url + ": IHDR data length");
  assert.equal(bytes.toString("ascii", 12, 16), "IHDR", url);
  assert.equal(bytes.readUInt32BE(16), size, url + ": width");
  assert.equal(bytes.readUInt32BE(20), size, url + ": height");
  assert.equal(bytes[24], 8, url + ": 8-bit RGBA required");
  assert.equal(bytes[25], 6, url + ": RGBA color type required");
  assert.deepEqual([...bytes.subarray(26, 29)], [0, 0, interlace], url + ": PNG encoding");
}

function readSyntheticTileChunks(bytes, types, url) {
  assert.equal(bytes.toString("hex", 0, 8), "89504e470d0a1a0a", url + ": PNG signature");
  let offset = 8;
  function readChunk(type) {
    assert.ok(offset + 12 <= bytes.length, url + ": missing " + type);
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    assert.ok(end + 4 <= bytes.length, url + ": truncated " + type);
    assert.equal(bytes.toString("ascii", offset + 4, offset + 8), type, url + ": chunk order");
    assert.equal(pngCrc32(bytes.subarray(offset + 4, end)), bytes.readUInt32BE(end), url + ": " + type + " CRC");
    const data = bytes.subarray(offset + 8, end);
    offset = end + 4;
    return data;
  }
  const chunks = types.map(readChunk);
  assert.equal(chunks.at(-1).length, 0, url + ": IEND must be empty");
  assert.equal(offset, bytes.length, url + ": trailing bytes after IEND");
  return chunks;
}

function assertTrnsTile(bytes, kind, url) {
  const [header, key, compressed] = readSyntheticTileChunks(bytes, ["IHDR", "tRNS", "IDAT", "IEND"], url);
  assert.equal(header.length, 13, url + ": IHDR length");
  assert.equal(header.readUInt32BE(0), 256, url + ": width");
  assert.equal(header.readUInt32BE(4), 256, url + ": height");
  assert.deepEqual([...header.subarray(8)], [8, 2, 0, 0, 0], url + ": 8-bit truecolor encoding");
  assert.deepEqual([...key], {
    "trns-low-match": [0, 120, 0, 90, 0, 60],
    "trns-high-match": [1, 120, 2, 90, 3, 60],
    "trns-high-mismatch": [1, 120, 2, 91, 3, 60],
  }[kind], url + ": exact tRNS key");
  const rowSize = 1 + 256 * 3;
  const expectedLength = 256 * rowSize;
  const { buffer: rows, engine } = inflateSync(compressed, { maxOutputLength: expectedLength, info: true });
  assert.equal(engine.bytesWritten, compressed.length, url + ": unused IDAT bytes");
  assert.equal(rows.length, expectedLength, url + ": truecolor scanline layout");
  const row = Buffer.concat([Buffer.of(0), Buffer.alloc(256 * 3, Buffer.from([120, 90, 60]))]);
  for (let offset = 0; offset < rows.length; offset += rowSize) {
    assert.ok(rows.subarray(offset, offset + rowSize).equals(row), url + ": truecolor scanline bytes");
  }
}

// Independent oracle for our uniform-color, filter-0, 256px synthetic
// Adam7 tile. The product refuses interlace at IHDR; that refusal by
// itself says nothing about the integrity or layout of its IDAT.
function assertAdam7Tile(bytes, rgba, url) {
  assertRgbaTileHeader(bytes, 256, 1, url);
  const [, compressed] = readSyntheticTileChunks(bytes, ["IHDR", "IDAT", "IEND"], url);

  // Pass dimensions from the fixed 256x256 Adam7 layout, not the
  // generator's start/stride calculations or the product decoder.
  const passes = [[32, 32], [32, 32], [64, 32], [64, 64], [128, 64], [128, 128], [256, 128]];
  const expectedLength = 256 * 256 * 4 + 480; // RGBA samples + 480 filter bytes across the passes
  const { buffer: rows, engine } = inflateSync(compressed, { maxOutputLength: expectedLength, info: true });
  assert.equal(engine.bytesWritten, compressed.length, url + ": unused IDAT bytes");
  assert.equal(rows.length, expectedLength, url + ": Adam7 scanline layout");
  let rowOffset = 0;
  for (const [pass, [columns, height]] of passes.entries()) {
    const expectedRow = Buffer.concat([Buffer.of(0), Buffer.alloc(columns * 4, Buffer.from(rgba))]);
    for (let row = 0; row < height; row++) {
      const end = rowOffset + expectedRow.length;
      assert.ok(rows.subarray(rowOffset, end).equals(expectedRow), url + ": Adam7 pass " + (pass + 1) + " row " + row);
      rowOffset = end;
    }
  }
  assert.equal(rowOffset, rows.length, url + ": Adam7 rows consumed");
}

// Call after validating both sets of receipts. Only the fixed-size
// tRNS chunk (18 bytes including CRC) may differ between the actual
// same-format PNG bodies; the signature and IHDR occupy 33 bytes.
export function assertTrnsTileControls(baseline, actual) {
  for (const expected of baseline) {
    const reference = Buffer.from(expected.body, "base64");
    const compared = Buffer.from(actual.find(({ url }) => url === expected.url).body, "base64");
    assert.ok(reference.subarray(0, 33).equals(compared.subarray(0, 33)), expected.url + ": identical IHDR");
    assert.ok(reference.subarray(51).equals(compared.subarray(51)), expected.url + ": identical IDAT/IEND");
  }
}

export function assertHazardTileReceipts(receipts, expected) {
  assert.deepEqual(receipts.map(({ url }) => url).sort(), [...receiptUrls].sort());
  for (const [i, kind] of expected.entries()) {
    const { url, status, contentType, body } = receipts.find((r) => r.url === receiptUrls[i]);
    const bytes = Buffer.from(body, "base64");
    assert.equal(status, 200, url);
    if (kind === "html") {
      assert.match(contentType ?? "", /^text\/html(?:\s*;|$)/i, url);
      assert.ok(bytes.byteLength > 0, url);
      assert.match(bytes.toString("utf8"), /^<!doctype html>\s*<title>error<\/title>/i, url);
    } else if (kind === "empty") {
      assert.equal(bytes.byteLength, 0, url);
    } else if (kind === "palette") {
      assert.ok(bytes.length >= 26, url);
      assert.equal(bytes.readUInt32BE(16), 256, url);
      assert.equal(bytes.readUInt32BE(20), 256, url);
      assert.equal(bytes[25], 3, url); // IHDR color type (palette)
      const pixel = pngPixelAt(bytes, 255, 255);
      assert.equal(pixel.ok, true, url + ": " + (pixel.error?.message ?? ""));
      assert.deepEqual(pixel.data,
        i === 0 ? { r: 255, g: 0, b: 0, a: 200 } : { r: 0, g: 0, b: 0, a: 0 }, url);
    } else if (typeof kind === "string" && kind.startsWith("trns-")) {
      assertTrnsTile(bytes, kind, url);
    } else if (kind === "unknown-critical") {
      assertRgbaTileHeader(bytes, 256, 0, url);
      // The chunk right after IHDR (33 bytes) is the unknown critical
      // VPAb, and the real reader refuses the tile instead of reading
      // the unchanged pixel bytes.
      assert.equal(bytes.toString("ascii", 37, 41), "VPAb", url);
      const pixel = pngPixelAt(bytes, 0, 0);
      assert.equal(pixel.ok, false, url);
      assert.match(pixel.error.message, /unknown PNG critical chunk: VPAb/, url);
    } else if (kind === "interlaced") {
      assertAdam7Tile(bytes, i === 0 ? [255, 0, 0, 200] : [0, 0, 0, 0], url);
      const pixel = pngPixelAt(bytes, 0, 0);
      assert.equal(pixel.ok, false, url);
      assert.match(pixel.error.message, /unsupported PNG encoding: .*interlace=1/, url);
    } else {
      assertRgbaTileHeader(bytes, kind, 0, url);
      const pixel = pngPixelAt(bytes, kind - 1, kind - 1);
      assert.equal(pixel.ok, true, url + ": " + (pixel.error?.message ?? ""));
      assert.deepEqual(pixel.data,
        i === 0 ? { r: 255, g: 0, b: 0, a: 200 } : { r: 0, g: 0, b: 0, a: 0 }, url);
    }
  }
}
