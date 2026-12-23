import { inflateSync } from "node:zlib";
import {
  cancelResponseBody,
  err,
  isOptionsObject,
  isTimeoutError,
  ok,
  readFetchResponseMetadata,
  readResponseBytes,
  ResponseByteLimitError,
  resolveTimeoutMs,
  USER_AGENT,
  type FetchFn,
  type Result,
} from "./types.js";

/**
 * Hazard lookup at a coordinate, from the raster tiles published as open
 * data by the Hazard Map Portal （ハザードマップポータルサイト, GSI).
 * Tile URL templates below are copied from the official open-data page:
 * https://disaportal.gsi.go.jp/hazardmap/copyright/opendata.html
 * (verified 2026-12-08; zoom levels 2-17 for every layer used here).
 *
 * How it works: convert lat/lon to a slippy-map tile + pixel, fetch that
 * one PNG tile per layer, and read the pixel. A non-transparent pixel
 * means the point is inside a colored hazard area on that layer.
 *
 * Fail-closed semantics (important): coverage is partial — some
 * prefectures/municipalities do not publish data for some layers, and a
 * missing tile (HTTP 404) cannot be distinguished from "no hazard area
 * in this tile". Therefore this module NEVER reports a point as "safe":
 *   - "colored"     the pixel is painted on the published layer
 *   - "not-colored" a tile exists but the pixel is transparent
 *   - "no-tile"     no tile was served (unknown, not "safe")
 *   - "error"       fetch/parse failed for that layer (unknown)
 * Callers must present "not-colored"/"no-tile" as "no published hazard
 * coloring found", and direct users to their municipal hazard map.
 * Legend interpretation: for the flood, inland-flood, tsunami and
 * storm-surge layers, an exact legend-color match is additionally
 * reported as an inundation-depth band (see
 * inundationDepthBandForPixel); for the
 * landslide layers it is reported as a warning-zone kind (see
 * landslideZoneForPixel). The raw RGBA is always returned too, and any
 * color that does not match the official legend exactly is left
 * uninterpreted rather than guessed.
 *
 * Tiles are cached in memory (see HazardTileCache): repeated lookups
 * in the same tile do not re-fetch from the portal. A cached tile may
 * be stale, so each layer result reports when its tile was fetched.
 *
 * Landslide layers are opt-in (includeLandslide, default false):
 * the underlying 土砂災害警戒区域 data requires agreeing to the
 * 国土数値情報 terms plus each prefecture's conditions. As of the
 * 令和7年度 edition, 41 prefectures allow commercial use /
 * redistribution, but 6 （神奈川・京都・和歌山・広島・長崎・鳥取）
 * are conditional-publication prefectures whose condition text
 * (Excel only) is unverified, and the nationwide tiles include
 * those 6. Prefecture-split tiles were not adopted: a suspected
 * URL typo （急傾斜・埼玉） and no verified coordinate->prefecture
 * determination at boundaries. So the default excludes landslide
 * layers and reports them as 未判定（不明）, never as safe;
 * explicitly requesting a landslide layer without opt-in is an
 * error prompting a terms check. See TERMS.md.
 *
 * The inland-flood （内水（雨水出水）浸水想定区域） layer is likewise
 * excluded from the default selection, but for coverage reasons, not
 * terms: as of 2026-12-12 the portal lists only 65 municipalities
 * for it, 0-0.1m inundation is not drawn, and river flooding / storm
 * surge are out of its simulation scope. Judging it by default would
 * invite reading "not-colored" as "no inland-flood risk" in the many
 * municipalities that publish nothing, so it is judged only when
 * named explicitly in `layers`, and every result carries an
 * inlandFloodNotice saying whether it was judged. Its legend
 * (img/naisui_legend.png) reuses the flood palette's RGB values but
 * with different low-depth bands (see DEPTH_BANDS).
 *
 * Tile dimensions are validated before any pixel is read (see
 * hazardTilePixelAt): the portal serves 256x256 tiles, and a tile of
 * any other size is an "error" for that layer, never rescaled or read
 * at 256-based coordinates.
 */

export const HAZARD_OPENDATA_URL =
  "https://disaportal.gsi.go.jp/hazardmap/copyright/opendata.html";

export const HAZARD_SOURCE_NAME = "ハザードマップポータルサイト（国土地理院）";

export const HAZARD_DISCLAIMER =
  "出典：ハザードマップポータルサイト（国土地理院）のオープンデータ配信タイルをもとに" +
  "safety-kit-jp が加工して作成（座標に対応する画素の着色判定と凡例区分への変換）。" +
  "掲載範囲は都道府県・市町村により異なり、着色なし・タイルなしは安全を意味しません。" +
  "最新の詳細は各市町村のハザードマップをご確認ください。";

export type HazardLayerId =
  | "flood-l2"
  | "inland-flood"
  | "tsunami"
  | "storm-surge-l2"
  | "landslide-debris-flow"
  | "landslide-steep-slope"
  | "landslide-landslide";

export interface HazardLayer {
  id: HazardLayerId;
  /** Official dataset name as listed on the open-data page */
  labelJa: string;
  urlTemplate: string;
}

export const HAZARD_LAYERS: readonly HazardLayer[] = [
  {
    id: "flood-l2",
    labelJa: "洪水浸水想定区域（想定最大規模）",
    urlTemplate:
      "https://disaportaldata.gsi.go.jp/raster/01_flood_l2_shinsuishin_data/{z}/{x}/{y}.png",
  },
  {
    id: "inland-flood",
    labelJa: "内水（雨水出水）浸水想定区域",
    urlTemplate:
      "https://disaportaldata.gsi.go.jp/raster/02_naisui_data/{z}/{x}/{y}.png",
  },
  {
    id: "tsunami",
    labelJa: "津波浸水想定",
    urlTemplate:
      "https://disaportaldata.gsi.go.jp/raster/04_tsunami_newlegend_data/{z}/{x}/{y}.png",
  },
  {
    id: "storm-surge-l2",
    labelJa: "高潮浸水想定区域",
    urlTemplate:
      "https://disaportaldata.gsi.go.jp/raster/03_hightide_l2_shinsuishin_data/{z}/{x}/{y}.png",
  },
  {
    id: "landslide-debris-flow",
    labelJa: "土砂災害警戒区域（土石流）",
    urlTemplate:
      "https://disaportaldata.gsi.go.jp/raster/05_dosekiryukeikaikuiki/{z}/{x}/{y}.png",
  },
  {
    id: "landslide-steep-slope",
    labelJa: "土砂災害警戒区域（急傾斜地の崩壊）",
    urlTemplate:
      "https://disaportaldata.gsi.go.jp/raster/05_kyukeishakeikaikuiki/{z}/{x}/{y}.png",
  },
  {
    id: "landslide-landslide",
    labelJa: "土砂災害警戒区域（地すべり）",
    urlTemplate:
      "https://disaportaldata.gsi.go.jp/raster/05_jisuberikeikaikuiki/{z}/{x}/{y}.png",
  },
] as const;

