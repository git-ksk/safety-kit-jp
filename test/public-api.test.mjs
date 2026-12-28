// Locks the published surface of every @safety-kit-jp package:
// runtime exports AND type exports, resolved through each package's
// exports map (imported by package name, not by relative dist path),
// so a broken package.json "exports"/"types" entry fails here too.
//
// Adding or removing a public export is a deliberate contract
// change: update the package entry point and this list together.
// Type exports are erased at runtime, so they are read from the
// .d.ts the exports map points at.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

const SURFACE = {
  "core": {
    runtime: [
      "DEFAULT_FETCH_TIMEOUT_MS",
      "DISASTER_TYPES",
      "DISASTER_TYPE_BIT",
      "GENERAL_DISCLAIMER",
      "HAZARD_LAYERS",
      "HazardTileCache",
      "INLAND_FLOOD_EXCLUDED_NOTICE",
      "INLAND_FLOOD_INCLUDED_NOTICE",
      "JSHIS_CASE_LABELS_JA",
      "LANDSLIDE_EXCLUDED_NOTICE",
      "LANDSLIDE_HAZARD_LAYER_IDS",
      "LANDSLIDE_INCLUDED_NOTICE",
      "LOCALIZED_WARNINGS_DISCLAIMER",
      "MAX_WARNING_AREA_QUERY_MATCHES",
      "QUAKE_CORRECT_KINDS",
      "QUAKE_FOREIGN_TSUNAMI_KINDS",
      "QUAKE_ISSUE_TYPES",
      "QUAKE_SCALES",
      "QUAKE_TSUNAMI_KINDS",
      "USER_AGENT",
      "WARNING_LOCALES",
      "clearDefaultHazardTileCache",
      "disasterTypesFromMask",
      "err",
      "fetchHeatAlertArchive",
      "fetchWbgtObservationMonth",
      "formatWarnings",
      "geocodeAddress",
      "getElevation",
      "getHazardAt",
      "getQuakes",
      "getRiverFloodForecasts",
      "getSeismicHazard",
      "getShortHeavyRainBulletins",
      "getTornadoBulletins",
      "getTsunami",
      "getTyphoons",
      "getVolcanoObservations",
      "getWarnings",
      "isShelterConditions",
      "isWarningLocale",
      "localizeWarning",
      "notCollectedShelterConditions",
      "ok",
      "parseJsonStrict",
      "quakeForDisplay",
      "quakesFreshness",
      "resolveForecastAreaQuery",
      "resolveMunicipalityQuery",
      "resolveShelterConditions",
      "resolveTimeoutMs",
      "selectWarningsForLimit",
      "warningLevelForKind",
    ],
    types: [
      "DisasterType",
      "ElevationData",
      "ElevationPoint",
      "FetchError",
      "FetchFn",
      "GeocodeAddressOptions",
      "GeocodeCandidate",
      "GeocodeData",
      "GeocodeSelection",
      "GetElevationOptions",
      "GetHazardOptions",
      "GetQuakesOptions",
      "GetRiverFloodForecastsOptions",
      "GetSeismicHazardOptions",
      "GetTsunamiOptions",
      "GetTyphoonsOptions",
      "GetWarningsOptions",
      "HazardAtPoint",
      "HazardLayer",
      "HazardLayerId",
      "HazardLayerResult",
      "HazardStatus",
      "HazardTileCacheEntry",
      "HazardTileCacheOptions",
      "InundationDepthBand",
      "JshisCase",
      "JshisVersion",
      "LandslideZone",
      "LocalizedWarning",
      "Quake",
      "QuakeCorrectKind",
      "QuakeForeignTsunamiKind",
      "QuakeIssueType",
      "QuakeTsunamiKind",
      "Result",
      "Rgba",
      "RiverFloodAreaState",
      "RiverFloodBulletin",
      "RiverFloodCancellation",
      "RiverFloodFeedRead",
      "RiverFloodLevel",
      "SeismicBandProbability",
      "SeismicHazardData",
      "SeismicHazardPoint",
      "SeismicIntensityAttr",
      "ShelterConditionField",
      "ShelterConditions",
      "ShelterKind",
      "ShelterRecord",
      "ShortHeavyRainFeedRead",
      "SourceInfo",
      "TilePixel",
      "TornadoBulletin",
      "TornadoFeedKind",
      "TornadoFeedRead",
      "TsunamiBulletin",
      "TsunamiData",
      "TsunamiFirstHeight",
      "TsunamiGrade",
      "TsunamiItem",
      "TsunamiMaxHeight",
      "TsunamiState",
      "TyphoonAnalysisPoint",
      "TyphoonAreaAxis",
      "TyphoonBulletin",
      "TyphoonForecastPoint",
      "TyphoonWindArea",
      "TyphoonsData",
      "TyphoonsState",
      "VolcanoObservationOptions",
      "VolcanoObservations",
      "WarningArea",
      "WarningAreaQueryResolution",
      "WarningGranularity",
      "WarningItem",
      "WarningLevel",
      "WarningLimitSelection",
      "WarningLocale",
      "WarningsData",
    ],
  },
  "data": {
    runtime: [
      "DATA_STALE_AFTER_DAYS",
      "PREFECTURES",
      "SHELTER_DATA_SOURCE_NAME",
      "dataFreshness",
      "dataUpdateCheck",
      "dataUpdateCheckLabel",
      "getDataDir",
      "loadManifest",
      "loadPetStatus",
      "loadPrefectureRows",
      "parseDataRetrievalTime",
      "parsePetStatusOverlay",
      "petStatusForShelter",
      "shelterConditionsFromRow",
      "shelterRowFormatVersion",
    ],
    types: [
      "DataFreshness",
      "DataManifest",
      "DataUpdateCheck",
      "DataUpdateCheckRecord",
      "PetAccompaniment",
      "PetAccompanimentStatus",
      "PetStatusOverlay",
      "PetStatusRecord",
      "PetStatusSource",
      "ShelterRow",
      "ShelterRowV1",
      "ShelterRowV2",
    ],
  },
  "shelters": {
    runtime: [
      "haversineKm",
      "searchShelters",
      "searchSheltersGeoJson",
      "shelterDataFreshness",
      "shelterDataUpdateCheck",
    ],
    types: [
      "PetAccompaniment",
      "PetAccompanimentStatus",
      "PetStatusRecord",
      "SearchSheltersGeoJsonOptions",
      "SearchSheltersOptions",
      "ShelterConditionField",
      "ShelterConditions",
      "ShelterDataFreshness",
      "ShelterDataUpdateCheck",
      "ShelterGeoJsonFeature",
      "ShelterGeoJsonFeatureCollection",
      "ShelterHit",
      "ShelterSearchData",
      "SourceInfo",
    ],
  },
  "mcp": {
    runtime: [
      "DISCLAIMER",
      "HAZARD_LAYER_IDS",
      "QUAKE_SCALES",
      "RESULT_OUTPUT_SCHEMA",
      "SERVER_INFO",
      "SUPPORTED_PROTOCOL_VERSIONS",
      "TOOLS",
      "defaultDeps",
      "handleMessage",
    ],
    types: [
      "JsonRpcId",
      "JsonRpcResponse",
      "McpDeps",
    ],
  },
  "watcher": {
    runtime: [
      "DEFAULT_INTERVAL_SEC",
      "DEFAULT_PLACE_RADIUS_KM",
      "DEFAULT_QUAKE_LIMIT",
      "MAX_INTERVAL_SEC",
      "MAX_PENDING_AGE_MS",
      "MAX_PENDING_ATTEMPTS",
      "MAX_PENDING_ERROR_CHARS",
      "MAX_PENDING_NOTIFICATIONS",
      "MAX_PLACE_RADIUS_KM",
      "MAX_QUAKE_LIMIT",
      "MAX_SEEN_QUAKES",
      "MIN_INTERVAL_SEC",
      "TYPHOON_POLL_INTERVAL_SEC",
      "URGENCY_RANK",
      "createDiscordSink",
      "createMacOsSink",
      "createNtfySink",
      "createSlackSink",
      "createStdoutSink",
      "diffState",
      "formatEventMessage",
      "isNotificationUrgency",
      "loadStateFile",
      "normalizeWatchConfig",
      "parseRegisteredPlace",
      "parseState",
      "pollOnce",
      "quakeKey",
      "resolveIntervalSec",
      "saveStateFile",
      "sendTestNotification",
      "serializeState",
      "snapshotState",
      "warningKey",
      "watchLoop",
      "withMinUrgency",
    ],
    types: [
      "CommandRunner",
      "DroppedNotificationReason",
      "DroppedNotificationsByReason",
      "HttpSinkOptions",
      "NotificationSink",
      "NotificationUrgency",
      "PendingNotification",
      "PollOptions",
      "PollOutcome",
      "RegisteredPlace",
      "ShortHeavyRainSnapshotEntry",
      "SinkFailure",
      "SinkResult",
      "SkippedNotification",
      "TestNotificationResult",
      "TornadoSnapshotEntry",
      "TsunamiSnapshotEntry",
      "TyphoonSnapshotEntry",
      "VolcanoSnapshotEntry",
      "WarningSnapshotEntry",
      "WarningsBulletinSnapshot",
      "WatchConfig",
      "WatchEvent",
      "WatchEventKind",
      "WatchLoopOptions",
      "WatchState",
    ],
  },
  "cli": {
    runtime: [
      "main",
    ],
    types: [
    ],
  },
};

