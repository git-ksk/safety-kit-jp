import {
  DISASTER_TYPE_BIT,
  disasterTypesFromMask,
  err,
  ok,
  type DisasterType,
  type Result,
  type ShelterRecord,
} from "@safety-kit-jp/core";
import {
  PREFECTURES,
  getDataDir,
  loadManifest,
  loadPetStatus,
  loadPrefectureRows,
  petStatusForShelter,
  type DataManifest,
  type PetAccompaniment,
  type PetStatusRecord,
} from "@safety-kit-jp/data";

export type {
  PetAccompaniment,
  PetAccompanimentStatus,
  PetStatusRecord,
} from "@safety-kit-jp/data";

/**
 * Offline shelter search over the bundled GSI dataset.
 * No network access: reads per-prefecture JSON from @safety-kit-jp/data.
 *
 * Semantics of disasterType filter: only 指定緊急避難場所 designated for
 * that disaster type are returned. 指定避難所 are not designated per
 * disaster type, so they are excluded when a type filter is given
 * (a generic shelter may not be safe for e.g. tsunami).
 */

export interface ShelterHit extends ShelterRecord {
  distanceKm: number;
  /**
   * Pet-accompaniment （ペット同行） status from the sourced overlay in
   * @safety-kit-jp/data. "unknown" means no official record was found —
   * it is neither allowed nor not-allowed and must be shown as unknown.
   */
  pet: PetAccompaniment;
}

export interface ShelterSearchData {
  hits: ShelterHit[];
  manifest: DataManifest;
  /** How many sourced pet-status records the overlay currently holds. */
  petCoverage: { records: number; allowed: number; notAllowed: number };
}

export interface SearchSheltersOptions {
  lat: number;
  lon: number;
  disasterType?: DisasterType;
  /**
   * true: return only shelters with a sourced "allowed" pet-accompaniment
   * record. Shelters whose status is unknown (the vast majority — there
   * is no official unified dataset) and sourced "not-allowed" shelters
   * are excluded. Unknown does NOT mean not-allowed; check the
   * municipality. Omit/false applies no pet filter.
   */
  petAccompanied?: boolean;
  limit?: number;
  radiusKm?: number;
  /** Limit search to these prefecture names/codes (default: all, cached) */
  prefectures?: string[];
  /** Override data directory (tests) */
  dataDir?: string;
  /** Inject records directly (tests); bypasses bundled data */
  records?: ShelterRecord[];
  /** Inject pet-status overlay records directly (tests) */
  petStatusRecords?: PetStatusRecord[];
}

export function haversineKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371.0088;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

let cache: { dataDir: string; records: ShelterRecord[] } | null = null;

function loadAllRecords(
  dataDir: string,
  prefectures?: string[],
): Result<ShelterRecord[]> {
  const wanted = prefectures
    ? PREFECTURES.filter(
        (p) => prefectures.includes(p.name) || prefectures.includes(p.code),
      )
    : PREFECTURES;
  if (wanted.length === 0) {
    return err("invalid-input", `unknown prefecture(s): ${prefectures?.join(",")}`);
  }
  if (!prefectures && cache && cache.dataDir === dataDir) {
    return ok(cache.records, { name: "", url: dataDir, retrievedAt: "" });
  }
  const records: ShelterRecord[] = [];
  for (const pref of wanted) {
    const res = loadPrefectureRows(pref.code, dataDir);
    if (!res.ok) return res;
    for (const row of res.data.rows) {
      records.push({
        kind: row[0] === 0 ? "emergency" : "shelter",
        name: row[1],
        address: row[2],
        lat: row[3],
        lon: row[4],
        disasterTypes: disasterTypesFromMask(row[5]),
        prefecture: res.data.prefecture,
        municipality: row[6],
        commonId: row[7],
      });
    }
  }
  if (!prefectures) cache = { dataDir, records };
  return ok(records, { name: "", url: dataDir, retrievedAt: "" });
}

export function searchShelters(
  options: SearchSheltersOptions,
): Result<ShelterSearchData> {
  const { lat, lon } = options;
  if (
    !Number.isFinite(lat) || !Number.isFinite(lon) ||
    lat < -90 || lat > 90 || lon < -180 || lon > 180
  ) {
    return err("invalid-input", `invalid coordinates: lat=${lat} lon=${lon}`);
  }
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 1000);
  const dataDir = options.dataDir ?? getDataDir();

  const manifestRes = loadManifest(dataDir);
  if (!manifestRes.ok && !options.records) return manifestRes;
  const manifest = manifestRes.ok
    ? manifestRes.data
    : ({} as DataManifest);

  let records: ShelterRecord[];
  if (options.records) {
    records = options.records;
  } else {
    const loaded = loadAllRecords(dataDir, options.prefectures);
    if (!loaded.ok) {
      // e.g. unknown prefecture: still name the data source and its
      // retrieval date so the error is attributable, not bare.
      return loaded.source?.name
        ? loaded
        : {
            ...loaded,
            source: {
              name:
                manifest.source?.name ??
                "国土地理院 指定緊急避難場所・指定避難所データ",
              url: manifest.source?.publicPageUrl ?? dataDir,
              retrievedAt: new Date().toISOString(),
            },
          };
    }
    records = loaded.data;
  }

  const typeBit = options.disasterType
    ? DISASTER_TYPE_BIT[options.disasterType]
    : 0;

  // Pet overlay: injected records win; injected shelter records without
  // an overlay stay all-unknown; otherwise load the bundled overlay.
  // A malformed overlay fails the search instead of guessing statuses.
  let petRecords: PetStatusRecord[];
  if (options.petStatusRecords) {
    petRecords = options.petStatusRecords;
  } else if (options.records) {
    petRecords = [];
  } else {
    const petRes = loadPetStatus(dataDir);
    if (!petRes.ok) return petRes;
    petRecords = petRes.data.records;
  }

  const hits: ShelterHit[] = [];
  for (const r of records) {
    if (options.disasterType) {
      if (r.kind !== "emergency") continue;
      const mask = r.disasterTypes.reduce(
        (m, t) => m | DISASTER_TYPE_BIT[t],
        0,
      );
      if ((mask & typeBit) === 0) continue;
    }
    const distanceKm = haversineKm(lat, lon, r.lat, r.lon);
    if (options.radiusKm !== undefined && distanceKm > options.radiusKm) {
      continue;
    }
    const pet = petStatusForShelter(r, petRecords);
    if (options.petAccompanied && pet.status !== "allowed") continue;
    hits.push({ ...r, distanceKm, pet });
  }
  hits.sort((a, b) => a.distanceKm - b.distanceKm);

  return ok(
    {
      hits: hits.slice(0, limit),
      manifest,
      petCoverage: {
        records: petRecords.length,
        allowed: petRecords.filter((r) => r.status === "allowed").length,
        notAllowed: petRecords.filter((r) => r.status === "not-allowed").length,
      },
    },
    {
      name: manifest.source?.name ?? "国土地理院 指定緊急避難場所・指定避難所データ",
      url: manifest.source?.publicPageUrl ?? dataDir,
      retrievedAt: manifest.retrievedAt ?? "",
    },
  );
}
