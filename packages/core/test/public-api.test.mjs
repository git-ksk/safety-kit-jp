import { test } from "node:test";
import assert from "node:assert/strict";
import * as core from "../dist/index.js";

// Locks the published runtime surface of @safety-kit-jp/core.
// Adding or removing a public export must be a deliberate change:
// update packages/core/src/index.ts and this list together.
// (Type exports are erased at runtime and are not covered here.)
test("core public runtime exports are exactly the documented list", () => {
  assert.deepEqual(Object.keys(core).sort(), [
    "DEFAULT_FETCH_TIMEOUT_MS",
    "DISASTER_TYPES",
    "DISASTER_TYPE_BIT",
    "GENERAL_DISCLAIMER",
    "HAZARD_LAYERS",
    "HazardTileCache",
    "JSHIS_CASE_LABELS_JA",
    "LOCALIZED_WARNINGS_DISCLAIMER",
    "USER_AGENT",
    "WARNING_LOCALES",
    "clearDefaultHazardTileCache",
    "disasterTypesFromMask",
    "err",
    "formatWarnings",
    "geocodeAddress",
    "getElevation",
    "getHazardAt",
    "getQuakes",
    "getSeismicHazard",
    "getWarnings",
    "isWarningLocale",
    "localizeWarning",
    "ok",
    "resolveTimeoutMs",
  ]);
});