/** Landslide layer ids: opt-in only (see module header). */
export const LANDSLIDE_HAZARD_LAYER_IDS: readonly HazardLayerId[] = [
  "landslide-debris-flow",
  "landslide-steep-slope",
  "landslide-landslide",
];

export const LANDSLIDE_EXCLUDED_NOTICE =
  "土砂災害3レイヤーは未判定です（不明。安全を意味しません）。土砂災害警戒区域データは国土数値情報の規約と各都道府県の条件への同意が必要で、神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開（条件本文は未確認）のため、既定では無効です。有効化する場合は利用条件を確認してください。";

export const LANDSLIDE_INCLUDED_NOTICE =
  "土砂災害3レイヤーを含みます。土砂災害警戒区域データは国土数値情報の規約と各都道府県の条件への同意が必要です（神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開で、商用・再配信の可否は都道府県により異なります）。利用条件を確認したうえで利用してください。";

/**
 * Inland-flood layer: explicit selection only (see module header).
 * Unlike landslide there is no terms opt-in flag; naming the layer
 * in `layers` is the explicit choice, and the notice below is
 * attached either way so an unjudged layer is never silent.
 */
export const INLAND_FLOOD_EXCLUDED_NOTICE =
  "内水（雨水出水）浸水想定レイヤーは未判定です（不明。安全を意味しません）。掲載は65市町村のみ（2026-12-12に公式ページで確認）でカバレッジが狭いため、既定では判定せず明示選択時のみ判定します。";
export const INLAND_FLOOD_INCLUDED_NOTICE =
  "内水（雨水出水）浸水想定レイヤーを含みます。掲載は65市町村のみ（2026-12-12に公式ページで確認）で、浸水深0m〜0.1mの範囲は表示されず、河川の氾濫・高潮等による浸水は考慮されていません。着色なし・タイルなしは安全を意味しません。";

/**
 * Landslide notice that matches what was actually judged: all 3
 * judged, none judged (with the includeLandslide:true but layers
 * naming no landslide layer case called out), or a partial subset
 * naming the judged layers and the rest as 未判定. A partial
 * `layers` selection must never claim all 3 are included.
 */
function landslideNoticeFor(
  selected: readonly HazardLayer[],
  includeLandslide: boolean | undefined,
): string {
  const judged = selected.filter((l) =>
    LANDSLIDE_HAZARD_LAYER_IDS.includes(l.id),
  );
  const unjudged = HAZARD_LAYERS.filter(
    (l) =>
      LANDSLIDE_HAZARD_LAYER_IDS.includes(l.id) &&
      !selected.some((s) => s.id === l.id),
  );
  if (unjudged.length === 0) return LANDSLIDE_INCLUDED_NOTICE;
  if (judged.length === 0) {
    if (includeLandslide === true) {
      return "土砂災害3レイヤーは未判定です（includeLandslide: true ですが、指定された layers に土砂災害レイヤーが含まれていないため判定していません。不明。安全を意味しません）。土砂災害警戒区域データは国土数値情報の規約と各都道府県の条件への同意が必要です（神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開で、商用・再配信の可否は都道府県により異なります）。利用条件を確認したうえで利用してください。";
    }
    return LANDSLIDE_EXCLUDED_NOTICE;
  }
  const names = (layers: readonly HazardLayer[]) =>
    layers.map((l) => `「${l.labelJa}」`).join("・");
  return `土砂災害レイヤーのうち判定したのは${names(judged)}のみです。残りの${names(unjudged)}は未判定です（不明。安全を意味しません）。土砂災害警戒区域データは国土数値情報の規約と各都道府県の条件への同意が必要です（神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開で、商用・再配信の可否は都道府県により異なります）。利用条件を確認したうえで利用してください。`;
}

/**
 * Edge length in pixels of the hazard tiles the portal serves
 * (verified 2026-12-08). Pixel coordinates from tilePixelForLatLon are
 * only meaningful inside a tile of exactly this size, so tiles with
 * any other dimensions are rejected instead of being read (see
 * hazardTilePixelAt).
 */
export const HAZARD_TILE_SIZE_PX = 256;

export interface TilePixel {
  zoom: number;
  tileX: number;
  tileY: number;
  /** Pixel coordinates inside the 256x256 tile */
  pixelX: number;
  pixelY: number;
}

/** Slippy-map tile + pixel for a coordinate. Zoom is clamped by validation, not silently. */
export function tilePixelForLatLon(
  lat: number,
  lon: number,
  zoom = 17,
): Result<TilePixel> {
  if (!Number.isFinite(lat) || lat < -85.05112878 || lat > 85.05112878) {
    return err("invalid-input", `latitude out of range: ${lat}`);
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    return err("invalid-input", `longitude out of range: ${lon}`);
  }
  if (!Number.isInteger(zoom) || zoom < 2 || zoom > 17) {
    return err("invalid-input", "zoom must be an integer in 2..17");
  }
  const n = 2 ** zoom;
  const xFloat = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const yFloat =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  const tileX = Math.min(Math.floor(xFloat), n - 1);
  const tileY = Math.min(Math.max(Math.floor(yFloat), 0), n - 1);
  return ok(
    {
      zoom,
      tileX,
      tileY,
      pixelX: Math.min(
        Math.floor((xFloat - tileX) * HAZARD_TILE_SIZE_PX),
        HAZARD_TILE_SIZE_PX - 1,
      ),
      pixelY: Math.min(
        Math.floor((yFloat - tileY) * HAZARD_TILE_SIZE_PX),
        HAZARD_TILE_SIZE_PX - 1,
      ),
    },
    { name: "座標・画素計算（外部データ取得なし）", url: "", retrievedAt: new Date().toISOString() },
  );
}

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Inundation-depth band read from a legend color. maxMeters is exclusive. */
export interface InundationDepthBand {
  /** e.g. "0.5m未満", "3.0m以上5.0m未満", "20.0m以上" */
  labelJa: string;
  minMeters: number;
  /** Exclusive upper bound, or null for the open-ended top band */
  maxMeters: number | null;
}

