import { deflateSync } from "node:zlib";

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
function makeTilePng(rgba, size = 256) {
  const width = size;
  const height = size;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) raw.set(rgba, rowStart + 1 + x * 4);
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

// Same length and IEND as the intact tile, but one IDAT data byte
// flipped, so only the chunk CRC-32 check can catch it.
function corruptTile(png) {
  const corrupted = Buffer.from(png);
  corrupted[png.indexOf("IDAT") + 8] ^= 0xff;
  return corrupted;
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
