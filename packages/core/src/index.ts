/**
 * Public API of @safety-kit-jp/core.
 *
 * This is an explicit export list (no `export *`): only the names below
 * are part of the published contract. Internal helpers (parsers, URL /
 * source-name constants, pixel/legend interpreters, fetch plumbing) stay
 * inside their modules; the package `exports` map exposes only "." and
 * "./package.json", so they cannot be deep-imported by consumers either.
 * Core's own tests import those internals via relative `../dist/*.js`
 * paths, which bypass the exports map.
 *
 * Kept public beyond the main data clients:
 * - Types appearing in public signatures / result shapes, so consumers
 *   can name them.
 * - Shared primitives other workspace packages import from the package
 *   root (ok/err, DISASTER_TYPES, DISASTER_TYPE_BIT,
 *   disasterTypesFromMask, DEFAULT_FETCH_TIMEOUT_MS, USER_AGENT,
 *   parseJsonStrict (duplicate-key rejection shared so state/data
 *   readers cannot drift from the upstream JSON parsers),
 *   resolveTimeoutMs, JSHIS_CASE_LABELS_JA, quakeForDisplay (CLI/MCP
 *   quake display projection), and the warning-area
 *   query resolvers the watcher shares so ambiguity rules cannot
 *   drift between surfaces); the exports map blocks
 *   deep imports, so removing them would break those packages.
 *
 * The runtime + type surface is locked by the repo-root
 * test/public-api.test.mjs (all packages, via their exports maps).
 */

export {
  DEFAULT_FETCH_TIMEOUT_MS,
  DISASTER_TYPES,
  DISASTER_TYPE_BIT,
  GENERAL_DISCLAIMER,
  USER_AGENT,
  disasterTypesFromMask,
  err,
  isShelterConditions,
  notCollectedShelterConditions,
  ok,
  resolveShelterConditions,
  resolveTimeoutMs,
} from "./types.js";
export { parseJsonStrict } from "./json-text.js";
export type {
  DisasterType,
  FetchError,
  FetchFn,
  Result,
  ShelterConditionField,
  ShelterConditions,
  ShelterKind,
  ShelterRecord,
  SourceInfo,
} from "./types.js";

export {
  MAX_WARNING_AREA_QUERY_MATCHES,
  getWarnings,
  resolveForecastAreaQuery,
  resolveMunicipalityQuery,
} from "./warnings.js";
export type {
  GetWarningsOptions,
  WarningArea,
  WarningAreaQueryResolution,
  WarningGranularity,
  WarningItem,
  WarningsData,
} from "./warnings.js";

export { getTyphoons } from "./typhoon.js";
export type {
  GetTyphoonsOptions,
  TyphoonAnalysisPoint,
  TyphoonAreaAxis,
  TyphoonBulletin,
  TyphoonForecastPoint,
  TyphoonWindArea,
  TyphoonsData,
  TyphoonsState,
} from "./typhoon.js";

export { getTsunami } from "./tsunami.js";
export type {
  GetTsunamiOptions,
  TsunamiBulletin,
  TsunamiData,
  TsunamiFirstHeight,
  TsunamiGrade,
  TsunamiItem,
  TsunamiMaxHeight,
  TsunamiState,
} from "./tsunami.js";

export {
  QUAKE_CORRECT_KINDS,
  QUAKE_FOREIGN_TSUNAMI_KINDS,
  QUAKE_ISSUE_TYPES,
  QUAKE_SCALES,
  QUAKE_TSUNAMI_KINDS,
  getQuakes,
  quakeForDisplay,
  quakesFreshness,
} from "./quakes.js";
export type {
  GetQuakesOptions,
  Quake,
  QuakeCorrectKind,
  QuakeForeignTsunamiKind,
  QuakeIssueType,
  QuakeTsunamiKind,
} from "./quakes.js";

export {
  HAZARD_LAYERS,
  INLAND_FLOOD_EXCLUDED_NOTICE,
  INLAND_FLOOD_INCLUDED_NOTICE,
  LANDSLIDE_EXCLUDED_NOTICE,
  LANDSLIDE_HAZARD_LAYER_IDS,
  LANDSLIDE_INCLUDED_NOTICE,
  HazardTileCache,
  clearDefaultHazardTileCache,
  getHazardAt,
} from "./hazard.js";
export type {
  GetHazardOptions,
  HazardAtPoint,
  HazardLayer,
  HazardLayerId,
  HazardLayerResult,
  HazardStatus,
  HazardTileCacheEntry,
  HazardTileCacheOptions,
  InundationDepthBand,
  LandslideZone,
  Rgba,
  TilePixel,
} from "./hazard.js";

export { geocodeAddress } from "./geocode.js";
export type {
  GeocodeAddressOptions,
  GeocodeCandidate,
  GeocodeData,
  GeocodeSelection,
} from "./geocode.js";

export { getElevation } from "./elevation.js";
export type {
  ElevationData,
  ElevationPoint,
  GetElevationOptions,
} from "./elevation.js";

export { JSHIS_CASE_LABELS_JA, getSeismicHazard } from "./seismic.js";
export type {
  GetSeismicHazardOptions,
  JshisCase,
  JshisVersion,
  SeismicBandProbability,
  SeismicHazardData,
  SeismicHazardPoint,
  SeismicIntensityAttr,
} from "./seismic.js";

export {
  LOCALIZED_WARNINGS_DISCLAIMER,
  WARNING_LOCALES,
  formatWarnings,
  isWarningLocale,
  localizeWarning,
  selectWarningsForLimit,
  warningLevelForKind,
} from "./i18n.js";
export type {
  LocalizedWarning,
  WarningLevel,
  WarningLimitSelection,
  WarningLocale,
} from "./i18n.js";

export { getRiverFloodForecasts } from "./river-flood.js";
export type {
  GetRiverFloodForecastsOptions,
  RiverFloodAreaState,
  RiverFloodBulletin,
  RiverFloodCancellation,
  RiverFloodFeedRead,
  RiverFloodLevel,
} from "./river-flood.js";

export { getTornadoBulletins } from "./tornado.js";
export type { TornadoBulletin, TornadoFeedKind, TornadoFeedRead } from "./tornado.js";

export { getShortHeavyRainBulletins } from "./short-heavy-rain.js";
export type { ShortHeavyRainFeedRead } from "./short-heavy-rain.js";

export { getVolcanoObservations } from "./volcano-observations.js";
export type { VolcanoObservationOptions, VolcanoObservations } from "./volcano-observations.js";

export { fetchWbgtObservationMonth } from "./wbgt-observation.js";

export { fetchHeatAlertArchive } from "./wbgt-heat-alert-archive.js";