/**
 * Official inundation-depth legend palette, shared by the flood, tsunami
 * and storm-surge layers (verified 2026-12-08/09 against the legend image
 * on the open-data page, img/shinsui_legend3.png — the same image the
 * page lists for all three layers — the MLIT flood-map manual's
 * standard/detailed color tables, and the portal's legend note
 * https://disaportal.gsi.go.jp/hazardmap/faq/legend.pdf, which states
 * flood is shown in 6 bands and tsunami in 8 bands; sampled live tiles
 * carry these exact opaque RGB values — 35 tsunami tiles sampled
 * 2026-12-08 and 35 storm-surge tiles sampled 2026-12-09 contained only
 * the 8 colors below, plus transparency).
 *
 * Flood municipalities publish either the standard 6-band legend or the
 * detailed 8-band legend, and two colors mean different bands in each:
 *   247,245,169 = "<0.5m" (standard) or "0.3-0.5m" (detailed)
 *   255,216,192 = "0.5-3m" (standard) or "1-3m" (detailed)
 * The tile alone cannot tell which legend was used, so those colors are
 * reported with the wider band that is true under both legends.
 * Storm-surge prefectures likewise differ (verified 2026-12-09: e.g.
 * Fukuoka/Oita/Aomori/Hiroshima publish the detailed 8 bands, Osaka the
 * standard bands, Tokyo a 5-band variant; Osaka-area portal tiles carry
 * no detailed-only colors while Tokyo/Fukuoka-area tiles do), so
 * storm-surge uses the same wider bands as flood. The tsunami layer is
 * always the 8-band legend, so the same two colors have exact narrower
 * bands there.
 *
 * The inland-flood layer has its own legend image on the same page
 * (img/naisui_legend.png, verified 2026-12-12): the same 8 RGB values,
 * but the low bands differ — 255,255,179 = "0.1-0.3m" and
 * 247,245,169 = "0.1-0.5m" (0-0.1m is not drawn at all, per the
 * page's note), 248,225,166 = "0.5-1m", 255,216,192 = "0.5-3m", and
 * the 3m-and-over bands match flood. Sampled live inland tiles
 * (2026-12-12, z12/z13 around 27 cities; only 16 tiles existed, in
 * line with the 65-municipality coverage) contained only these exact
 * opaque colors plus transparency. The detailed-only colors
 * (255,255,179 / 248,225,166) and the top bands were not in the
 * sampled tiles but are defined by the official legend, so an exact
 * match is still interpreted with the inland bands below — never
 * with the flood bands, which would misstate the low depths.
 */
const band = (
  labelJa: string,
  minMeters: number,
  maxMeters: number | null,
): InundationDepthBand => ({ labelJa, minMeters, maxMeters });

const DEPTH_BANDS: readonly {
  rgb: readonly [number, number, number];
  wide: InundationDepthBand;
  detailed: InundationDepthBand;
  inland: InundationDepthBand;
}[] = [
  { rgb: [255, 255, 179], wide: band("0.3m未満", 0, 0.3), detailed: band("0.3m未満", 0, 0.3), inland: band("0.1m以上0.3m未満", 0.1, 0.3) },
  { rgb: [247, 245, 169], wide: band("0.5m未満", 0, 0.5), detailed: band("0.3m以上0.5m未満", 0.3, 0.5), inland: band("0.1m以上0.5m未満", 0.1, 0.5) },
  { rgb: [248, 225, 166], wide: band("0.5m以上1.0m未満", 0.5, 1), detailed: band("0.5m以上1.0m未満", 0.5, 1), inland: band("0.5m以上1.0m未満", 0.5, 1) },
  { rgb: [255, 216, 192], wide: band("0.5m以上3.0m未満", 0.5, 3), detailed: band("1.0m以上3.0m未満", 1, 3), inland: band("0.5m以上3.0m未満", 0.5, 3) },
  { rgb: [255, 183, 183], wide: band("3.0m以上5.0m未満", 3, 5), detailed: band("3.0m以上5.0m未満", 3, 5), inland: band("3.0m以上5.0m未満", 3, 5) },
  { rgb: [255, 145, 145], wide: band("5.0m以上10.0m未満", 5, 10), detailed: band("5.0m以上10.0m未満", 5, 10), inland: band("5.0m以上10.0m未満", 5, 10) },
  { rgb: [242, 133, 201], wide: band("10.0m以上20.0m未満", 10, 20), detailed: band("10.0m以上20.0m未満", 10, 20), inland: band("10.0m以上20.0m未満", 10, 20) },
  { rgb: [220, 122, 220], wide: band("20.0m以上", 20, null), detailed: band("20.0m以上", 20, null), inland: band("20.0m以上", 20, null) },
];

/**
 * Interpret a tile pixel as an inundation-depth band, or return undefined
 * when interpretation would be a guess: landslide layers (they encode
 * zone kinds, not depth — see landslideZoneForPixel),
 * semi-transparent/anti-aliased edge pixels, and any color outside the
 * official palette.
 */
export function inundationDepthBandForPixel(
  layer: HazardLayerId,
  rgba: Rgba,
): InundationDepthBand | undefined {
  if (
    (layer !== "flood-l2" &&
      layer !== "inland-flood" &&
      layer !== "tsunami" &&
      layer !== "storm-surge-l2") ||
    rgba.a !== 255
  ) {
    return undefined;
  }
  const entry = DEPTH_BANDS.find(
    (e) => e.rgb[0] === rgba.r && e.rgb[1] === rgba.g && e.rgb[2] === rgba.b,
  );
  if (layer === "tsunami") return entry?.detailed;
  if (layer === "inland-flood") return entry?.inland;
  return entry?.wide;
}

/** Landslide warning-zone kind read from a legend color. */
export interface LandslideZone {
  /** e.g. "土砂災害特別警戒区域（指定済）", "土砂災害警戒区域（指定予定）" */
  labelJa: string;
  kind: "warning" | "special-warning";
  designation: "designated" | "planned";
}

/**
 * Official landslide legend palettes, one per layer (verified
 * 2026-12-09 against the legend images on the open-data page,
 * img/keikai_dosekiryu.png / keikai_kyukeisya.png / keikai_jisuberi.png:
 * rows are 特別警戒区域 (special warning) and 警戒区域 (warning),
 * columns are 指定済 (designated) and 指定予定 (planned, also shown
 * with a dotted outline — the page notes "点線で囲まれた区域は、警戒区域
 * もしくは特別警戒区域として指定予定"). Sampled live tiles
 * (2026-12-09, z14/z12) carry the designated colors below as their
 * dominant opaque colors, and the steep-slope planned colors occur in
 * tiles too; the landslide (地すべり) special-warning colors were not
 * found in the sampled tiles but are defined by the official legend,
 * so an exact match is still interpreted. The dotted outline itself
 * (sampled as opaque 0,0,139) does not say which zone kind it bounds,
 * so outline pixels are left uninterpreted, as are the many
 * anti-aliased edge colors these layers contain.
 */
const LANDSLIDE_ZONES: Partial<
  Record<
    HazardLayerId,
    readonly {
      rgb: readonly [number, number, number];
      kind: LandslideZone["kind"];
      designation: LandslideZone["designation"];
    }[]
  >
