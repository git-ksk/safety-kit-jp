// Expected requests for the fixed synthetic Yokohama point (35.4657, 139.6223).
// Keep these independent of the runtime URL templates and tile conversion.
// Web Mercator at zoom 17 puts this point in tile (116370, 51709).
export const downstreamOutagePoint = { lat: 35.4657, lon: 139.6223 };
const tileRoot = "https://disaportaldata.gsi.go.jp/raster";
export const downstreamOutageUrls = {
  elevation: ["https://cyberjapandata2.gsi.go.jp/general/dem/scripts/getelevation.php?lon=139.6223&lat=35.4657&outtype=JSON"],
  seismic: ["https://www.j-shis.bosai.go.jp/map/api/pshm/Y2024/AVR/TTL_MTTL/meshinfo.geojson?position=139.6223,35.4657&epsg=4326"],
  hazard: [
    `${tileRoot}/01_flood_l2_shinsuishin_data/17/116370/51709.png`,
    `${tileRoot}/04_tsunami_newlegend_data/17/116370/51709.png`,
    `${tileRoot}/03_hightide_l2_shinsuishin_data/17/116370/51709.png`,
  ],
};

// Complete response for the default J-SHIS request above. The truncated
// contrast removes only the last closing brace; all domain fields remain.
export const completeSeismicJson = JSON.stringify({
  type: "FeatureCollection",
  status: "Success",
  features: [{
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [] },
    properties: {
      meshcode: "5339145944",
      T30_I45_PS: "0.900000",
      T30_I50_PS: "0.800000",
      T30_I55_PS: "0.500000",
      T30_I60_PS: "0.100000",
    },
  }],
  metaData: { meshcode: "5339145944", version: "Y2024", case: "AVR", eqcode: "TTL_MTTL" },
});
export const truncatedSeismicJson = completeSeismicJson.slice(0, -1);