/** Type names exported by a .d.ts (declarations + `export type {}`). */
function typeExportsOf(dts) {
  const names = new Set();
  for (const m of dts.matchAll(
    /export\s+(?:declare\s+)?(?:interface|type|enum)\s+([A-Za-z0-9_]+)/g,
  )) {
    names.add(m[1]);
  }
  for (const m of dts.matchAll(/export\s+type\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.add(name);
    }
  }
  return [...names].sort();
}

for (const [pkg, expected] of Object.entries(SURFACE)) {
  test(`@safety-kit-jp/${pkg} public surface is exactly the documented list`, async () => {
    // By package name: goes through the exports map. Importing cli
    // must also be side-effect free (it used to run the CLI and
    // exit the host process).
    const mod = await import(`@safety-kit-jp/${pkg}`);
    assert.deepEqual(Object.keys(mod).sort(), expected.runtime);

    // The ./package.json export and the types entry must resolve.
    const pkgJsonPath = require.resolve(`@safety-kit-jp/${pkg}/package.json`);
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    const typesRel = pkgJson.exports?.["."]?.types ?? pkgJson.types;
    assert.ok(typesRel, `${pkg}: no types entry in package.json`);
    const typesPath = join(dirname(pkgJsonPath), typesRel);
    assert.ok(existsSync(typesPath), `${pkg}: types file missing: ${typesRel}`);
    const dts = readFileSync(typesPath, "utf8");
    assert.deepEqual(typeExportsOf(dts), expected.types);

    // The default entry the exports map points at must exist too.
    const defaultRel = pkgJson.exports?.["."]?.default ?? pkgJson.main;
    assert.ok(defaultRel, `${pkg}: no default entry in package.json`);
    assert.ok(
      existsSync(join(dirname(pkgJsonPath), defaultRel)),
      `${pkg}: default entry missing: ${defaultRel}`,
    );
  });
}