> = {
  "landslide-debris-flow": [
    { rgb: [165, 0, 33], kind: "special-warning", designation: "designated" },
    { rgb: [183, 51, 77], kind: "special-warning", designation: "planned" },
    { rgb: [230, 200, 50], kind: "warning", designation: "designated" },
    { rgb: [235, 211, 91], kind: "warning", designation: "planned" },
  ],
  "landslide-steep-slope": [
    { rgb: [250, 40, 0], kind: "special-warning", designation: "designated" },
    { rgb: [251, 83, 51], kind: "special-warning", designation: "planned" },
    { rgb: [250, 230, 0], kind: "warning", designation: "designated" },
    { rgb: [251, 235, 51], kind: "warning", designation: "planned" },
  ],
  "landslide-landslide": [
    { rgb: [180, 0, 40], kind: "special-warning", designation: "designated" },
    { rgb: [195, 51, 83], kind: "special-warning", designation: "planned" },
    { rgb: [255, 153, 0], kind: "warning", designation: "designated" },
    { rgb: [255, 173, 51], kind: "warning", designation: "planned" },
  ],
};

/**
 * Interpret a tile pixel as a landslide warning-zone kind, or return
 * undefined when interpretation would be a guess: non-landslide layers,
 * semi-transparent/anti-aliased edge pixels, the planned-zone dotted
 * outline, and any color outside that layer's official legend palette
 * (palettes differ per layer, so another layer's color is not read).
 */
export function landslideZoneForPixel(
  layer: HazardLayerId,
  rgba: Rgba,
): LandslideZone | undefined {
  if (rgba.a !== 255) return undefined;
  const entry = LANDSLIDE_ZONES[layer]?.find(
    (e) => e.rgb[0] === rgba.r && e.rgb[1] === rgba.g && e.rgb[2] === rgba.b,
  );
  if (!entry) return undefined;
  const kindJa =
    entry.kind === "special-warning"
      ? "土砂災害特別警戒区域"
      : "土砂災害警戒区域";
  const designationJa = entry.designation === "designated" ? "指定済" : "指定予定";
  return {
    labelJa: `${kindJa}（${designationJa}）`,
    kind: entry.kind,
    designation: entry.designation,
  };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** PNG CRC-32 table (polynomial 0xedb88320), built once. */
const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 over bytes[start..end), as PNG stores it after each chunk. */
function pngCrc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = PNG_CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Read one pixel from an 8-bit, non-interlaced PNG (the format the portal
 * serves: 256x256 RGBA, verified 2026-12-08). Supports color types
 * 0/2/3/4/6 at bit depth 8; anything else fails closed with a parse error
 * instead of guessing. This is the generic decoder: it reads whatever
 * dimensions the PNG declares, so hazard tiles must go through
 * hazardTilePixelAt, which validates the dimensions first. Exported
 * for tests.
 *
 * Integrity: every chunk's CRC-32 (over chunk type + data, per the PNG
 * specification) is verified before the chunk is used, and a complete
 * IEND chunk is required. A tile whose bytes were corrupted or
 * truncated in transit must fail closed as a parse error, never be
 * read as a (possibly transparent, "not-colored") pixel.
 *
 * Chunk structure is likewise enforced where it affects the pixel
 * read: PLTE/tRNS appear at most once and before IDAT (a second or
 * late palette must not override the colors), IDAT chunks are
 * consecutive, and IEND is empty and final (nothing after it is read
 * or silently ignored). In a palette image every pixel's index must
 * reference a PLTE entry, including pixels after the requested one:
 * an out-of-range index anywhere means the tile is malformed as a
 * whole, not a trustworthy judgment from the intact part. The IDAT
 * chunks together hold exactly one zlib stream: bytes after the
 * stream's end are not silently ignored (Node's inflate would
 * otherwise skip them and read the pixel anyway).
 */
