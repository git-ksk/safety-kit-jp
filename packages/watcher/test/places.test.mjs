import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PLACE_RADIUS_KM,
  MAX_PLACE_RADIUS_KM,
  normalizePlaces,
  parseRegisteredPlace,
  placesFingerprint,
  validatePlaces,
} from "../dist/places.js";
import * as watcher from "../dist/index.js";

const HOME = { name: "自宅", lat: 35.4657, lon: 139.6223, area: "神奈川", radiusKm: 50 };

test("places: fingerprint golden value is unchanged by the module split (Q-10 slice 1)", () => {
  // Captured from the pre-split code via normalizeWatchConfig placesHash.
  assert.equal(
    placesFingerprint([HOME]),
    "4525a83f92da08137b21f0f62d7e08c7aa8582e3c007304fa100d2c36af024fc",
  );
  assert.equal(watcher.normalizeWatchConfig({ places: [HOME] }).placesHash, placesFingerprint([HOME]));
  // Sub-0.01-degree move keeps the hash; larger changes do not.
  assert.equal(placesFingerprint([{ ...HOME, lat: 35.46571 }]), placesFingerprint([HOME]));
  assert.notEqual(placesFingerprint([{ ...HOME, lat: 35.48 }]), placesFingerprint([HOME]));
  assert.notEqual(placesFingerprint([{ ...HOME, radiusKm: 51 }]), placesFingerprint([HOME]));
  assert.notEqual(placesFingerprint([{ ...HOME, municipality: "横浜市" }]), placesFingerprint([HOME]));
});

test("places: validation boundaries and messages", () => {
  assert.equal(validatePlaces([HOME]), null);
  assert.equal(validatePlaces([{ ...HOME, lat: 90, lon: -180 }]), null);
  assert.match(validatePlaces("x"), /places must be an array/);
  assert.match(validatePlaces([]), /must not be empty/);
  assert.match(validatePlaces(Array.from({ length: 51 }, (_, i) => ({ ...HOME, name: `p${i}` }))), /at most 50/);
  assert.match(validatePlaces([HOME, { ...HOME, name: " 自宅 " }]), /duplicate place name/);
  assert.match(validatePlaces([{ ...HOME, lat: 90.1 }]), /lat must be/);
  assert.match(validatePlaces([{ ...HOME, lon: Number.NaN }]), /lon must be/);
  assert.match(validatePlaces([{ ...HOME, radiusKm: 0 }]), /radiusKm must be/);
  assert.match(validatePlaces([{ ...HOME, radiusKm: MAX_PLACE_RADIUS_KM + 1 }]), /radiusKm must be/);
  assert.equal(validatePlaces([{ ...HOME, radiusKm: MAX_PLACE_RADIUS_KM }]), null);
  assert.match(validatePlaces([{ ...HOME, municipality: " " }]), /municipality must be/);
});

test("places: normalization trims and defaults without adding keys", () => {
  const [place] = normalizePlaces([{ name: " 自宅 ", lat: 35.4657, lon: 139.6223, area: " 神奈川 " }]);
  assert.deepEqual(place, { name: "自宅", lat: 35.4657, lon: 139.6223, area: "神奈川", radiusKm: DEFAULT_PLACE_RADIUS_KM });
  assert.ok(!("municipality" in place));
});

test("places: index re-exports are the same functions and constants", () => {
  assert.equal(watcher.parseRegisteredPlace, parseRegisteredPlace);
  assert.equal(watcher.DEFAULT_PLACE_RADIUS_KM, DEFAULT_PLACE_RADIUS_KM);
  assert.equal(watcher.MAX_PLACE_RADIUS_KM, MAX_PLACE_RADIUS_KM);
});
