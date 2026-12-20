import { createHash } from "node:crypto";
import { err, ok, type Result } from "@safety-kit-jp/core";

/**
 * Registered-place configuration: types, validation, normalization,
 * state-binding fingerprint and CLI spec parsing. Split out of
 * index.ts (Q-10 slice 1) as a verbatim move: validation messages,
 * defaults and the fingerprint bytes are unchanged, so existing
 * state files keep binding to the same placesHash. Place matching
 * (warning areas / hypocenter distance) stays in index.ts.
 */

/** Default hypocenter-distance radius for a registered place (km). */
export const DEFAULT_PLACE_RADIUS_KM = 100;
/** Maximum registered-place radius (km); larger is a config error. */
export const MAX_PLACE_RADIUS_KM = 2000;
/** Registered places accepted in one configuration. */
const MAX_REGISTERED_PLACES = 50;

/**
 * One registered place （登録地点）: a named location (home, family,
 * workplace) whose related warnings/quakes are notified. `area` is
 * the JMA forecast-area association for warning matching (name
 * substring / code prefix, same semantics as --area): it must be
 * supplied explicitly and is never guessed from the coordinates
 * (no reverse geocoding). Coordinates are used only for quake
 * hypocenter-distance matching; they are never put in notifications
 * or persisted in the state file (only a config hash is, see
 * WatchConfig.placesHash).
 */
export interface RegisteredPlace {
  /** Display name shown in notifications, e.g. "自宅". Unique. */
  name: string;
  lat: number;
  lon: number;
  /** Forecast-area query for warnings, e.g. "神奈川" or "140000". */
  area: string;
  /**
   * Municipality query for warnings, e.g. "横浜市" or "1410030"
   * (name substring / code prefix, same semantics as `area` but
   * against the bulletin's municipality block). When set, warning
   * matching for this place uses municipality-level warnings only
   * and `area` is not used for matching (it stays required so the
   * place's forecast area remains explicit in the configuration).
   * An unknown municipality, or a bulletin with no municipality
   * block, is a configuration error — never a silent fallback to
   * forecast-area matching.
   */
  municipality?: string;
  /** Quake hypocenter radius in km (default DEFAULT_PLACE_RADIUS_KM). */
  radiusKm?: number;
}

export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\uffa0\ufff0-\ufffb\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u;

/**
 * Validate a places list. Returns an error message or null. Any
 * defect is a configuration error: silently falling back to
 * notify-all (or notify-none) would misreport what is watched.
 */
export function validatePlaces(places: unknown): string | null {
  if (!Array.isArray(places)) return "places must be an array";
  if (places.length === 0) {
    return "places must not be empty when given (omit it to watch nationwide)";
  }
  if (places.length > MAX_REGISTERED_PLACES) {
    return `places must contain at most ${MAX_REGISTERED_PLACES} entries, got ${places.length}`;
  }
  const names = new Set<string>();
  for (const [i, raw] of places.entries()) {
    const place = raw as Partial<RegisteredPlace> | null;
    if (typeof place !== "object" || place === null || Array.isArray(place)) {
      return `places[${i}] must be an object {name, lat, lon, area, radiusKm?}`;
    }
    if (
      typeof place.name !== "string" ||
      place.name.trim() === "" ||
      place.name.trim().length > 50 ||
      CONTROL_CHARS.test(place.name)
    ) {
      return `places[${i}].name must be a non-empty string of at most 50 characters without control characters`;
    }
    const name = place.name.trim();
    if (names.has(name)) return `duplicate place name: ${name}`;
    names.add(name);
    if (
      typeof place.lat !== "number" || !Number.isFinite(place.lat) ||
      place.lat < -90 || place.lat > 90
    ) {
      return `place "${name}": lat must be a finite number in [-90, 90]`;
    }
    if (
      typeof place.lon !== "number" || !Number.isFinite(place.lon) ||
      place.lon < -180 || place.lon > 180
    ) {
      return `place "${name}": lon must be a finite number in [-180, 180]`;
    }
    if (
      typeof place.area !== "string" ||
      place.area.trim() === "" ||
      place.area.trim().length > 50 ||
      CONTROL_CHARS.test(place.area)
    ) {
      return `place "${name}": area (forecast-area name or code) is required and must be a non-empty string of at most 50 characters`;
    }
    if (
      place.municipality !== undefined &&
      (typeof place.municipality !== "string" ||
        place.municipality.trim() === "" ||
        place.municipality.trim().length > 50 ||
        CONTROL_CHARS.test(place.municipality))
    ) {
      return `place "${name}": municipality must be a non-empty string of at most 50 characters`;
    }
    if (
      place.radiusKm !== undefined &&
      (typeof place.radiusKm !== "number" ||
        !Number.isFinite(place.radiusKm) ||
        place.radiusKm <= 0 ||
        place.radiusKm > MAX_PLACE_RADIUS_KM)
    ) {
      return `place "${name}": radiusKm must be in (0, ${MAX_PLACE_RADIUS_KM}]`;
    }
  }
  return null;
}