export function pngPixelAt(
  bytes: Uint8Array,
  pixelX: number,
  pixelY: number,
): Result<Rgba> {
  const fail = (message: string): Result<Rgba> => err("parse", message);
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return fail("not a PNG (bad signature)");
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let compression = 0;
  let filterMethod = 0;
  let palette: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  let seenIhdr = false;
  let seenIend = false;
  let seenIdat = false;
  let idatEnded = false;
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length =
      ((bytes[offset] << 24) |
        (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) |
        bytes[offset + 3]) >>>
      0;
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    if (!/^[A-Za-z]{4}$/u.test(type)) return fail("invalid PNG chunk type");
    const dataStart = offset + 8;
    if (dataStart + length + 4 > bytes.length) {
      return fail(`truncated PNG chunk ${type}`);
    }
    const storedCrc =
      ((bytes[dataStart + length] << 24) |
        (bytes[dataStart + length + 1] << 16) |
        (bytes[dataStart + length + 2] << 8) |
        bytes[dataStart + length + 3]) >>>
      0;
    if (pngCrc32(bytes, offset + 4, dataStart + length) !== storedCrc) {
      return fail(`PNG chunk ${type} CRC mismatch`);
    }
    const data = bytes.subarray(dataStart, dataStart + length);
    if (offset === 8 && type !== "IHDR") {
      // PNG requires IHDR first; anything else is not a tile this
      // decoder can trust, so fail closed rather than scanning.
      return fail(`PNG first chunk is not IHDR: ${type}`);
    }
    if (type === "IHDR") {
      // Exactly one IHDR, of exactly 13 bytes. A second IHDR must not
      // override the dimensions hazardTilePixelAt already validated
      // from the first one (double-IHDR bypass), and a longer/shorter
      // IHDR is not a well-formed header.
      if (seenIhdr) return fail("PNG has multiple IHDR chunks");
      if (length !== 13) return fail(`invalid IHDR length: ${length}`);
      seenIhdr = true;
      width = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      height = ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0;
      bitDepth = data[8];
      colorType = data[9];
      compression = data[10];
      filterMethod = data[11];
      interlace = data[12];
    } else if (type === "PLTE") {
      if (palette !== undefined) return fail("PNG has multiple PLTE chunks");
      if (seenIdat) return fail("PNG PLTE chunk after IDAT");
      if (trns !== undefined) return fail("PNG PLTE chunk after tRNS");
      // PNG PLTE holds 1-256 RGB entries (a multiple of 3 bytes, at
      // most 768) and must not appear in grayscale images (color
      // types 0/4); for truecolor/RGBA it is only a suggested palette
      // and does not change the pixel. A malformed or forbidden PLTE
      // means the tile is not the well-formed PNG it claims to be, so
      // fail closed instead of reading the pixel anyway.
      if (colorType === 0 || colorType === 4) {
        return fail(`PNG PLTE chunk not allowed for color type ${colorType}`);
      }
      if (length === 0 || length % 3 !== 0 || length > 768) {
        return fail(`invalid PNG PLTE length: ${length}`);
      }
      palette = data;
    } else if (type === "tRNS") {
      if (trns !== undefined) return fail("PNG has multiple tRNS chunks");
      if (seenIdat) return fail("PNG tRNS chunk after IDAT");
      if (colorType === 3 && palette === undefined) return fail("PNG tRNS before PLTE");
      if (
        (colorType === 0 && length !== 2) ||
        (colorType === 2 && length !== 6) ||
        (colorType === 3 && (length === 0 || length > (palette?.length ?? 0) / 3)) ||
        colorType === 4 || colorType === 6
      ) return fail("invalid PNG tRNS for color type");
      trns = data;
    } else if (type === "IDAT") {
      if (idatEnded) return fail("PNG IDAT chunks are not consecutive");
      seenIdat = true;
      idat.push(data);
    } else if (type === "IEND") {
      if (length !== 0) return fail(`invalid IEND length: ${length}`);
      if (dataStart + length + 4 !== bytes.length) {
        return fail("trailing bytes after PNG IEND chunk");
      }
      seenIend = true;
      break;
    } else if (type[0] >= "A" && type[0] <= "Z") {
      // The ancillary bit is the case of the first chunk-type letter:
      // uppercase means critical. IHDR/PLTE/tRNS/IDAT/IEND are handled
      // above, so any other critical chunk is unknown to this decoder
      // and could change how the pixel must be read; PNG requires
      // rejecting it rather than ignoring it. Unknown ancillary
      // chunks (lowercase first letter) are ignored as before.
      return fail(`unknown PNG critical chunk: ${type}`);
    } else if (seenIdat) {
      // Any chunk between IDATs ends the IDAT run; a later IDAT is
      // then rejected above instead of being concatenated across it.
      idatEnded = true;
    }
    offset = dataStart + length + 4;
  }
  if (!seenIend) return fail("PNG has no IEND chunk (truncated?)");
  const channels = CHANNELS[colorType];
  if (!width || !height || channels === undefined) {
    return fail(`unsupported PNG color type: ${colorType}`);
  }
  if (bitDepth !== 8 || interlace !== 0 || compression !== 0 || filterMethod !== 0) {
    // PNG defines only compression/filter method 0; anything else is
    // not a tile this decoder can trust.
    return fail(
      `unsupported PNG encoding: bitDepth=${bitDepth} interlace=${interlace} compression=${compression} filter=${filterMethod}`,
    );
  }
  if (pixelX < 0 || pixelX >= width || pixelY < 0 || pixelY >= height) {
    return err(
      "invalid-input",
      `pixel (${pixelX},${pixelY}) outside ${width}x${height} tile`,
    );
  }
  if (idat.length === 0) return fail("PNG has no IDAT chunk");
  const stride = width * channels;
  // The inflated IDAT must be exactly the scanlines IHDR declares.
  // Cap the output before inflating so a highly compressible crafted
  // tile cannot expand without bound, and reject extra scanlines
  // instead of silently ignoring them.
  const expectedRawLength = height * (stride + 1);
  if (!Number.isSafeInteger(expectedRawLength) || expectedRawLength > 64 * 1024 * 1024) {
    return fail(`PNG dimensions too large: ${width}x${height}`);
  }
  const idatBytes = Buffer.concat(idat.map((c) => Buffer.from(c)));
  let raw: Buffer;
  let consumed: number;
  try {
    // info: true also returns the zlib engine, whose bytesWritten
    // says how much of idatBytes the stream actually consumed;
    // @types/node does not declare that overload, hence the cast.
    const inflated = inflateSync(idatBytes, {
      maxOutputLength: expectedRawLength,
      info: true,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    raw = inflated.buffer;
    consumed = inflated.engine.bytesWritten;
  } catch (e) {
    return fail(`failed to inflate PNG data: ${(e as Error).message}`);
  }
  if (consumed !== idatBytes.length) {
    return fail(
      `PNG IDAT has ${idatBytes.length - consumed} trailing byte(s) after zlib stream`,
    );
  }
  if (raw.length !== expectedRawLength) {
    return fail("PNG pixel data does not match IHDR dimensions");
  }
  // Every scanline's filter byte must be a defined PNG filter
  // (0-4), including rows after the requested pixel: a tile with an
  // undefined filter anywhere is malformed, so fail closed instead
  // of reporting the rows before it as a trustworthy judgment.
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    if (filter > 4) {
      return fail(`unsupported PNG scanline filter: ${filter}`);
    }
  }
  // Undo per-scanline filters, keeping only the previous row and
  // the requested row. A palette image is unfiltered to the last
  // row so every index can be checked against the PLTE entries
  // (after unfiltering: the stored bytes are filter differences,
  // not indices); other color types stop at the requested row.
  const lastRow = colorType === 3 ? height - 1 : pixelY;
  const paletteEntries = palette === undefined ? 0 : palette.length / 3;
  let prev = new Uint8Array(stride);
  let row = new Uint8Array(stride);
  let requestedRow = row;
  for (let y = 0; y <= lastRow; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    row = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? row[i - channels] : 0;
      const up = prev[i];
      const upLeft = i >= channels ? prev[i - channels] : 0;
      let predictor: number;
      switch (filter) {
        case 0:
          predictor = 0;
          break;
        case 1:
          predictor = left;
          break;
        case 2:
          predictor = up;
          break;
        case 3:
          predictor = Math.floor((left + up) / 2);
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          break;
        }
        default:
          return fail(`unsupported PNG scanline filter: ${filter}`);
      }
      row[i] = (line[i] + predictor) & 0xff;
    }
    if (colorType === 3) {
      for (let x = 0; x < width; x++) {
        if (row[x] >= paletteEntries) {
          return fail(`palette index ${row[x]} out of range`);
        }
      }
    }
    // Keep the requested row; later rows (palette validation)
    // must not replace the pixel being read.
    if (y === pixelY) requestedRow = row;
    prev = row;
  }
  row = requestedRow;
  const i = pixelX * channels;
  let rgba: Rgba;
  switch (colorType) {
    case 6:
      rgba = { r: row[i], g: row[i + 1], b: row[i + 2], a: row[i + 3] };
      break;
    case 2:
      rgba = {
        r: row[i], g: row[i + 1], b: row[i + 2],
        // W3C PNG Third Edition §11.3.1.1: for 8-bit grayscale and
        // truecolor, ignore the high byte of each 16-bit tRNS key.
        a: trns && row[i] === trns[1] && row[i + 1] === trns[3] && row[i + 2] === trns[5]
          ? 0 : 255,
      };
      break;
    case 4:
      rgba = { r: row[i], g: row[i], b: row[i], a: row[i + 1] };
      break;
    case 0:
      rgba = { r: row[i], g: row[i], b: row[i], a: trns && row[i] === trns[1] ? 0 : 255 };
      break;
    case 3: {
      const idx = row[i];
      if (!palette || idx * 3 + 2 >= palette.length) {
        return fail(`palette index ${idx} out of range`);
      }
      rgba = {
        r: palette[idx * 3],
        g: palette[idx * 3 + 1],
        b: palette[idx * 3 + 2],
        a: trns && idx < trns.length ? trns[idx] : 255,
      };
      break;
    }
    default:
      return fail(`unsupported PNG color type: ${colorType}`);
  }
  return ok(rgba, { name: "座標・画素計算（外部データ取得なし）", url: "", retrievedAt: new Date().toISOString() });
}