/** Trim/default a validated places list into canonical objects. */
export function normalizePlaces(places: RegisteredPlace[]): RegisteredPlace[] {
  return places.map((place) => ({
    name: place.name.trim(),
    lat: place.lat,
    lon: place.lon,
    area: place.area.trim(),
    ...(place.municipality !== undefined
      ? { municipality: place.municipality.trim() }
      : {}),
    radiusKm: place.radiusKm ?? DEFAULT_PLACE_RADIUS_KM,
  }));
}

/**
 * Fingerprint of the normalized places configuration for state
 * binding. A hash, not the places themselves: coordinates must not
 * be persisted in the state file, but a configuration change must
 * still be detected (re-baseline instead of diffing across it).
 * Coordinates are rounded to 2 decimal places (~1km) before
 * hashing: an unsalted SHA-256 of exact low-entropy coordinates
 * could be brute-forced over a plausible grid back to the address,
 * while the rounded value only ever confirms a ~1km cell. A move
 * smaller than the rounding may therefore not re-baseline (the
 * radius/area matching barely changes at that scale); any larger
 * move, or a name/area/municipality/radius change, still does.
 * State files written before rounding hold a different hash, so
 * upgrading re-baselines both sources once (no notification flood:
 * the baseline is silent unless notifyInitial is set).
 */
export function placesFingerprint(places: RegisteredPlace[]): string {
  const rounded = normalizePlaces(places).map((place) => ({
    ...place,
    lat: Math.round(place.lat * 100) / 100,
    lon: Math.round(place.lon * 100) / 100,
  }));
  return createHash("sha256").update(JSON.stringify(rounded)).digest("hex");
}

/**
 * Parse one CLI `--place` spec:
 * `<name>,<lat>,<lon>,<area>[,<radiusKm>[,<municipality>]]`
 * e.g. `自宅,35.4657,139.6223,神奈川,50` or, for municipality-level
 * warning matching, `自宅,35.4657,139.6223,神奈川,50,横浜市`. The
 * name, area and municipality must not contain commas. Fail-closed:
 * any malformed field is an error naming the expected format, never
 * a guessed/defaulted place (radiusKm alone has a documented
 * default; municipality requires the radius field to be present,
 * use the default value explicitly if wanted).
 */
export function parseRegisteredPlace(spec: string): Result<RegisteredPlace> {
  const format =
    "place must be <name>,<lat>,<lon>,<area>[,<radiusKm>[,<municipality>]] " +
    `(e.g. 自宅,<lat>,<lon>,神奈川,50 or 自宅,<lat>,<lon>,神奈川,50,横浜市; radiusKm defaults to ${DEFAULT_PLACE_RADIUS_KM})`;
  if (typeof spec !== "string" || spec.trim() === "") {
    return err("invalid-input", format);
  }
  const parts = spec.split(",").map((part) => part.trim());
  if (parts.length < 4 || parts.length > 6) {
    return err("invalid-input", format);
  }
  const [name, latRaw, lonRaw, area, radiusRaw, municipality] = parts;
  const num = (raw: string): number =>
    raw === "" ? Number.NaN : Number(raw);
  const place: RegisteredPlace = {
    name,
    lat: num(latRaw),
    lon: num(lonRaw),
    area,
    ...(radiusRaw !== undefined ? { radiusKm: num(radiusRaw) } : {}),
    ...(municipality !== undefined ? { municipality } : {}),
  };
  const invalid = validatePlaces([place]);
  if (invalid) return err("invalid-input", `${invalid} (${format})`);
  return ok(normalizePlaces([place])[0], {
    name: "",
    url: "",
    retrievedAt: new Date().toISOString(),
  });
}