/**
 * Read one pixel from a hazard tile, validating its dimensions first.
 *
 * The pixel coordinates from tilePixelForLatLon assume a
 * HAZARD_TILE_SIZE_PX x HAZARD_TILE_SIZE_PX tile. If the portal ever
 * served a different size (e.g. 512x512), reading those coordinates
 * directly would silently sample the wrong place — potentially
 * reporting "not-colored" for a point that is actually colored, the
 * unsafe direction. Rescaling the coordinates would only be correct
 * if the larger tile covered exactly the same extent at higher
 * resolution; it could equally be a different zoom/extent or padded,
 * and that semantics is not verified against any official
 * specification, so it is not guessed. Any tile that is not exactly
 * 256x256 therefore fails closed with a parse error, which
 * getHazardAt surfaces as status "error" for that layer. If the
 * official tile size ever changes, update HAZARD_TILE_SIZE_PX (and
 * the coordinate math) deliberately instead.
 *
 * The IHDR dimensions are checked before the pixel data is inflated,
 * so a tile declaring absurd dimensions is rejected without decoding
 * it. Exported for tests.
 */
export function hazardTilePixelAt(
  bytes: Uint8Array,
  pixelX: number,
  pixelY: number,
): Result<Rgba> {
  const fail = (message: string): Result<Rgba> => err("parse", message);
  if (
    !Number.isInteger(pixelX) ||
    !Number.isInteger(pixelY) ||
    pixelX < 0 ||
    pixelX >= HAZARD_TILE_SIZE_PX ||
    pixelY < 0 ||
    pixelY >= HAZARD_TILE_SIZE_PX
  ) {
    return err(
      "invalid-input",
      `pixel (${pixelX},${pixelY}) outside ${HAZARD_TILE_SIZE_PX}x${HAZARD_TILE_SIZE_PX} tile`,
    );
  }
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return fail("not a PNG (bad signature)");
  }
  // IHDR is required to be the first chunk; anything else is not a
  // tile this decoder can trust, so fail closed rather than scanning.
  if (bytes.length < 8 + 8 + 13) {
    return fail("truncated PNG (missing IHDR)");
  }
  const ihdrLength =
    ((bytes[8] << 24) | (bytes[9] << 16) | (bytes[10] << 8) | bytes[11]) >>> 0;
  const ihdrType = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (ihdrType !== "IHDR" || ihdrLength !== 13) {
    return fail("PNG first chunk is not a valid IHDR");
  }
  if (8 + 8 + ihdrLength > bytes.length) {
    return fail("truncated PNG chunk IHDR");
  }
  const width =
    ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
  const height =
    ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
  if (width !== HAZARD_TILE_SIZE_PX || height !== HAZARD_TILE_SIZE_PX) {
    return fail(
      `unexpected hazard tile dimensions ${width}x${height} ` +
        `(expected ${HAZARD_TILE_SIZE_PX}x${HAZARD_TILE_SIZE_PX}); ` +
        "refusing to read a pixel at 256-based coordinates",
    );
  }
  return pngPixelAt(bytes, pixelX, pixelY);
}

export type HazardStatus = "colored" | "not-colored" | "no-tile" | "error";

export interface HazardLayerResult {
  layer: HazardLayerId;
  labelJa: string;
  status: HazardStatus;
  /** Present when a tile was read; raw legend color */
  rgba?: Rgba;
  /**
   * Present only when the pixel exactly matches a verified legend color
   * (flood, inland-flood, tsunami and storm-surge layers). Absence means
   * "not interpreted", never "shallow" or "safe".
   */
  depthBand?: InundationDepthBand;
  /**
   * Present only when the pixel exactly matches a verified legend color
   * (landslide layers). Absence means "not interpreted", never
   * "outside every warning zone" or "safe".
   */
  zone?: LandslideZone;
  tileUrl: string;
  /**
   * ISO 8601 time the tile behind this result was fetched from the
   * portal. Present unless status is "error". With caching this can be
   * older than the call itself — show it when freshness matters.
   */
  tileFetchedAt?: string;
  /** True when the tile came from the cache instead of a fresh fetch */
  tileFromCache?: boolean;
  /** Present when status is "error" */
  error?: string;
}

export interface HazardAtPoint {
  lat: number;
  lon: number;
  tile: TilePixel;
  layers: HazardLayerResult[];
  /**
   * True when at least one landslide layer was actually judged
   * (opt-in). A partial `layers` selection can judge only some of
   * the 3; `landslideNotice` names which were judged and which
   * remain 未判定.
   */
  landslideIncluded: boolean;
  /** Terms / 未判定 notice for the landslide layers; always present */
  landslideNotice: string;
  /**
   * True when the inland-flood layer was actually judged (only when
   * named explicitly in `layers`; never in the default selection).
   */
  inlandFloodIncluded: boolean;
  /** Coverage / 未判定 notice for the inland-flood layer; always present */
  inlandFloodNotice: string;
  /**
   * Machine-readable aggregate so callers never have to recount
   * `layers` to notice a partial unknown: `unknownLayers` are the
   * requested layers that could not be judged (no-tile or error —
   * unknown, never safe), `judgedLayers` the rest.
   * `partialUnknown` is true when at least one layer was judged
   * and at least one is unknown. All requested layers are unknown
   * when judgedLayers is empty and unknownLayers is non-empty.
   */
  summary: {
    judgedLayers: HazardLayerId[];
    unknownLayers: HazardLayerId[];
    partialUnknown: boolean;
  };
  disclaimer: string;
}

/**
 * In-memory LRU cache for hazard tiles, keyed by layer + zoom + tile x/y
 * (the tile URL without the host). It exists to avoid re-fetching the
 * same tile from the GSI portal on repeated nearby lookups — less load
 * on the upstream server, and consistent with the offline-first design.
 *
 * What is cached: a successfully read tile (HTTP 200 whose PNG parsed
 * and whose dimensions validated as 256x256) and a 404 "no-tile"
 * answer. A 404 is a definitive answer for that
 * tile URL at fetch time, and caching it only preserves the fail-closed
 * "unknown" status — it never turns into "safe". What is NOT cached:
 * network errors, timeouts, non-404 HTTP errors, unparseable tile
 * bodies, and tiles with unexpected dimensions, so a transient
 * failure is retried on the next call. Cached tiles go through the
 * same dimension validation as fresh ones on every read, and a
 * cached tile that fails validation is evicted, never served.
 *
 * Staleness: a cached tile can be older than the portal's current tile
 * (hazard layers are revised when municipalities republish). Entries
 * expire after ttlMs (default 24 hours; null disables expiry), and
 * every layer result carries tileFetchedAt / tileFromCache so callers
 * can show how old the tile actually is.
 */
export const DEFAULT_HAZARD_TILE_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_HAZARD_TILE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface HazardTileCacheOptions {
  /** Maximum tiles held; least-recently-used entries are evicted (default 256) */
  maxEntries?: number;
  /** Entry lifetime in ms (default 24h); null = never expire */
  ttlMs?: number | null;
  /** Clock in epoch ms, injectable for tests (default Date.now) */
  now?: () => number;
}

export type HazardTileCacheEntry =
  | { kind: "tile"; bytes: Uint8Array; fetchedAtMs: number }
  | { kind: "no-tile"; fetchedAtMs: number };

export class HazardTileCache {
  private readonly entries = new Map<string, HazardTileCacheEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number | null;
  private readonly nowFn: () => number;

  constructor(options: HazardTileCacheOptions = {}) {
    // Only `undefined` means "omitted": a null maxEntries is
    // rejected below, not silently replaced with the default.
    // (ttlMs: null below stays valid: it officially means no expiry.)
    const maxEntries =
      options.maxEntries === undefined
        ? DEFAULT_HAZARD_TILE_CACHE_MAX_ENTRIES
        : options.maxEntries;
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError(
        "maxEntries must be a positive integer",
      );
    }
    const ttlMs =
      options.ttlMs === undefined
        ? DEFAULT_HAZARD_TILE_CACHE_TTL_MS
        : options.ttlMs;
    if (ttlMs !== null && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
      throw new RangeError(
        `ttlMs must be a positive finite number or null, got ${options.ttlMs}`,
      );
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new TypeError("now must be a function returning epoch ms");
    }
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.nowFn = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  /** Current time per the cache clock; falls back to Date.now if it misbehaves. */
  nowMs(): number {
    const t = this.nowFn();
    return Number.isFinite(t) ? t : Date.now();
  }

  /** Look up a tile, promoting it to most-recently-used. Expired entries miss. */
  get(key: string): HazardTileCacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const ageMs = this.nowMs() - entry.fetchedAtMs;
    // A future-dated entry (clock skew / tampered cache) must not
    // look fresh forever: treat it as expired and refetch.
    if (ageMs < 0 || (this.ttlMs !== null && ageMs >= this.ttlMs)) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    // Hand out a copy so callers cannot mutate the cached tile bytes.
    return entry.kind === "tile"
      ? { ...entry, bytes: entry.bytes.slice() }
      : entry;
  }

  set(key: string, entry: HazardTileCacheEntry): void {
    if (!Number.isFinite(entry.fetchedAtMs)) return;
    if (entry.fetchedAtMs > this.nowMs()) return;
    this.entries.delete(key);
    this.entries.set(
      key,
      entry.kind === "tile"
        ? { ...entry, bytes: entry.bytes.slice() }
        : entry,
    );
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }
}

/**
 * Process-wide default cache used when getHazardAt is called without a
 * tileCache option, so long-running processes (e.g. the MCP server)
 * reuse tiles across calls. One-shot CLI runs simply start empty.
 */
const defaultTileCache = new HazardTileCache();

/** Drop every tile from the process-wide default cache. */
export function clearDefaultHazardTileCache(): void {
  defaultTileCache.clear();
}

export interface GetHazardOptions {
  lat: number;
  lon: number;
  /**
   * Subset of layers to check. Defaults to flood / tsunami /
   * storm-surge, plus the landslide layers when includeLandslide is
   * true. The inland-flood layer is never in the default selection
   * (65-municipality coverage; see module header) and is judged only
   * when named here explicitly. Naming a landslide layer without
   * includeLandslide: true is an invalid-input error (terms-check
   * prompt), never silently run.
   */
  layers?: HazardLayerId[];
  /**
   * Opt in to the 3 landslide layers after checking the
   * 国土数値情報 + prefectural terms (6 conditional prefectures;
   * see module header / TERMS.md). Default false: landslide is
   * reported as 未判定（不明）, not as safe.
   */
  includeLandslide?: boolean;
  zoom?: number;
  fetchFn?: FetchFn;
  /** Per-tile-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS) */
  timeoutMs?: number;
  /**
   * Tile cache: omit for the process-wide default cache (256 tiles,
   * 24h TTL), pass a HazardTileCache to inject your own (size/TTL/clock),
   * or false to always fetch fresh tiles. Cached tiles may be stale;
   * see tileFetchedAt on each layer result.
   */
  tileCache?: HazardTileCache | false;
}

export async function getHazardAt(
  options: GetHazardOptions,
): Promise<Result<HazardAtPoint>> {
  // Only `undefined` means "omitted": an explicit null (or any
  // non-object) is invalid input, never a raw TypeError.
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  if ((options as { fetchFn?: unknown }).fetchFn !== undefined &&
      typeof (options as { fetchFn?: unknown }).fetchFn !== "function") {
    return err("invalid-input", "fetchFn must be a function");
  }
  // Only `undefined` means "omitted": a null zoom is rejected by
  // tilePixelForLatLon, not silently replaced with zoom 17 (a
  // different tile/pixel than the caller asked to judge).
  const tileRes = tilePixelForLatLon(
    options.lat,
    options.lon,
    options.zoom === undefined ? 17 : options.zoom,
  );
  if (!tileRes.ok) return tileRes;
  const tile = tileRes.data;
  if (options.layers !== undefined) {
    if (!Array.isArray(options.layers) || options.layers.length === 0) {
      return err("invalid-input", "layers must be a non-empty array");
    }
    const unknown = options.layers.filter(
      (id) => !HAZARD_LAYERS.some((l) => l.id === id),
    );
    if (unknown.length > 0) {
      return err(
        "invalid-input",
        `unknown hazard layer(s): ${unknown.map((id) => JSON.stringify(id)).join(", ")}`,
      );
    }
  }
  if (
    options.includeLandslide !== undefined &&
    typeof options.includeLandslide !== "boolean"
  ) {
    return err("invalid-input", "includeLandslide must be a boolean");
  }
  const landslideRequested = (options.layers ?? []).filter((id) =>
    LANDSLIDE_HAZARD_LAYER_IDS.includes(id),
  );
  if (landslideRequested.length > 0 && options.includeLandslide !== true) {
    return err(
      "invalid-input",
      `landslide layer(s) ${landslideRequested.join(", ")} require includeLandslide: true ` +
        "after checking the 国土数値情報 and prefectural terms " +
        "（神奈川・京都・和歌山・広島・長崎・鳥取は条件付公開）; " +
        "they are not judged by default and 未判定 is not safe",
    );
  }
  const selected = options.layers
    ? HAZARD_LAYERS.filter((l) => options.layers!.includes(l.id))
    : HAZARD_LAYERS.filter(
        (l) =>
          l.id !== "inland-flood" &&
          (options.includeLandslide === true ||
            !LANDSLIDE_HAZARD_LAYER_IDS.includes(l.id)),
      );
  const landslideIncluded = selected.some((l) =>
    LANDSLIDE_HAZARD_LAYER_IDS.includes(l.id),
  );
  const landslideNotice = landslideNoticeFor(
    selected,
    options.includeLandslide,
  );
  const inlandFloodIncluded = selected.some((l) => l.id === "inland-flood");
  const inlandFloodNotice = inlandFloodIncluded
    ? INLAND_FLOOD_INCLUDED_NOTICE
    : INLAND_FLOOD_EXCLUDED_NOTICE;
  const timeout = resolveTimeoutMs(options.timeoutMs);
  if (!timeout.ok) return timeout;
  if (
    options.tileCache !== undefined &&
    options.tileCache !== false &&
    !(options.tileCache instanceof HazardTileCache)
  ) {
    return err(
      "invalid-input",
      "tileCache must be a HazardTileCache instance or false",
    );
  }
  const cache =
    options.tileCache === false
      ? undefined
      : (options.tileCache ?? defaultTileCache);
  const fetchFn = options.fetchFn ?? fetch;
  const layers = await Promise.all(
    selected.map(async (layer): Promise<HazardLayerResult> => {
      const tileUrl = layer.urlTemplate
        .replace("{z}", String(tile.zoom))
        .replace("{x}", String(tile.tileX))
        .replace("{y}", String(tile.tileY));
      const base = { layer: layer.id, labelJa: layer.labelJa, tileUrl };
      const cacheKey = `${layer.id}/${tile.zoom}/${tile.tileX}/${tile.tileY}`;
      const fromEntry = (
        entry: HazardTileCacheEntry,
        fromCache: boolean,
      ): HazardLayerResult => {
        const tileFetchedAt = new Date(entry.fetchedAtMs).toISOString();
        if (entry.kind === "no-tile") {
          // No tile served: coverage gap or no hazard area in tile — unknown.
          return {
            ...base,
            status: "no-tile",
            tileFetchedAt,
            tileFromCache: fromCache,
          };
        }
        // Fresh and cached tiles alike: dimensions are validated on
        // every read, so the cache can never bypass the check.
        const pixel = hazardTilePixelAt(entry.bytes, tile.pixelX, tile.pixelY);
        if (!pixel.ok) {
          // A cached tile that no longer parses (or has unexpected
          // dimensions) must not be served again; evict it so the
          // next call refetches. This call fails closed.
          if (fromCache) cache?.delete(cacheKey);
          return { ...base, status: "error", error: pixel.error.message };
        }
        const depthBand =
          pixel.data.a > 0
            ? inundationDepthBandForPixel(layer.id, pixel.data)
            : undefined;
        const zone =
          pixel.data.a > 0
            ? landslideZoneForPixel(layer.id, pixel.data)
            : undefined;
        return {
          ...base,
          status: pixel.data.a > 0 ? "colored" : "not-colored",
          rgba: pixel.data,
          ...(depthBand ? { depthBand } : {}),
          ...(zone ? { zone } : {}),
          tileFetchedAt,
          tileFromCache: fromCache,
        };
      };
      const cached = cache?.get(cacheKey);
      if (cached) return fromEntry(cached, true);
      let res: Response;
      try {
        res = await fetchFn(tileUrl, {
          headers: { "user-agent": USER_AGENT },
          signal: AbortSignal.timeout(timeout.data),
          // Redirects are refused, never followed to another origin
          // (see fetchText in types.ts).
          redirect: "error",
        });
      } catch (e) {
        return {
          ...base,
          status: "error",
          error: isTimeoutError(e)
            ? `timed out after ${timeout.data}ms`
            : `network: ${(e as Error).message}`,
        };
      }
      const fetchedAtMs = cache ? cache.nowMs() : Date.now();
      const response = readFetchResponseMetadata(res);
      if (!response) {
        // A non-Response resolution is a layer error (unknown),
        // never a throw and never cached as no-tile.
        if (typeof res === "object" && res !== null) cancelResponseBody(res);
        return { ...base, status: "error", error: "malformed response" };
      }
      if (response.redirected) {
        // As in fetchText: never accept (or cache as no-tile) a
        // body an injected fetchFn obtained by following a 3xx.
        cancelResponseBody(res);
        return {
          ...base,
          status: "error",
          error: "redirected response refused",
        };
      }
      if (response.status === 404) {
        cancelResponseBody(res);
        const entry: HazardTileCacheEntry = { kind: "no-tile", fetchedAtMs };
        cache?.set(cacheKey, entry);
        return fromEntry(entry, false);
      }
      if (!response.ok) {
        cancelResponseBody(res);
        return { ...base, status: "error", error: `HTTP ${response.status}` };
      }
      let bytes: Uint8Array;
      try {
        // A 256x256 PNG tile is far under 1MiB; 4MiB bounds memory
        // and cache size if the portal ever serves something else.
        // Oversized tiles are layer errors and are never cached.
        bytes = await readResponseBytes(res, 4 * 1024 * 1024);
      } catch (e) {
        return {
          ...base,
          status: "error",
          error: isTimeoutError(e)
            ? `timed out after ${timeout.data}ms reading tile body`
            : e instanceof ResponseByteLimitError
              ? e.message
              : "failed to read tile body",
        };
      }
      const entry: HazardTileCacheEntry = {
        kind: "tile",
        bytes,
        fetchedAtMs: cache ? cache.nowMs() : Date.now(),
      };
      const result = fromEntry(entry, false);
      // Cache only tiles that actually parsed; errors are never cached,
      // so the next call retries instead of replaying a failure.
      if (result.status !== "error") cache?.set(cacheKey, entry);
      return result;
    }),
  );
  if (layers.every((l) => l.status === "error")) {
    return err(
      "network",
      `all hazard layers failed: ${layers.map((l) => `${l.layer}: ${l.error}`).join("; ")}`,
      {
        name: HAZARD_SOURCE_NAME,
        url: HAZARD_OPENDATA_URL,
        retrievedAt: new Date().toISOString(),
      },
    );
  }
  // Freshness is bounded by the oldest tile actually used, which may
  // come from the cache; do not claim the data was retrieved just now.
  const tileFetchedAts = layers
    .map((l) => l.tileFetchedAt)
    .filter((t): t is string => t !== undefined)
    .sort();
  return ok(
    {
      lat: options.lat,
      lon: options.lon,
      tile,
      layers,
      landslideIncluded,
      landslideNotice,
      inlandFloodIncluded,
      inlandFloodNotice,
      summary: {
        judgedLayers: layers
          .filter((l) => l.status === "colored" || l.status === "not-colored")
          .map((l) => l.layer),
        unknownLayers: layers
          .filter((l) => l.status === "no-tile" || l.status === "error")
          .map((l) => l.layer),
        partialUnknown: layers.some(
          (l) => l.status === "no-tile" || l.status === "error",
        ) && layers.some(
          (l) => l.status === "colored" || l.status === "not-colored",
        ),
      },
      disclaimer: `${HAZARD_DISCLAIMER}${landslideNotice}${inlandFloodNotice}`,
    },
    {
      name: HAZARD_SOURCE_NAME,
      url: HAZARD_OPENDATA_URL,
      retrievedAt: tileFetchedAts[0] ?? new Date().toISOString(),
    },
  );
}
