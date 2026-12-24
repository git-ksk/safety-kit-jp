/**
 * Pure search logic for the safety-kit-jp offline PWA.
 *
 * Dependency-free and DOM-free so the same module runs in the browser
 * (app.js) and under `node --test` (test/pwa.test.mjs).
 *
 * Semantics intentionally match @safety-kit-jp/shelters:
 * - Distance is haversine with R = 6371.0088 km.
 * - A disaster-type filter returns only 指定緊急避難場所 (kind 0)
 *   designated for that type. 指定避難所 (kind 1) are not designated
 *   per disaster type, so they are excluded when a type is given —
 *   a generic shelter may not be safe for e.g. tsunami.
 * - Invalid coordinates / unknown disaster types fail closed (throw)
 *   instead of silently searching somewhere else.
 * - Pet-accompaniment status mirrors the @safety-kit-jp/data overlay
 *   semantics: only sourced "allowed" / "not-allowed" records exist;
 *   no match (or disagreeing matches) is "unknown", which must never
 *   be presented as not-allowed. The pet-only filter passes only
 *   sourced "allowed" hits.
 */

/**
 * Strict JSON parsing: JSON.parse keeps the LAST value of a
 * duplicated object key, so a second retrievedAt / rowFormatVersion
 * / status could conceal the first. Ambiguous documents fail
 * closed, mirroring parseJsonStrict in @safety-kit-jp/core (this
 * module is dependency-free, so the check is duplicated here and
 * in service-worker.js; keep the three in sync). Keys compare
 * after escape decoding; sibling objects may reuse a key.
 */
export function parseJsonStrict(text) {
  if (typeof text !== "string") throw new TypeError("JSON input must be a string");
  const value = JSON.parse(text);

  // Syntax is already checked by JSON.parse. Track object key sets and
  // array frames without recursion; a string before a colon is a key.
  const containers = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") containers.push(new Set());
    else if (ch === "[") containers.push(null);
    else if (ch === "}" || ch === "]") containers.pop();
    else if (ch === '"') {
      const start = i++;
      while (text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      const keys = containers[containers.length - 1];
      if (!keys) continue;
      let next = i + 1;
      while (next < text.length && " \t\r\n".includes(text[next])) next++;
      if (text[next] !== ":") continue;
      const key = JSON.parse(text.slice(start, i + 1));
      // Never echo keys from upstream content.
      if (keys.has(key)) throw new SyntaxError("duplicate JSON object key");
      keys.add(key);
      i = next;
    }
  }
  return value;
}

/** JIS prefecture codes 01..47, same order as @safety-kit-jp/data. */
export const PREFECTURES = [
  "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県",
  "茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県",
  "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県",
  "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県",
  "奈良県", "和歌山県", "鳥取県", "島根県", "岡山県", "広島県", "山口県",
  "徳島県", "香川県", "愛媛県", "高知県", "福岡県", "佐賀県", "長崎県",
  "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
].map((name, i) => ({ code: String(i + 1).padStart(2, "0"), name }));

/**
 * Disaster types in bundled-mask bit order. This order must match
 * `disasterMaskOrder` in the data manifest and DISASTER_TYPES in
 * @safety-kit-jp/core; the build script verifies it against the manifest.
 */
export const DISASTER_TYPES = [
  { id: "flood", label: "洪水", bit: 1 << 0 },
  { id: "landslide", label: "崖崩れ・土石流・地滑り", bit: 1 << 1 },
  { id: "storm-surge", label: "高潮", bit: 1 << 2 },
  { id: "earthquake", label: "地震", bit: 1 << 3 },
  { id: "tsunami", label: "津波", bit: 1 << 4 },
  { id: "fire", label: "大規模な火事", bit: 1 << 5 },
  { id: "inland-flood", label: "内水氾濫", bit: 1 << 6 },
  { id: "volcano", label: "火山現象", bit: 1 << 7 },
];

export function disasterTypesFromMask(mask) {
  return DISASTER_TYPES.filter((t) => (mask & t.bit) !== 0);
}

export function isValidCoordinates(lat, lon) {
  return (
    typeof lat === "number" && typeof lon === "number" &&
    Number.isFinite(lat) && Number.isFinite(lon) &&
    lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
  );
}

/**
 * Parse manual lat/lon text input. Empty strings are invalid
 * (Number("") === 0 would silently search the Gulf of Guinea).
 * Returns { lat, lon } or null.
 */
export function parseCoordinateInput(latText, lonText) {
  if (typeof latText !== "string" || typeof lonText !== "string") return null;
  const latTrimmed = latText.trim();
  const lonTrimmed = lonText.trim();
  if (latTrimmed === "" || lonTrimmed === "") return null;
  const lat = Number(latTrimmed);
  const lon = Number(lonTrimmed);
  return isValidCoordinates(lat, lon) ? { lat, lon } : null;
}

/** Haversine distance in km, same formula/constant as @safety-kit-jp/shelters. */
export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371.0088;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Designation conditions （備考・受入対象者・その他市町村長が必要と
 * 認める事項） of one designation, mirroring the core contract
 * (ShelterConditions in @safety-kit-jp/core). Four states are never
 * collapsed: "stated" (verbatim source text, shown uninterpreted),
 * "not-stated" (the source field exists but is blank: 記載なし),
 * "not-applicable" (the official schema has no such column for this
 * kind: 受入対象者・その他事項 are 指定避難所-only), and
 * "not-collected" (this dataset generation carried no condition
 * columns: 未収録, unknown). None of them means "no condition",
 * "anyone may enter" or "currently open".
 */
function conditionFieldFromColumn(value) {
  if (value === null) return { status: "not-applicable" };
  if (value.trim().length === 0) return { status: "not-stated" };
  // Verbatim: never trim, interpret or widen the stated text.
  return { status: "stated", text: value };
}

function notCollectedConditions(kind) {
  const shelterOnly =
    kind === "shelter"
      ? { status: "not-collected" }
      : { status: "not-applicable" };
  return {
    remarks: { status: "not-collected" },
    acceptedPersons: { ...shelterOnly },
    mayorNotes: { ...shelterOnly },
  };
}

function isConditionField(value, allowNotApplicable) {
  if (typeof value !== "object" || value === null) return false;
  switch (value.status) {
    case "stated":
      return typeof value.text === "string" && value.text.trim().length > 0;
    case "not-stated":
    case "not-collected":
      return value.text === undefined;
    case "not-applicable":
      return allowNotApplicable && value.text === undefined;
    default:
      return false;
  }
}

/**
 * The conditions to present for a record: its own when structurally
 * valid for its kind, otherwise the not-collected form. Absence
 * (legacy rows, an older cached logic module) and malformed shapes
 * both resolve to 未収録 (unknown), never to 記載なし.
 */
function resolveConditions(record) {
  const kind = record?.kind === "shelter" ? "shelter" : "emergency";
  const c = record?.conditions;
  const shelter = kind === "shelter";
  if (
    typeof c === "object" && c !== null &&
    isConditionField(c.remarks, false) &&
    isConditionField(c.acceptedPersons, !shelter) &&
    isConditionField(c.mayorNotes, !shelter) &&
    (shelter
      ? c.acceptedPersons.status !== "not-applicable" &&
        c.mayorNotes.status !== "not-applicable"
      : c.acceptedPersons.status === "not-applicable" &&
        c.mayorNotes.status === "not-applicable")
  ) {
    return c;
  }
  return notCollectedConditions(kind);
}

/**
 * One-line designation-condition label for a search/browse hit, shown
 * on the hit itself so a floor restriction （津波時3階以上） or an
 * acceptance limit is visible without opening any detail. Wording
 * matches the CLI: stated text verbatim (plain text only), blank
 * fields 記載なし, fields this data generation did not carry
 * 未収録（このデータ版では条件欄を収録していません）;
 * not-applicable fields are omitted. With { statedOnly: true } only
 * stated fields are returned ("" when none), for compact summaries
 * that must not hide a stated condition of the nearest designation.
 */
export function designationConditionsLabel(record, options) {
  const conditions = resolveConditions(record);
  const fields = [
    ["備考", conditions.remarks],
    ["受入対象者", conditions.acceptedPersons],
    ["その他市町村長が必要と認める事項", conditions.mayorNotes],
  ];
  const parts = fields
    .filter(([, f]) =>
      options?.statedOnly
        ? f.status === "stated"
        : f.status !== "not-applicable",
    )
    .map(([label, f]) =>
      f.status === "stated"
        ? `${label}: ${f.text}`
        : f.status === "not-stated"
          ? `${label}: 記載なし`
          : `${label}: 未収録（このデータ版では条件欄を収録していません）`,
    );
  return parts.join("／");
}

/**
 * Compact condition summary for a facility group heading: every
 * stated condition of every designation in the group, not only the
 * nearest one's. A group must never be represented by its nearest
 * designation alone — another designation in the same search may
 * carry a floor restriction or an acceptance limit （要配慮者） that
 * the nearest does not, and hiding it behind the detail toggle
 * would read as if the facility had no such condition. Identical
 * field+text pairs are shown once with the number of designations
 * carrying them; the summary never claims a condition applies to
 * the whole facility (the per-designation detail binds each text
 * to its designation). Designations whose condition columns were
 * not collected are counted as unknown, never silently dropped.
 * Returns "" only when every designation's applicable fields are
 * blank （記載なし, shown in the detail) or not-applicable.
 */
export function groupConditionsSummaryLabel(members) {
  if (!Array.isArray(members) || members.length === 0) return "";
  const stated = new Map();
  let notCollected = 0;
  for (const member of members) {
    const conditions = resolveConditions(member);
    const fields = [
      ["備考", conditions.remarks],
      ["受入対象者", conditions.acceptedPersons],
      ["その他市町村長が必要と認める事項", conditions.mayorNotes],
    ];
    let memberNotCollected = false;
    for (const [label, field] of fields) {
      if (field.status === "stated") {
        const key = `${label}\0${field.text}`;
        const entry = stated.get(key) ?? { label, text: field.text, count: 0 };
        entry.count += 1;
        stated.set(key, entry);
      } else if (field.status === "not-collected") {
        memberNotCollected = true;
      }
    }
    if (memberNotCollected) notCollected += 1;
  }
  const parts = [...stated.values()].map(
    ({ label, text, count }) =>
      `${label}: ${text}` + (count > 1 ? `（${count}件の指定）` : ""),
  );
  if (notCollected > 0) {
    parts.push(`条件欄未収録の指定 ${notCollected}件（条件は不明）`);
  }
  return parts.join("／");
}

/**
 * Parse one bundled row, versioned by length (first 8 columns keep
 * their legacy meaning in every version):
 *   v1 (8):  [kind(0=指定緊急避難場所,1=指定避難所), name, address,
 *             lat, lon, disasterMask, municipality, commonId]
 *   v2 (11): v1 + [remarks, acceptedPersons, mayorNotes] verbatim;
 *             "" is a blank source field （記載なし） and null is
 *             not-applicable (emergency rows carry null for the two
 *             指定避難所-only columns; shelter rows carry strings).
 * A v1 record's conditions are not-collected （未収録）, never
 * 記載なし. Returns a record, or null for a malformed row (counted
 * as skipped by parsePrefectureData so the UI can disclose it
 * instead of hiding it); a row whose condition columns contradict
 * its kind is malformed, because reading it could hide an
 * acceptance limit.
 */
export function parseRow(row, prefecture) {
  if (!Array.isArray(row) || (row.length !== 8 && row.length !== 11)) {
    return null;
  }
  const [kind, name, address, lat, lon, mask, municipality, commonId] = row;
  if (kind !== 0 && kind !== 1) return null;
  // Control characters other than tab/LF/CR never appear in the
  // official data; a crafted bundle row carrying a raw ESC is
  // malformed and skipped like any other bad row (Q-09 slice 54).
  if (row.some(hasDisallowedTextControl)) {
    return null;
  }
  if (typeof name !== "string" || name === "") return null;
  if (typeof address !== "string") return null;
  if (!isValidCoordinates(lat, lon)) return null;
  if (!Number.isInteger(mask) || mask < 0 || mask > 0xff || (kind === 1 && mask !== 0)) return null;
  const kindName = kind === 0 ? "emergency" : "shelter";
  let conditions;
  if (row.length === 8) {
    conditions = notCollectedConditions(kindName);
  } else {
    const [remarks, acceptedPersons, mayorNotes] = row.slice(8);
    const conditionOk =
      typeof remarks === "string" &&
      (kind === 0
        ? acceptedPersons === null && mayorNotes === null
        : typeof acceptedPersons === "string" &&
          typeof mayorNotes === "string");
    if (!conditionOk) return null;
    conditions = {
      remarks: conditionFieldFromColumn(remarks),
      acceptedPersons: conditionFieldFromColumn(acceptedPersons),
      mayorNotes: conditionFieldFromColumn(mayorNotes),
    };
  }
  return {
    kind: kindName,
    kindLabel: kind === 0 ? "指定緊急避難場所" : "指定避難所",
    name,
    address,
    lat,
    lon,
    disasterMask: mask,
    disasterTypes: disasterTypesFromMask(mask),
    prefecture: typeof prefecture === "string" ? prefecture : "",
    municipality: typeof municipality === "string" ? municipality : "",
    commonId: typeof commonId === "string" ? commonId : "",
    conditions,
  };
}

/**
 * Parse a per-prefecture data file ({ prefecture, code, rows }).
 * Structural defects throw (fail-closed: never present a broken file as
 * "no shelters nearby"); individually malformed rows are skipped and
 * counted so the caller can disclose the count.
 */
export function parsePrefectureData(parsed) {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("避難所データの形式が不正です（オブジェクトではありません）");
  }
  if (typeof parsed.prefecture !== "string" || parsed.prefecture === "") {
    throw new Error("避難所データの形式が不正です（都道府県名がありません）");
  }
  if (!Array.isArray(parsed.rows)) {
    throw new Error("避難所データの形式が不正です（rows が配列ではありません）");
  }
  // One prefecture file is one data generation: mixing v1 (no
  // condition columns) and v2 rows, or rows that contradict a
  // declared rowFormatVersion, means a partial update mixed
  // generations. Reading that as-is could present 未収録 conditions
  // as 記載なし or drop stated ones, so fail closed (the caller
  // keeps the saved copy) instead of skipping rows silently.
  const rowVersions = new Set(
    parsed.rows
      .filter((row) => Array.isArray(row) && (row.length === 8 || row.length === 11))
      .map((row) => (row.length === 11 ? 2 : 1)),
  );
  if (rowVersions.size > 1) {
    throw new Error(
      "避難所データの形式が不正です（行形式の版が混在しています。保存済みデータは置き換えません）",
    );
  }
  const rowFormatVersion = rowVersions.size === 1 ? [...rowVersions][0] : null;
  if (
    Object.hasOwn(parsed, "rowFormatVersion") &&
    parsed.rowFormatVersion !== rowFormatVersion
  ) {
    throw new Error(
      "避難所データの形式が不正です（rowFormatVersion が行と一致しません。保存済みデータは置き換えません）",
    );
  }
  const records = [];
  let skipped = 0;
  for (const row of parsed.rows) {
    const record = parseRow(row, parsed.prefecture);
    if (record) records.push(record);
    else skipped += 1;
  }
  if (records.length === 0) {
    // Every prefecture has designated shelters, so an empty (or
    // all-malformed) file is corrupt, not "no shelters". Throwing here
    // keeps callers from replacing the good on-device copy with an
    // empty dataset that silently returns zero hits offline.
    throw new Error(
      "避難所データが空です（件数0のため破損と判断し、保存済みデータは置き換えません）",
    );
  }
  // Generation date of THIS file (embedded by the data update /
  // PWA build). Freshness must be judged from the data actually
  // searched, never from a separately cached manifest. Absent or
  // invalid -> null (unknown, never fresh).
  const retrievedAt =
    typeof parsed.retrievedAt === "string" &&
    !Number.isNaN(Date.parse(parsed.retrievedAt))
      ? parsed.retrievedAt
      : null;
  return {
    prefecture: parsed.prefecture,
    code: parsed.code,
    records,
    skipped,
    retrievedAt,
    rowFormatVersion,
  };
}

// The GSI common ID includes an address-level code, not a building ID:
// https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/pdf/kyotsu_ID.pdf
// Use it only together with names, addresses and distance, never to merge
// unrelated facilities that happen to share an address.
const schoolName = /(?:小学校|中学校|高等学校|高校|中等教育学校|義務教育学校|特別支援学校)$/u;
const legacySchoolPart = /^\s+(?:校舎|体育館)(?:\s*[0-9]+(?:-[0-9]+)?)?(?:\s*\([※\s]*[0-9]+階以上\))?(?:\s*\(※洪水は(?:計画|最大)規模\))?$/u;
const facilityPart = /^\s*(?:\(\s*)?(?:体育館(?:等)?|屋内運動場|校舎|校庭|運動場|グラウンド|グランド|駐車場|屋上|[0-9]+階(?:以上|以下|~[0-9]+階)?)(?:\s*[0-9]+(?:-[0-9]+)?)?\s*(?:\))?(?:\s*\([※\s]*[0-9]+階(?:以上|以下)\))?(?:\s*\(※洪水は(?:計画|最大)規模\))?$/u;
const facilityText = (value) => value.normalize("NFKC").trim().replace(/\s+/gu, " ");
const unseparatedPart = /^(?:体育館|屋内運動場|校庭|運動場|グラウンド|グランド|駐車場|屋上)$/u;
function officialSite(row) {
  // A–E final sequence values are also observed in the bundled GSI rows.
  const id = /^(E[0-9]{10})(11|12|20)[0-9A-E]$/u.exec(row.commonId ?? "");
  if (!id || (row.kind === "emergency" ? id[2] !== "20" : id[2] === "20")) return null;
  return id[1];
}
function balancedFacilityNote(value) {
  let depth = 0;
  for (const c of value) {
    if (c === "(") depth++;
    if (c === ")" && --depth < 0) return false;
  }
  return depth === 0;
}
function withinAll(rows, maxKm) {
  return rows.every((a, i) => rows.slice(i + 1).every((b) =>
    haversineKm(a.lat, a.lon, b.lat, b.lon) <= maxKm));
}
function cannotShareCode(rows, selfAnnotated = new Set()) {
  // A self-annotated row's GSI code was minted for the annotated address
  // string, so it cannot corroborate or refute sharing the base address;
  // the annotation itself (below) is the evidence for those rows.
  return new Set(
    rows.filter((row) => !selfAnnotated.has(row)).map(officialSite).filter(Boolean),
  ).size > 1;
}

// Some bundled rows repeat the facility's own name as a parenthetical
// annotation at the end of a specific street address, e.g.
// "…綱島東3-1-30(横浜市立綱島東小学校 校舎5(2階以上))" (the closing
// parenthesis is sometimes missing in the source). That is the same
// school building designation at the same numbered address, not a
// different facility, so grouping may use the base address. Narrow on
// purpose: the base must end in a digit (a coarse locality such as
// "串本町串本(…)" is not a specific address), the annotation must be
// exactly this row's own name (ignoring a flood-scale note), and it
// must be a school building part. Anything else keeps its literal
// address and stays separate unless the existing rules corroborate it.
function selfAnnotatedSchoolAddress(name, address) {
  const open = address.indexOf("(");
  if (open < 0) return null;
  const base = address.slice(0, open);
  if (!/[0-9]$/u.test(base)) return null;
  const annotation = address.slice(open + 1);
  const bareName = name.replace(/\(※洪水は(?:計画|最大)規模\)$/u, "");
  if (annotation !== bareName && annotation !== `${bareName})`) return null;
  const part = /^(.+?)\s+((?:校舎|体育館).*)$/u.exec(bareName);
  if (!part || !schoolName.test(part[1]) || !legacySchoolPart.test(` ${part[2]}`)) {
    return null;
  }
  return base;
}

function facilityAnchors(records) {
  const places = new Map();
  const anchors = new Map();
  const selfAnnotated = new Set();
  for (const row of records) {
    if (!isValidCoordinates(row.lat, row.lon)) continue;
    const name = facilityText(row.name), city = facilityText(row.municipality);
    const address = facilityText(row.address), prefecture = facilityText(row.prefecture);
    if (!name || !address || !city || !prefecture || /\uFFFD/u.test(name + city + address)) continue;
    const annotatedBase = selfAnnotatedSchoolAddress(name, address);
    if (annotatedBase) selfAnnotated.add(row);
    const key = JSON.stringify([prefecture, city, annotatedBase ?? address]);
    if (!places.has(key)) places.set(key, new Map());
    const names = places.get(key);
    if (!names.has(name)) names.set(name, []);
    names.get(name).push(row);
  }
  for (const names of places.values()) {
    // Fail open as individual results (not missing listings) for unusually
    // large address buckets, so the pairwise checks cannot stall search.
    const bucketSize = [...names.values()].reduce((total, rows) => total + rows.length, 0);
    if (bucketSize < 2 || bucketSize > 128) continue;
    const exact = new Map();
    for (const [name, rows] of names) {
      if (!withinAll(rows, 0.1) || cannotShareCode(rows, selfAnnotated)) continue;
      // Exact name/address plus distance for the whole group; never extend a
      // group through a nearby intermediate point. Prefer the shelter label.
      const anchor = rows.find((row) => row.kind === "shelter") ?? rows[0];
      exact.set(name, { anchor, rows });
      for (const row of rows) anchors.set(row, anchor);
    }
    const candidates = new Map();
    for (const [name, group] of exact) {
      const parents = [];
      for (const [base, parent] of exact) {
        if (name === base || !name.startsWith(base)) continue;
        const suffix = name.slice(base.length);
        const hasSeparator = /^(?:\s|\()/u.test(suffix);
        if (hasSeparator) {
          if (!balancedFacilityNote(suffix) || (!facilityPart.test(suffix) && !legacySchoolPart.test(suffix))) continue;
        } else if (!unseparatedPart.test(suffix)) continue;
        if (parent.rows.filter((row) => row.kind === "shelter").length > 1) continue;
        const related = [...parent.rows, ...group.rows];
        if (cannotShareCode(related, selfAnnotated)) continue;
        const legacy = schoolName.test(base) && parent.anchor.kind === "shelter" && legacySchoolPart.test(suffix);
        const confirmedCampus = schoolName.test(base) && parent.anchor.kind === "shelter";
        const code = officialSite(parent.anchor);
        const verified = code && related.every((row) => officialSite(row) === code);
        const maxKm = hasSeparator && (legacy || (confirmedCampus && verified)) ? 0.35 : 0.1;
        if ((verified || (hasSeparator && confirmedCampus)) && withinAll(related, maxKm)) {
          parents.push({ base, parent, maxKm, confirmedCampus });
        }
      }
      // A corroborated bare school campus is a better display parent than
      // an intermediate building name; two possible campuses remain separate.
      const campuses = parents.filter((item) => item.confirmedCampus);
      const eligible = campuses.length ? campuses : parents;
      if (eligible.length === 1) candidates.set(name, eligible[0]);
    }
    const children = new Map();
    for (const [name, proposal] of candidates) {
      // No transitive joins through a sub-facility. Ambiguous parentage stays
      // separate even if it happens to share a GSI address code.
      if (candidates.has(proposal.base)) continue;
      const list = children.get(proposal.base) ?? [];
      list.push({ rows: exact.get(name).rows, maxKm: proposal.maxKm });
      children.set(proposal.base, list);
    }
    for (const [base, parts] of children) {
      const parent = exact.get(base);
      const rows = parent.rows.concat(parts.flatMap((part) => part.rows));
      if (!withinAll(rows, Math.min(...parts.map((part) => part.maxKm))) || cannotShareCode(rows, selfAnnotated)) continue;
      for (const row of rows) anchors.set(row, parent.anchor);
    }
  }
  return anchors;
}

function disasterTypeBit(disasterType) {
  if (disasterType === undefined || disasterType === null || disasterType === "") return 0;
  const type = DISASTER_TYPES.find((t) => t.id === disasterType);
  if (!type) throw new Error(`不明な災害種別です: ${disasterType}`);
  return type.bit;
}

function validatePetFilter(petAccompanied, petRecords) {
  if (petAccompanied !== undefined && typeof petAccompanied !== "boolean") {
    throw new Error(`ペット同行フィルタ指定が不正です: ${petAccompanied}`);
  }
  if (
    petRecords !== undefined && petRecords !== null &&
    !Array.isArray(petRecords)
  ) {
    throw new Error("ペット同行データの形式が不正です（配列ではありません）");
  }
  if (petAccompanied && !Array.isArray(petRecords)) {
    // Filtering on data we do not have would either hide every shelter
    // or (worse) pass unfiltered ones off as pet-allowed. Fail closed.
    throw new Error(
      "ペット同行データを取得できていないため「ペット同行可のみ」で絞り込めません。オンラインで再読み込みするか、絞り込みを外して検索してください（不明は不可ではありません）",
    );
  }
}

// Index the overlay once (commonId and name) instead of scanning
// every pet record for every shelter row; candidates are exactly
// the records petStatusForShelter could match or be poisoned by,
// so semantics (incl. contradiction -> unknown) are unchanged.
function petCandidateIndex(petRecords) {
  const petByCommonId = new Map();
  const petByName = new Map();
  if (Array.isArray(petRecords)) {
    for (const rec of petRecords) {
      if (typeof rec !== "object" || rec === null) continue;
      if (typeof rec.commonId === "string" && rec.commonId) {
        const bucket = petByCommonId.get(rec.commonId) ?? [];
        bucket.push(rec);
        petByCommonId.set(rec.commonId, bucket);
      }
      if (typeof rec.name === "string") {
        const bucket = petByName.get(rec.name) ?? [];
        bucket.push(rec);
        petByName.set(rec.name, bucket);
      }
    }
  }
  return (record) => {
    const byId = record.commonId ? petByCommonId.get(record.commonId) : undefined;
    const byName = petByName.get(record.name);
    if (!byId) return byName ?? [];
    if (!byName) return byId;
    return [...new Set([...byId, ...byName])];
  };
}

function petStatusForRecord(record, petRecords, petCandidates, disasterType) {
  return Array.isArray(petRecords)
    ? {
        ...petStatusForShelter(record, petCandidates(record), {
          disasterType: disasterType || undefined,
        }),
        dataAvailable: true,
      }
    : { status: "unknown", dataAvailable: false };
}

const browseText = (value) =>
  String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

// Administrative names cross-checked against GSI on 2026-12-16:
// https://maps.gsi.go.jp/js/muni.js (names only, no runtime request).
const wardCities = new Map([
  ["札幌市", ["北海道", "中央区 厚別区 手稲区 清田区 白石区 豊平区 北区 南区 東区 西区".split(" ")]],
  ["仙台市", ["宮城県", "宮城野区 太白区 若林区 青葉区 泉区".split(" ")]],
  ["さいたま市", ["埼玉県", "中央区 大宮区 岩槻区 浦和区 見沼区 北区 南区 桜区 緑区 西区".split(" ")]],
  ["千葉市", ["千葉県", "花見川区 中央区 稲毛区 美浜区 若葉区 緑区".split(" ")]],
  ["横浜市", ["神奈川県", "保土ケ谷区 神奈川区 戸塚区 港北区 港南区 瀬谷区 磯子区 都筑区 金沢区 青葉区 鶴見区 中区 南区 旭区 栄区 泉区 緑区 西区".split(" ")]],
  ["川崎市", ["神奈川県", "中原区 多摩区 宮前区 川崎区 高津区 麻生区 幸区".split(" ")]],
  ["相模原市", ["神奈川県", "中央区 南区 緑区".split(" ")]],
  ["新潟市", ["新潟県", "中央区 江南区 秋葉区 西蒲区 北区 南区 東区 西区".split(" ")]],
  ["静岡市", ["静岡県", "清水区 駿河区 葵区".split(" ")]],
  ["浜松市", ["静岡県", "中央区 天竜区 浜名区".split(" ")]],
  ["名古屋市", ["愛知県", "中川区 中村区 千種区 名東区 天白区 守山区 昭和区 熱田区 瑞穂区 中区 北区 南区 東区 港区 緑区 西区".split(" ")]],
  ["京都市", ["京都府", "上京区 下京区 中京区 伏見区 右京区 山科区 左京区 東山区 西京区 北区 南区".split(" ")]],
  ["大阪市", ["大阪府", "住之江区 天王寺区 東住吉区 東淀川区 西淀川区 阿倍野区 中央区 住吉区 城東区 大正区 平野区 東成区 此花区 浪速区 淀川区 生野区 福島区 西成区 都島区 鶴見区 北区 旭区 港区 西区".split(" ")]],
  ["堺市", ["大阪府", "美原区 中区 北区 南区 堺区 東区 西区".split(" ")]],
  ["神戸市", ["兵庫県", "中央区 兵庫区 垂水区 東灘区 長田区 須磨区 北区 灘区 西区".split(" ")]],
  ["岡山市", ["岡山県", "中区 北区 南区 東区".split(" ")]],
  ["広島市", ["広島県", "安佐北区 安佐南区 佐伯区 安芸区 中区 南区 東区 西区".split(" ")]],
  ["北九州市", ["福岡県", "八幡東区 八幡西区 小倉北区 小倉南区 戸畑区 若松区 門司区".split(" ")]],
  ["福岡市", ["福岡県", "中央区 博多区 城南区 早良区 南区 東区 西区".split(" ")]],
  ["熊本市", ["熊本県", "中央区 北区 南区 東区 西区".split(" ")]],
]);
const tokyoWards = new Set("千代田区 中央区 港区 新宿区 文京区 台東区 墨田区 江東区 品川区 目黒区 大田区 世田谷区 渋谷区 中野区 杉並区 豊島区 北区 荒川区 板橋区 練馬区 足立区 葛飾区 江戸川区".split(" "));

function browseLocality(record) {
  const address = browseText(record.address);
  const prefecture = browseText(record.prefecture);
  const city = browseText(record.municipality);
  const explicitPrefecture = !!prefecture && address.startsWith(prefecture);
  const rest = explicitPrefecture ? address.slice(prefecture.length) : address;
  if (prefecture === "東京都") {
    const ward = explicitPrefecture
      ? [...tokyoWards].find((w) => rest.startsWith(w))
      : tokyoWards.has(city) && rest.startsWith(city) ? city : null;
    return ward ? { ward, full: prefecture + ward } : null;
  }
  // A jurisdiction can designate a facility located in a different city.
  // When the address gives the matching prefecture explicitly, use its
  // confirmed city prefix instead of the designation owner. Otherwise
  // require the address prefix and owner to corroborate each other.
  const physicalCity = explicitPrefecture
    ? [...wardCities].find(([name, [pref]]) => pref === prefecture && rest.startsWith(name))?.[0]
    : city;
  const entry = wardCities.get(physicalCity);
  if (!entry || entry[0] !== prefecture || !rest.startsWith(physicalCity)) return null;
  const ward = entry[1].find((w) => rest.slice(physicalCity.length).startsWith(w));
  return ward ? { ward, full: physicalCity + ward } : null;
}

const wardPrefixes = [...wardCities.keys(), "東京都"];
function isWardTerm(term) {
  const prefix = wardPrefixes.find((city) => term.startsWith(city));
  const bare = prefix ? term.slice(prefix.length) : term;
  return /^[\p{Script=Han}々ヶケぁ-んァ-ン]{1,8}区$/u.test(bare) && !bare.endsWith("地区");
}

const prefectureNames = PREFECTURES.map((p) => p.name);
const knownWards = new Set([
  ...[...wardCities.values()].flatMap(([, wards]) => wards),
  ...tokyoWards,
]);
// A query ending in a facility word is a facility-name search, never
// an address whose town part may be dropped: 横浜市港北区綱島東小学校
// must not broaden to the whole ward.
const facilitySuffix =
  /(小学校|中学校|高等学校|義務教育学校|学校|病院|診療所|公会堂|公民館|センター|会館|体育館|図書館|保育園|幼稚園|市役所|区役所|役場|庁舎|公園|緑地|広場|避難所|大学|大学校|専門学校|集会所|神社|寺|駅|球場|競技場|グラウンド|プラザ|ホール)$/u;

/**
 * Parse one browse token that may be a postal-code/address string
 * （都道府県＋市区町村＋区＋町名まで, as the postal-assist candidate
 * fills the address field). Only the prefecture/municipality/ward
 * part is a browse key; the town/block suffix is dropped and
 * reported via townIgnored so the caller can disclose that the list
 * is NOT narrowed to that town. A prefecture prefix is a constraint,
 * never silently ignored: 神奈川県札幌市中央区… matches nothing in
 * Hokkaido data. A ward that does not belong to the named city
 * （横浜市中央区…) is refused rather than broadened to the city.
 */
function parseBrowseTerm(text, knownFacility, knownAddress) {
  const prefecture = prefectureNames.find((name) => text.startsWith(name));
  const rest = prefecture ? text.slice(prefecture.length) : text;
  const base = prefecture ? { prefecture } : {};
  if (!rest) return { text, ward: false, ...base };
  if ((!isWardTerm(rest) && knownFacility(rest, prefecture)) ||
    (facilitySuffix.test(rest) && !knownAddress(rest, prefecture))) {
    return { text: rest, ward: false, address: false, ...base };
  }
  // Ward city + ward (+ town): 札幌市中央区大通東 / 横浜市港北区綱島東.
  for (const [city, [, wards]] of wardCities) {
    if (!rest.startsWith(city)) continue;
    const afterCity = rest.slice(city.length);
    const ward = wards.find((w) => afterCity.startsWith(w));
    if (ward) {
      return {
        text: city + ward, ward: true,
        townIgnored: afterCity.length > ward.length, ...base,
      };
    }
    // City followed by another city's ward (or a ward-like name
    // that is not this city's ward): refuse, do not broaden.
    if (
      [...knownWards].some((w) => afterCity.startsWith(w)) ||
      /^[\p{Script=Han}々ヶケぁ-んァ-ン]{1,8}区/u.test(afterCity)
    ) {
      return { text, ward: false, address: false };
    }
    if (afterCity) return { text: rest, ward: false, address: false, ...base };
    break;
  }
  // Tokyo special ward (+ town): 東京都千代田区丸の内 (prefecture
  // already stripped) or 千代田区丸の内 with the prefecture given.
  if (prefecture === "東京都") {
    const ward = [...tokyoWards].find((w) => rest.startsWith(w));
    if (ward) {
      return {
        text: "東京都" + ward, ward: true,
        townIgnored: rest.length > ward.length, ...base,
      };
    }
  }
  // Bare known ward + town: 港北区綱島東. Records are one prefecture,
  // so this keeps the bare-ward semantics （港北区 alone).
  const bareWard = [...knownWards]
    .filter((w) => rest.startsWith(w) && rest.length > w.length)
    .sort((a, b) => b.length - a.length)[0];
  if (bareWard) {
    return { text: bareWard, ward: true, townIgnored: true, ...base };
  }
  // Municipality (+ town), e.g. 北海道夕張市南部青葉町: the exact
  // municipality prefix is checked against each record at match
  // time; the town suffix is never a key.
  return { text: rest, ward: isWardTerm(rest), address: true, ...base };
}

function browseTerms(query, options, records) {
  // Old app.js cannot disclose that a town address is broadened.
  // Require the caller to opt in to that display contract.
  const addressAssist = options.addressAssist === true;
  // v42 UI opts in to town disclosure, but cannot disclose county omission.
  const countyAssist = addressAssist && options.countyAssist === true;
  const knownFacility = (needle, prefecture) =>
    !!needle && records.some((record) =>
      (!prefecture || browseText(record.prefecture) === prefecture) &&
      browseText(record.name).includes(needle));
  // Some real towns end with a facility word (e.g. 四天王寺).
  // Only override that safeguard if a bundled physical address
  // corroborates the full query at an address-number boundary.
  const knownAddress = (needle, prefecture) =>
    records.some((record) => {
      const pref = browseText(record.prefecture);
      if (prefecture && prefecture !== pref) return false;
      const address = browseText(record.address);
      const rest = pref && address.startsWith(pref) ? address.slice(pref.length) : address;
      return rest.startsWith(needle) && /^(?:[0-9]|$)/u.test(rest.slice(needle.length));
    });
  const tokens = query.trim().split(/\s+/u).map(browseText).filter(Boolean);
  const municipalities = new Set(
    records.map((record) => browseText(record.municipality)).filter(Boolean),
  );
  const blockNumber = /^[0-9]+(?:(?:丁目|番地|番|号|-)[0-9]+)*(?:丁目|番地|番|号|-)?$/u;
  // County form: postal/address strings name a town or village
  // with its county (青森県上北郡横浜町…), but the bundled
  // municipality is the town alone (横浜町) and most bundled
  // addresses omit the county, so the county cannot be a browse
  // key. It is dropped only when what follows is exactly a known
  // town/village municipality of the loaded prefecture (never a
  // city: 郡山市・蒲郡市 are cities, not county+town), the
  // remainder is not a facility name, and no bundled address of
  // that municipality corroborates a DIFFERENT county (a wrong
  // county that the data can refute stays fail-closed; where the
  // data carries no county, the form alone is accepted, as with
  // the unspaced town suffix). townIgnored discloses that the
  // county is part of the unused address part and the list is
  // municipality-wide.
  const countyName = /^[\p{Script=Han}々ヶケぁ-んァ-ン]{1,6}郡$/u;
  const cities = [...new Set([...wardCities.keys(), ...municipalities])]
    .filter((municipality) => municipality.endsWith("市"));
  const isCountyName = (value) =>
    countyName.test(value) && !cities.some((city) => value.startsWith(city));
  const observedCounty = (address, municipality) => {
    if (address.startsWith(municipality)) return null;
    const start = address.indexOf(municipality, 1);
    const county = start > 0 ? address.slice(0, start) : "";
    return countyName.test(county) ? county : null;
  };
  const townMunicipalities = [...municipalities]
    .filter((m) => /(町|村)$/u.test(m))
    .sort((a, b) => b.length - a.length);
  const countyTerm = (text, prefectureConstraint) => {
    if (!countyAssist) return null;
    const prefecture = prefectureNames.find((name) => text.startsWith(name));
    const rest = prefecture ? text.slice(prefecture.length) : text;
    if (prefecture && prefectureConstraint && prefecture !== prefectureConstraint) {
      return { impossible: true };
    }
    const effectivePrefecture = prefectureConstraint ?? prefecture;
    for (const municipality of townMunicipalities) {
      const at = rest.indexOf(municipality);
      if (at <= 0) continue;
      const county = rest.slice(0, at);
      if (!isCountyName(county)) continue;
      const suffix = rest.slice(at + municipality.length);
      // 町立… is a facility name, never an address broadening.
      if (suffix.startsWith("立")) return null;
      if (knownFacility(rest, effectivePrefecture) ||
        (suffix && records.some((record) =>
          browseText(record.municipality) === municipality &&
          (!effectivePrefecture || browseText(record.prefecture) === effectivePrefecture) &&
          (browseText(record.name) === suffix ||
            browseText(record.name).includes(municipality + suffix))))) return null;
      if (facilitySuffix.test(rest) && !knownAddress(rest, effectivePrefecture)) {
        return null;
      }
      let corroborated = false;
      let contradicted = false;
      for (const record of records) {
        if (browseText(record.municipality) !== municipality) continue;
        const recordPrefecture = browseText(record.prefecture);
        if (effectivePrefecture && recordPrefecture !== effectivePrefecture) continue;
        const address = browseText(record.address);
        const addressRest = recordPrefecture && address.startsWith(recordPrefecture)
          ? address.slice(recordPrefecture.length)
          : address;
        const other = observedCounty(addressRest, municipality);
        if (other === county) corroborated = true;
        else if (other) contradicted = true;
      }
      if (contradicted && !corroborated) return null;
      return {
        text: municipality + suffix,
        ward: false,
        address: suffix.length > 0,
        // Distinct from townIgnored so a following spaced town
        // token still needs corroboration in consumeSpacedTown;
        // both disclose through townPartIgnored.
        countyIgnored: true,
        countyMunicipality: municipality,
        county,
        townIgnored: suffix.length > 0,
        ...(effectivePrefecture ? { prefecture: effectivePrefecture } : {}),
      };
    }
    return null;
  };
  // A spaced county token alone (上北郡 横浜町, 青森県上北郡 横浜町):
  // only the county itself may be joined to the next token, never a
  // county+municipality token to a following spaced town (that
  // town still needs the corroboration in consumeSpacedTown).
  const isCountyToken = (text) => {
    const prefecture = prefectureNames.find((name) => text.startsWith(name));
    return isCountyName(prefecture ? text.slice(prefecture.length) : text);
  };
  // A spaced town token （横浜市 港北区 綱島東 / 夕張市 南部青葉町） is
  // part of the address only when a bundled physical address
  // corroborates admin+town at an address-number boundary. Without
  // that proof the token stays an ordinary AND term, so facility
  // searches （港北区 綱島東小学校） keep narrowing and an unknown
  // town never widens the list. This differs from the unspaced form,
  // where the town suffix is dropped on form alone: a space is also
  // how users separate facility keywords, so it needs the proof.
  const corroboratedTown = (admin, town, term) => {
    if (!town || town.length > 20 || blockNumber.test(town)) return false;
    if (
      prefectureNames.includes(town) || knownWards.has(town) ||
      wardCities.has(town)
    ) return false;
    let bind = false;
    for (const record of records) {
      const prefecture = browseText(record.prefecture);
      if (term.prefecture && prefecture !== term.prefecture) continue;
      let localityName = admin;
      if (term.ward) {
        const locality = browseLocality(record);
        if (!locality || (locality.ward !== admin && locality.full !== admin)) continue;
        localityName = prefecture === "東京都" ? locality.ward : locality.full;
      }
      const address = browseText(record.address);
      let rest = prefecture && address.startsWith(prefecture)
        ? address.slice(prefecture.length)
        : address;
      if (term.countyMunicipality) {
        if (browseText(record.municipality) !== term.countyMunicipality) continue;
        if (rest.startsWith(term.county + localityName)) rest = rest.slice(term.county.length);
      }
      if (!rest.startsWith(localityName)) continue;
      // When the same token is an exact facility name in this
      // scope, keep applying it as an AND term.
      if (browseText(record.name) === town) return false;
      const needle = localityName + town;
      if (rest.startsWith(needle) && /^(?:[0-9]|\(|-|$)/u.test(rest.slice(needle.length))) bind = true;
    }
    return bind;
  };
  // Consume a corroborated spaced town (one token, or two tokens
  // that only corroborate joined, e.g. 南部 青葉町） and an optional
  // following block-number token after an administrative term.
  // Returns how many tokens were consumed; the caller must be able
  // to disclose townPartIgnored, hence addressAssist only.
  const consumeSpacedTown = (term, start) => {
    if (!addressAssist || term.impossible || !tokens[start]) return 0;
    let admin = null;
    let municipalityForm = false;
    if (term.ward) {
      admin = term.text;
      // A bare ward name shared by two cities in the loaded
      // prefecture （大阪市北区 / 堺市北区） must not let a town
      // corroborated in one city widen to both.
      if (!admin.includes("市") && !admin.startsWith("東京都")) {
        const fulls = new Set(
          records
            .map((record) => browseLocality(record))
            .filter((locality) => locality?.ward === admin)
            .map((locality) => locality.full),
        );
        if (fulls.size > 1) return 0;
      }
    } else if (municipalities.has(term.text) && !wardCities.has(term.text)) {
      // Exact municipality (never a ward city without its ward:
      // 横浜市 綱島東 must not widen to the whole city).
      admin = term.text;
      municipalityForm = true;
    } else if (
      term.address &&
      [...municipalities].some(
        (m) => term.text.startsWith(m) && term.text.length > m.length,
      )
    ) {
      // Town already included unspaced （夕張市南部青葉町 1): only a
      // following block number may still be dropped.
      if (blockNumber.test(tokens[start])) {
        term.townIgnored = true;
        return 1;
      }
      return 0;
    }
    if (!admin) return 0;
    if (term.countyIgnored && blockNumber.test(tokens[start])) {
      term.townIgnored = true;
      return 1;
    }
    if (term.townIgnored && blockNumber.test(tokens[start])) return 1;
    if (term.townIgnored) return 0;
    let town = null;
    let consumed = 0;
    // The longer corroborated town wins when both forms exist.
    // Never absorb a standalone block number while identifying a town.
    if (tokens[start + 1] && !blockNumber.test(tokens[start + 1]) &&
      corroboratedTown(admin, tokens[start] + tokens[start + 1], term)) {
      town = tokens[start] + tokens[start + 1];
      consumed = 2;
    } else if (corroboratedTown(admin, tokens[start], term)) {
      town = tokens[start];
      consumed = 1;
    }
    if (!town) return 0;
    if (tokens[start + consumed] && blockNumber.test(tokens[start + consumed])) {
      consumed++;
    }
    term.townIgnored = true;
    if (municipalityForm) {
      term.text = admin + town;
      term.address = true;
    }
    return consumed;
  };
  const terms = [];
  for (let i = 0; i < tokens.length;) {
    const text = tokens[i];
    const next = tokens[i + 1];
    // Spaced prefecture: 神奈川県 横浜市 港北区. The prefecture
    // constrains the following term; alone it stays a (non-matching)
    // term so it can never widen to the whole prefecture list.
    if (addressAssist && prefectureNames.includes(text) && next) {
      const nextPref = prefectureNames.find((p) => next.startsWith(p));
      const nextWard = tokens[i + 2];
      const joinsCityWard = wardCities.has(next) && nextWard && isWardTerm(next + nextWard);
      // 青森県 上北郡 横浜町 / 青森県 上北郡横浜町…
      const joinsCounty = isCountyToken(next) && nextWard
        ? countyTerm(next + nextWard, text)
        : null;
      const parsed = joinsCounty ??
        countyTerm(next, text) ??
        parseBrowseTerm(joinsCityWard ? next + nextWard : next, (name) => knownFacility(name, text), (name) => knownAddress(name, text));
      const term = (nextPref && nextPref !== text)
        ? { impossible: true }
        : { ...parsed, prefecture: text };
      let advance = joinsCounty ? 3 : joinsCityWard ? 3 : 2;
      advance += consumeSpacedTown(term, i + advance);
      terms.push(term);
      i += advance;
      continue;
    }
    if (countyAssist && next && isCountyToken(text)) {
      const term = countyTerm(text + next);
      if (term && !term.impossible) {
        const advance = 2 + consumeSpacedTown(term, i + 2);
        terms.push(term);
        i += advance;
        continue;
      }
    }
    if (wardPrefixes.includes(text) && next && isWardTerm(text + next)) {
      const term = { text: text + next, ward: true };
      const advance = 2 + consumeSpacedTown(term, i + 2);
      terms.push(term);
      i += advance;
      continue;
    }
    const term = addressAssist
      ? countyTerm(text) ?? parseBrowseTerm(text, knownFacility, knownAddress)
      : { text, ward: isWardTerm(text) };
    const advance = 1 + consumeSpacedTown(term, i + 1);
    terms.push(term);
    i += advance;
  }
  return terms;
}

/**
 * Coordinate-free browsing over already-loaded records (one
 * prefecture): match every whitespace-separated query term against
 * the municipality, the city/ward part of the address, or the
 * facility name, on-device only. This is the fallback when
 * geolocation is denied/unavailable — it never estimates a
 * position, so hits carry `distanceKm: null` and are ordered by
 * municipality, then facility name, NEVER nearest-first. Callers
 * must present the list as distance-unknown, not as a nearest
 * search.
 *
 * Disaster/pet/query filtering happens per designation first; only
 * then are the surviving designations grouped into facilities with
 * the same conservative anchors as the GPS search, so a ward query
 * (港北区 / 横浜市港北区 / 横浜市 港北区） finds the ward's
 * designations without merging same-named facilities in other
 * wards. `limit` counts FACILITIES, never designations: every
 * designation of a shown facility is returned in its group (and in
 * the flattened `hits`), so the limit cannot cut a facility's
 * detail — floor/acceptance conditions stay per designation.
 * Returns { total, facilityTotal, groups, hits, offset }: total
 * counts matching designations, facilityTotal matching facilities,
 * groups the shown facilities. `offset` (default 0) pages in
 * FACILITY units over the same stable order, so a caller can append
 * the next page (続き表示） without re-showing or skipping a
 * facility; the returned offset is the clamped start actually used,
 * letting callers detect a mixed-generation logic module that
 * ignores paging. A postal/address string （都道府県＋市区町村＋
 * 区＋町名まで) is accepted for consistency with the address field:
 * opt in with `addressAssist: true` only when the caller can disclose
 * the broadened scope. Only the administrative part matches; the town part
 * is dropped, and `townPartIgnored` in the result says so, so the
 * caller must disclose the list is not narrowed to that town. Disaster-type and pet filters keep exactly
 * the searchRecords semantics (fail-closed). Throws on an
 * empty/overlong query or an unknown disaster type.
 */
export function browseRecords(records, options) {
  const { query, disasterType, petAccompanied, petRecords } = options ?? {};
  if (!Array.isArray(records)) {
    throw new Error("避難所データの形式が不正です（配列ではありません）");
  }
  if (typeof query !== "string" || query.trim() === "") {
    throw new Error("市区町村名または施設名を入力してください");
  }
  if (query.length > 100) {
    throw new Error("市区町村名・施設名が長すぎます（100文字まで）");
  }
  const terms = browseTerms(query, options, records);
  const typeBit = disasterTypeBit(disasterType);
  validatePetFilter(petAccompanied, petRecords);
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const rawOffset = options.offset ?? 0;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
  const petCandidates = petCandidateIndex(petRecords);
  let townPartIgnored = false;
  const matched = [];
  for (const record of records) {
    if (typeBit !== 0) {
      if (record.kind !== "emergency") continue;
      if ((record.disasterMask & typeBit) === 0) continue;
    }
    const municipality = browseText(record.municipality);
    const locality = browseLocality(record);
    const name = browseText(record.name);
    const recordPrefecture = browseText(record.prefecture);
    let recordTownIgnored = false;
    if (!terms.every((term) => {
      if (term.impossible || (term.prefecture && term.prefecture !== recordPrefecture)) return false;
      if (term.ward) {
        const wardMatches = locality?.ward === term.text || locality?.full === term.text;
        if (wardMatches && term.townIgnored) recordTownIgnored = true;
        return wardMatches;
      }
      if (term.countyMunicipality) {
        if (municipality !== term.countyMunicipality) return false;
        const address = browseText(record.address);
        const rest = recordPrefecture && address.startsWith(recordPrefecture)
          ? address.slice(recordPrefecture.length) : address;
        const start = rest.startsWith(municipality) ? -1 : rest.indexOf(municipality, 1);
        const prefix = start > 0 ? rest.slice(0, start) : "";
        if (prefix.endsWith("郡") && prefix !== term.county) return false;
        if (term.address &&
          !rest.startsWith(municipality) && !rest.startsWith(term.county + municipality)) return false;
        recordTownIgnored = true;
        return true;
      }
      if (municipality.includes(term.text) || name.includes(term.text)) return true;
      // Address form: exact municipality prefix + town suffix. The
      // suffix is not a key （町名で絞らない); 市立… is a facility
      // name, never an address broadening to the whole city.
      const physicalAddress = browseText(record.address);
      const addressInPrefecture = recordPrefecture && physicalAddress.startsWith(recordPrefecture)
        ? physicalAddress.slice(recordPrefecture.length)
        : physicalAddress;
      // The physical address may itself carry the county
      // (北海道標津郡中標津町…); that is the same municipality,
      // unless the query named a different county.
      const addressCounty = addressInPrefecture.match(
        /^[\p{Script=Han}々ヶケぁ-んァ-ン]{1,6}郡/u)?.[0];
      const physicalMunicipality =
        addressInPrefecture.startsWith(municipality) ||
        (options.addressAssist === true && options.countyAssist === true &&
          !!addressCounty && addressInPrefecture.startsWith(addressCounty + municipality));
      if (
        term.address && municipality && physicalMunicipality &&
        term.text.startsWith(municipality) &&
        term.text.length > municipality.length &&
        !term.text.slice(municipality.length).startsWith("立")
      ) {
        recordTownIgnored = true;
        return true;
      }
      return false;
    })) continue;
    const pet = petStatusForRecord(record, petRecords, petCandidates, disasterType);
    if (petAccompanied && pet.status !== "allowed") continue;
    townPartIgnored ||= recordTownIgnored;
    matched.push({ row: record, hit: { ...record, distanceKm: null, pet } });
  }
  const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  matched.sort((a, b) =>
    byText(a.hit.municipality, b.hit.municipality) ||
    byText(a.hit.name, b.hit.name) ||
    byText(a.hit.kind, b.hit.kind) ||
    byText(a.hit.address, b.hit.address) ||
    byText(a.hit.commonId ?? "", b.hit.commonId ?? ""));
  // Group only after filtering, with anchors computed from the full
  // record set (as in searchRecords): a disaster filter that drops
  // the shelter designation must not dissolve a corroborated
  // facility, and ungrouped designations stay single-member groups
  // rather than being merged on name alone.
  const anchors = facilityAnchors(records);
  const groupsByKey = new Map();
  for (const { row, hit } of matched) {
    const anchor = anchors.get(row);
    const key = anchor ?? row;
    if (!groupsByKey.has(key)) {
      groupsByKey.set(key, {
        name: anchor?.name ?? hit.name,
        address: anchor?.address ?? hit.address,
        municipality: hit.municipality,
        members: [],
      });
    }
    groupsByKey.get(key).members.push(hit);
  }
  const groups = [...groupsByKey.values()].sort((a, b) =>
    byText(a.municipality, b.municipality) ||
    byText(a.name, b.name) ||
    byText(a.address, b.address) ||
    byText(a.members[0].commonId ?? "", b.members[0].commonId ?? ""));
  const start = Math.min(offset, groups.length);
  const shown = groups.slice(start, start + limit);
  return {
    total: matched.length,
    facilityTotal: groups.length,
    groups: shown,
    hits: shown.flatMap((group) => group.members),
    offset: start,
    townPartIgnored,
  };
}

/**
 * Nearest-first search over already-loaded records (one prefecture in
 * this PWA — see README for the prefecture-border limitation).
 * Options: { lat, lon, disasterType?, limit?, radiusKm?,
 *            petAccompanied?, petRecords?, groupFacilities? }.
 * Every hit carries `pet` ({ status, source?, note?, dataAvailable }).
 * petRecords is the parsed pet-status overlay records array; pass
 * null/undefined when the overlay could not be loaded — hits then
 * report status "unknown" with dataAvailable:false (never a guessed
 * allowed/not-allowed), and petAccompanied:true throws instead of
 * silently returning unfiltered results.
 * Throws on invalid coordinates or an unknown disaster type.
 */
export function searchRecords(records, options) {
  const { lat, lon, disasterType, radiusKm, petAccompanied, petRecords, groupFacilities } =
    options ?? {};
  if (!isValidCoordinates(lat, lon)) {
    throw new Error(`座標が不正です: lat=${lat} lon=${lon}`);
  }
  const typeBit = disasterTypeBit(disasterType);
  if (
    radiusKm !== undefined &&
    !(typeof radiusKm === "number" && Number.isFinite(radiusKm) && radiusKm > 0)
  ) {
    throw new Error(`検索半径が不正です: ${radiusKm}`);
  }
  validatePetFilter(petAccompanied, petRecords);
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);

  const petCandidates = petCandidateIndex(petRecords);

  // The v17 shell used the old option name. Keep the return shape compatible
  // with cached clients during an asset update.
  const anchors = groupFacilities || options?.groupSchoolSites ? facilityAnchors(records) : null;
  const hits = [];
  for (const record of records) {
    if (typeBit !== 0) {
      // Same semantics as @safety-kit-jp/shelters: 指定避難所 are not
      // designated per disaster type, so they never match a type filter.
      if (record.kind !== "emergency") continue;
      if ((record.disasterMask & typeBit) === 0) continue;
    }
    const distanceKm = haversineKm(lat, lon, record.lat, record.lon);
    if (radiusKm !== undefined && distanceKm > radiusKm) continue;
    const pet = petStatusForRecord(record, petRecords, petCandidates, disasterType);
    // Same semantics as @safety-kit-jp/shelters petAccompanied:true —
    // only a sourced "allowed" passes; unknown and not-allowed are
    // excluded (unknown is not evidence of not-allowed, it is simply
    // not evidence of allowed either).
    if (petAccompanied && pet.status !== "allowed") continue;
    hits.push({ row: record, hit: { ...record, distanceKm, pet } });
  }
  hits.sort((a, b) => a.hit.distanceKm - b.hit.distanceKm);
  if (!anchors) return hits.slice(0, limit).map(({ hit }) => hit);
  const groups = new Map();
  for (const { row, hit } of hits) {
    const anchor = anchors.get(row);
    const key = anchor ?? row;
    if (!groups.has(key)) {
      groups.set(key, {
        name: anchor?.name ?? hit.name,
        address: anchor?.address ?? hit.address,
        members: [],
      });
    }
    groups.get(key).members.push(hit);
  }
  return [...groups.values()].slice(0, limit);
}

/**
 * Cache Storage naming. Every cache this app creates starts with
 * CACHE_PREFIX, and cleanup must only ever delete names with that
 * prefix: Cache Storage is shared per origin, so deleting every cache
 * would wipe other apps hosted on the same origin. service-worker.js
 * duplicates these constants (it is a classic script and cannot import
 * this module); a test asserts the two stay in sync.
 */
export const CACHE_PREFIX = "safety-kit-jp-";
export const SHELL_CACHE = "safety-kit-jp-shell-v86";
export const DATA_CACHE = "safety-kit-jp-data-v1";

// Read from the active data cache only. CacheStorage.match does not create
// a cache when absent; opening the inventory must not write or fetch.
// Both saved generations count: a v2 copy (data/v2/<code>.json) is
// preferred, and a legacy copy saved by an older shell
// (data/<code>.json, conditions not-collected) stays usable offline
// after the shell update and is never deleted here. A broken entry in
// one generation does not hide a usable copy in the other; "unknown"
// means something was present (or storage failed) but nothing usable
// was found, never "missing".
// Shared by the saved-data inventory and the actual offline search.
export function savedPrefectureBundlePath(code) {
  return `data/offline-bundle-v1/${code}.json`;
}

async function decodePrefectureBundle(cached, pref) {
  const meta = readResponseMetadata(cached);
  if (!meta || meta.redirected || !meta.ok) {
    throw new Error("保存済み県データの状態不明");
  }
  // A rejected body read is not evidence of corruption. Only a fully
  // read but invalid bundle can be replaced after validating fresh data.
  const bytes = await readBoundedResponseBytes(cached, MAX_BUNDLE_BYTES);
  let bundle;
  try { bundle = parseJsonStrict(new TextDecoder().decode(bytes)); }
  catch { return { state: "invalid" }; }
  if (bundle?.schema !== 1 || bundle.code !== pref.code ||
      !["legacy", "v2"].includes(bundle.generation) || typeof bundle.body !== "string") {
    return { state: "invalid" };
  }
  if (bundle.generation === "v2" && !globalThis.crypto?.subtle) {
    throw new Error("保存済み県データの検証機能が利用できません");
  }
  const plan = refreshPlan(pref.code, bundle.generation);
  try {
    const bytes = new TextEncoder().encode(bundle.body);
    const data = await parseVerifiedPrefecture(pref, plan, bundle.manifest, bytes);
    return { state: "saved", data, generation: plan.generation };
  } catch {
    return { state: "invalid" };
  }
}

export async function selectSavedPrefecture(pref, match) {
  try {
    const bundled = await match(savedPrefectureBundlePath(pref.code));
    if (bundled) {
      const result = await decodePrefectureBundle(bundled, pref);
      return result.state === "saved" ? result : { state: "unknown" };
    }
  } catch {
    // An existing bundle is authoritative. Never resurrect a superseded
    // old-shell copy if the bundle is damaged or cannot be read.
    return { state: "unknown" };
  }
  let sawUnusable = false;
  for (const [i, path] of savedPrefecturePaths(pref.code).entries()) {
    try {
      const cached = await match(path);
      if (!cached) continue;
      const meta = readResponseMetadata(cached);
      if (!meta || meta.redirected || !meta.ok) { sawUnusable = true; continue; }
      const cachedBytes = await readBoundedResponseBytes(cached, MAX_PREFECTURE_BYTES);
      const data = parsePrefectureData(parseJsonStrict(new TextDecoder().decode(cachedBytes)));
      const version = i === 0 ? 2 : 1;
      if (data.prefecture !== pref.name ||
          (data.code !== undefined && data.code !== pref.code) ||
          data.skipped !== 0 || data.rowFormatVersion !== version) {
        sawUnusable = true;
        continue;
      }
      return { state: "saved", data, generation: version === 2 ? "v2" : "legacy" };
    } catch {
      sawUnusable = true;
    }
  }
  return { state: sawUnusable ? "unknown" : "missing" };
}

export async function readPrefectureStorage(cacheStorage, pref) {
  if (typeof cacheStorage?.match !== "function") return { state: "unknown" };
  const selected = await selectSavedPrefecture(pref,
    (path) => cacheStorage.match(path, { cacheName: DATA_CACHE }));
  if (selected.state !== "saved") return selected;
  return { state: "saved", retrievedAt: selected.data.retrievedAt, generation: selected.generation };
}

// One Cache.put replaces the whole prefecture generation. Old readers use
// other keys, so a failed write never restores or deletes their data.
// Callers serialize the freshness decision and put across tabs.
export async function saveRefreshedPrefecture(cache, pref, result) {
  const { plan, manifest, prefBytes } = result;
  // Keep the original UTF-8 bytes (including a BOM if present) for v2 hash
  // validation after reopening. Invalid UTF-8 is not persistable.
  await parseVerifiedPrefecture(pref, plan, manifest, prefBytes);
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(prefBytes);
  const bundleBytes = new TextEncoder().encode(JSON.stringify(
    { schema: 1, code: pref.code, generation: plan.generation, manifest, body },
  ));
  // JSON escaping and the embedded manifest add to the byte count.
  // Do not replace a saved copy with a bundle the reader would refuse.
  if (bundleBytes.byteLength > MAX_BUNDLE_BYTES) throw new Error("保存済み県データの上限を超えています");
  await cache.put(savedPrefectureBundlePath(pref.code), new Response(bundleBytes, {
    headers: { "content-type": "application/json" },
  }));
}

/** App-shell files precached by the service worker (never data files). */
export const SHELL_FILES = [
  "./",
  "index.html",
  "app.js",
  "logic.js",
  "style.css",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

// Mirror MAX_SHELL_FILE_BYTES in service-worker.js: a saved entry
// the worker would refuse to serve for size is not "saved" here.
const MAX_SHELL_FILE_BYTES = 4 * 1024 * 1024;

// Mirror the metadata gate in serveShell (service-worker.js),
// including the Content-Type install accepts for each shell file:
// a plausible body under a wrong or missing type is not "saved".
// General data fetches have different status and type contracts.
function isUsableSavedShellResponse(cached, file) {
  if (cached.status !== 200 || cached.ok !== true ||
      cached.redirected !== false || !["basic", "default"].includes(cached.type)) {
    return false;
  }
  let contentType;
  try {
    contentType = cached.headers?.get?.("content-type");
  } catch {
    return false;
  }
  const mime = typeof contentType === "string"
    ? contentType.split(";")[0].trim().toLowerCase() : "";
  const expected = file.endsWith(".js") ? /^(?:text|application)\/(?:java|ecma)script$/
    : file.endsWith(".css") ? /^text\/css$/
    : file.endsWith(".webmanifest") ? /^application\/(?:manifest\+json|json)$/
    : file.endsWith(".svg") ? /^image\/svg\+xml$/
    : file.endsWith(".png") ? /^image\/png$/
    : /^text\/html$/;
  return expected.test(mime);
}

/**
 * Structural body checks for a saved shell entry, mirroring
 * validateShellBody in service-worker.js (keep the two in sync).
 * They detect empty files and the format problems below; they do
 * not verify arbitrary content changes or deployment identity,
 * and icons are only checked for emptiness.
 */
function isValidSavedShellBody(file, bytes) {
  if (bytes.byteLength === 0) return false;
  if (file.endsWith(".js") || file.endsWith(".css")) {
    const body = new TextDecoder().decode(bytes).trimStart();
    return Boolean(body) && !body.startsWith("<");
  }
  if (file.endsWith(".webmanifest")) {
    let manifest;
    try {
      manifest = parseJsonStrict(new TextDecoder().decode(bytes));
    } catch {
      return false;
    }
    return Boolean(manifest) && typeof manifest.start_url === "string";
  }
  if (file.endsWith(".svg") || file.endsWith(".png")) return true;
  const html = new TextDecoder().decode(bytes);
  return /<button\s[^>]*\bid=["']search["']/i.test(html) &&
    /<script\s[^>]*\btype=["']module["'][^>]*\bsrc=["'](?:\.\/)?app\.js["']/i.test(html);
}

/**
 * Read-only check of the app-shell cache, kept separate from the
 * prefecture-data cache: saved data alone does not mean the app
 * itself can reopen offline, and vice versa. Never opens (creates)
 * a cache and never fetches. "saved" only means every shell file
 * was found in the current shell cache, with the status,
 * provenance and Content-Type the worker requires and a body readable to the end
 * (bounded) that passes the same structural checks; it is not a guarantee
 * that the browser will reopen the app offline (service-worker
 * control and storage eviction are outside this check), so
 * callers must not present it as such. Any storage failure, a
 * wrong status or provenance, or a body that fails the checks is
 * "unknown", never "saved" or "missing". Nothing is deleted, so
 * a transient read failure does not destroy the saved shell.
 */
export async function readAppShellStorage(cacheStorage) {
  const total = SHELL_FILES.length;
  try {
    if (typeof cacheStorage?.match !== "function") {
      return { state: "unknown", present: 0, total, missing: [] };
    }
    const missing = [];
    let present = 0;
    for (const file of SHELL_FILES) {
      const cached = await cacheStorage.match(file, { cacheName: SHELL_CACHE });
      if (!cached) { missing.push(file); continue; }
      if (!isUsableSavedShellResponse(cached, file)) {
        cancelUnreadBody(cached);
        return { state: "unknown", present, total, missing: [] };
      }
      let bytes;
      try {
        bytes = await readBoundedResponseBytes(cached, MAX_SHELL_FILE_BYTES);
      } catch {
        return { state: "unknown", present, total, missing: [] };
      }
      if (!isValidSavedShellBody(file, bytes)) {
        return { state: "unknown", present, total, missing: [] };
      }
      present += 1;
    }
    return {
      state: missing.length === 0 ? "saved" : "incomplete",
      present,
      total,
      missing,
    };
  } catch {
    return { state: "unknown", present: 0, total, missing: [] };
  }
}

/**
 * Single wording for the app-shell storage state, shared by the
 * offline-readiness panel, the normal prefecture load and the forced
 * refresh (C2): a saved prefecture alone never means the app can be
 * reopened and searched offline, and even a fully saved shell is not
 * a guarantee of reopening. A "saved" claim that does not account
 * for every shell file, or an "incomplete" claim outside the
 * possible range, is inconsistent evidence and is reported as
 * unknown (fail-closed), never as usable.
 */
export function describeAppShellStorage(shell) {
  const total = SHELL_FILES.length;
  const present = Number.isInteger(shell?.present) ? shell.present : -1;
  const consistent = shell?.total === total;
  const state =
    consistent && shell?.state === "saved" && present === total
      ? "saved"
      : consistent && shell?.state === "incomplete" && present >= 0 && present < total
        ? "incomplete"
        : "unknown";
  const caveat =
    "県データだけでは、通信なしで開き直して検索できるとは限りません。";
  if (state === "saved") {
    return {
      state,
      warn: false,
      panelText:
        `アプリ本体：端末内に保存を確認しました（${present}/${total}ファイル）。` +
        "県データの保存とは別で、通信なしで開き直せることの保証ではありません。",
      savedDataNote:
        "アプリ本体の保存も確認しました。通信なしで開き直せることの保証ではありません。",
    };
  }
  if (state === "incomplete") {
    return {
      state,
      warn: true,
      panelText:
        `アプリ本体：保存が不完全です（${present}/${total}ファイル）。` +
        "通信できるうちに開き直して確認してください。オフラインで開けるとは限りません。",
      savedDataNote:
        `アプリ本体の保存が不完全です（${present}/${total}ファイル）。${caveat}`,
    };
  }
  return {
    state,
    warn: true,
    panelText:
      "アプリ本体：保存状態を確認できませんでした。" +
      "オフラインで開けるかどうかは不明です（利用できるとは断定しません）。",
    savedDataNote: `アプリ本体の保存状態を確認できませんでした。${caveat}`,
  };
}

/**
 * Recover a shell cache that disappeared while its service-worker
 * registration survived (Q-03). Re-registering the same script does
 * not rerun install, so the only safe re-preparation is to unregister
 * and register again -- and only when the current shell is provably
 * absent (0 files), never when it is partial or unknown. A same-name
 * cache with any entry is left untouched: its ownership is unknown
 * and install deliberately refuses to overwrite it. Saved prefecture
 * data is never read or deleted here. Offline, installing, or waiting
 * workers defer recovery instead of forcing it.
 */
export async function recoverMissingAppShell({
  cacheStorage,
  serviceWorker,
  locks,
  online = true,
  scriptUrl = "service-worker.js",
  timeoutMs = 15000,
  reload,
} = {}) {
  if (!online) return { state: "deferred", reason: "offline" };
  if (!cacheStorage || !serviceWorker?.register || !serviceWorker?.getRegistration) {
    return { state: "deferred", reason: "unavailable" };
  }
  const recover = async () => {
    const shell = await readAppShellStorage(cacheStorage);
    if (shell.state === "saved") return { state: "not-needed", reason: "saved" };
    if (shell.state !== "incomplete" || shell.present !== 0) {
      return { state: "deferred", reason: shell.state };
    }
    const registration = await serviceWorker.getRegistration();
    if (!registration) return { state: "deferred", reason: "no-registration" };
    if (registration.installing || registration.waiting) {
      return { state: "deferred", reason: "worker-pending" };
    }
    if (!registration.active) {
      // A first install may still be starting; unregistering here can
      // cancel it. Normal registration on the next load retries a
      // failed first install.
      return { state: "deferred", reason: "no-active-worker" };
    }
    if (typeof cacheStorage.has === "function" &&
        await cacheStorage.has(SHELL_CACHE)) {
      const cache = await cacheStorage.open(SHELL_CACHE);
      const keys = await cache.keys();
      if (keys.length > 0) return { state: "deferred", reason: "shell-cache-not-empty" };
      await cacheStorage.delete(SHELL_CACHE);
    }
    if (!await registration.unregister()) {
      return { state: "failed", reason: "unregister-failed" };
    }
    if (typeof reload === "function" && await reload() !== false) {
      // A controlled page can keep the old worker alive after
      // unregister, and registering the same script in that page may
      // not rerun install. Reloading once lets normal registration
      // install the missing shell from a clean page.
      return { state: "reloading", reason: "reinstall-after-reload" };
    }
    const next = await serviceWorker.register(scriptUrl);
    const worker = next.installing || next.waiting || next.active;
    if (worker && worker.state !== "activated" && worker.state !== "redundant" &&
        typeof worker.addEventListener === "function") {
      await new Promise((resolveWait) => {
        const timer = setTimeout(resolveWait, timeoutMs);
        worker.addEventListener("statechange", () => {
          if (worker.state === "activated" || worker.state === "redundant") {
            clearTimeout(timer);
            resolveWait();
          }
        });
      });
    }
    const after = await readAppShellStorage(cacheStorage);
    return after.state === "saved"
      ? { state: "recovered", reason: "reinstalled" }
      : { state: "failed", reason: after.state };
  };
  try {
    if (locks?.request) {
      return await locks.request("safety-kit-jp-shell-recovery", recover);
    }
    return await recover();
  } catch {
    return { state: "failed", reason: "exception" };
  }
}

export function isOwnCacheName(name) {
  return typeof name === "string" && name.startsWith(CACHE_PREFIX);
}

/**
 * A saved-data cache of a newer version (e.g. left by rollback).
 * Do not delete it or try to read it as this version's saved data.
 * Other versions' shells can be rebuilt, and keeping them would
 * block reinstall with the same shell cache name.
 * Mirror isNewerOwnDataCacheName in service-worker.js.
 */
export function isNewerOwnDataCacheName(name) {
  if (typeof name !== "string") return false;
  const match = /^safety-kit-jp-data-v(\d+)$/.exec(name);
  if (!match) return false;
  return Number(match[1]) > Number(/-v(\d+)$/.exec(DATA_CACHE)[1]);
}

/**
 * Cache names that activation cleanup may delete: this app's own
 * (prefix-matched) caches other than the current shell/data caches
 * and newer saved-data caches. Noncurrent shells remain deletable.
 * Other apps' caches on the same origin are never returned.
 */
export function staleOwnCacheNames(names, keep = [SHELL_CACHE, DATA_CACHE]) {
  if (!Array.isArray(names)) return [];
  return names.filter(
    (name) =>
      isOwnCacheName(name) && !keep.includes(name) && !isNewerOwnDataCacheName(name),
  );
}

/**
 * Cross-check a freshly fetched prefecture file against the manifest
 * fetched with it: the manifest's per-prefecture count must exist and
 * equal records + skipped (every row in the file). A mismatch means
 * the manifest and the data file come from different generations (or
 * one is corrupt/truncated), so the caller must keep the previously
 * saved copy instead of replacing it. Throws on any mismatch;
 * returns the expected count on success.
 */
export function validatePrefectureAgainstManifest(
  manifest,
  prefectureName,
  records,
  skipped,
) {
  const expected = manifest?.prefectureCounts?.[prefectureName];
  if (!Number.isInteger(expected) || expected <= 0) {
    throw new Error(
      `manifest.json に${prefectureName}の件数がありません（検証できないため保存済みデータは置き換えません）`,
    );
  }
  const total = (Array.isArray(records) ? records.length : 0) + (skipped ?? 0);
  if (total !== expected) {
    throw new Error(
      `避難所データの件数が manifest と一致しません（manifest: ${expected}件 / 取得データ: ${total}件）。保存済みデータは置き換えません`,
    );
  }
  return expected;
}

/**
 * A forced refresh may replace a complete offline copy, so its checks are
 * stricter than those for reading legacy data already stored by the user.
 * Verify the selection, generation and every row before writing any cache.
 */
export function validatePrefectureRefresh(manifest, pref, data) {
  if (data?.prefecture !== pref.name || data?.code !== pref.code) {
    throw new Error("避難所データの都道府県名またはコードが選択と一致しません");
  }
  if (data.skipped !== 0) {
    throw new Error("避難所データに形式不正な行が含まれています");
  }
  const asTimestamp = (value) =>
    typeof value === "string" ? Date.parse(value) : NaN;
  const manifestAt = asTimestamp(manifest?.retrievedAt);
  const dataAt = asTimestamp(data.retrievedAt);
  if (!Number.isFinite(manifestAt) || !Number.isFinite(dataAt)) {
    throw new Error("manifestまたは避難所データの取得日が不明または不正です");
  }
  if (manifestAt !== dataAt) {
    throw new Error("避難所データの取得日がmanifestと一致しません");
  }
  // Same-generation check for the row format (mirrors the data
  // package reader): v1 rows under a v2 manifest would silently
  // downgrade stated conditions to 未収録, and v2 rows under a
  // legacy/v1 manifest mean the manifest cannot describe them,
  // even when the retrieval date and row count happen to match.
  // An absent manifest version is the legacy v1 generation; an
  // unknown version is never guessed at.
  const manifestVersion =
    manifest?.rowFormatVersion === undefined ? 1 : manifest.rowFormatVersion;
  if (manifestVersion !== 1 && manifestVersion !== 2) {
    throw new Error(
      "manifest.json の rowFormatVersion が不明な版です（保存済みデータは置き換えません）",
    );
  }
  if (data.rowFormatVersion !== manifestVersion) {
    throw new Error(
      `避難所データの行形式（v${data.rowFormatVersion}）が manifest の世代（v${manifestVersion}）と一致しません。保存済みデータは置き換えません`,
    );
  }
  return validatePrefectureAgainstManifest(manifest, pref.name, data.records, 0);
}

// Every prefecture writer uses this lock for the final check and write.
// Web Locks coordinate live tabs; the local queue also keeps same-tab
// operations ordered on browsers without Web Locks.
let prefectureWriteQueue = Promise.resolve();
export function withPrefectureCacheWrite(locks, operation) {
  const next = prefectureWriteQueue.then(() =>
    typeof locks?.request === "function"
      ? locks.request("safety-kit-jp-prefecture-cache-write", operation)
      : operation(),
  );
  prefectureWriteQueue = next.catch(() => {});
  return next;
}

// Snapshot the fetch metadata once, before deciding anything from it.
// A contradictory ok/status pair, a bogus type, a redirected response,
// or unreadable metadata must never prove the v2 generation absent or
// withdrawn, nor pass an error body off as manifest/prefecture data.
// Lightweight injected responses may omit redirected/type.
export function readResponseMetadata(res) {
  if (typeof res !== "object" || res === null) return undefined;
  try {
    const { ok, status, redirected, type } = res;
    if (
      typeof ok !== "boolean" ||
      typeof status !== "number" ||
      !Number.isInteger(status) ||
      // Fetch's network/opaque response uses 0 with ok=false.
      (status !== 0 && (status < 100 || status > 599)) ||
      ok !== (status >= 200 && status < 300) ||
      (redirected !== undefined && typeof redirected !== "boolean") ||
      (type !== undefined &&
        (status === 0
          ? type !== "error" && type !== "opaque" && type !== "opaqueredirect"
          : type !== "basic" && type !== "cors" && type !== "default"))
    ) return undefined;
    return { ok, status, redirected: redirected ?? false };
  } catch {
    return undefined;
  }
}

// Body-size caps for the data-generation fetch path. The shipped
// manifest is a few KiB and the largest prefecture file ~1.8MB, so
// these leave ample headroom while bounding memory if a compromised
// or misconfigured host streams an unbounded body. Exceeding a cap
// is a fail-closed error, never a truncated parse.
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_PREFECTURE_BYTES = 16 * 1024 * 1024;
// A saved bundle embeds the prefecture body as a JSON string.
export const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
// Pet overlay is ~0.25MB shipped; geocode replies and one 256px
// hazard tile are far below these caps.
export const MAX_PET_STATUS_BYTES = 4 * 1024 * 1024;
export const MAX_GEOCODE_BYTES = 1024 * 1024;
export const MAX_HAZARD_TILE_BYTES = 4 * 1024 * 1024;

/**
 * Consume the original stream once, without an unread tee branch.
 * Cache writers use the validated bytes, not the original response.
 * A declared Content-Length over the cap is refused before reading;
 * the streamed count is authoritative. An empty body is still empty,
 * but adapters without a bounded stream must not buffer it for us.
 */
export async function readBoundedResponseBytes(res, maxBytes) {
  let declared;
  try {
    declared = Number(res.headers?.get?.("content-length"));
  } catch {
    cancelUnreadBody(res);
    throw new Error("応答ヘッダーが不正です");
  }
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelUnreadBody(res);
    throw new Error(`応答が上限 ${maxBytes} バイトを超えています`);
  }
  let reader;
  try {
    const body = res.body;
    if (body === null) return new Uint8Array(0);
    reader = body.getReader();
  } catch {
    cancelUnreadBody(res);
    throw new Error("応答本文ストリームを読み取れません");
  }
  const chunks = [];
  let total = 0;
  let eof = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { eof = true; break; }
      if (!(value instanceof Uint8Array)) {
        throw new Error("応答本文が不正です");
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`応答が上限 ${maxBytes} バイトを超えています`);
      }
      chunks.push(value);
    }
  } finally {
    if (!eof) {
      // Cleanup must not delay or replace the determined error.
      try {
        void Promise.resolve(reader.cancel()).catch(() => undefined);
      } catch { /* best effort */ }
    }
    try { reader.releaseLock(); } catch { /* best effort */ }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Fire-and-forget: cleanup that never settles must not keep the
// refusal itself from reaching the caller.
export function cancelUnreadBody(res) {
  try {
    void Promise.resolve(res.body?.cancel()).catch(() => undefined);
  } catch {
    // The refusal stands whatever the body object does.
  }
}

// The first 404 may have arrived before a concurrent v2 save. Confirm
// withdrawal again inside the serialized write window before retiring v2.
export async function assertLegacyWithdrawalStillCurrent(pref, plan, fetchFresh) {
  if (plan.generation !== "legacy") return;
  const response = await fetchFresh(refreshPlan(pref.code, "v2").manifest);
  const meta = readResponseMetadata(response);
  cancelUnreadBody(response);
  if (!meta || meta.redirected || meta.status !== 404) {
    throw new Error(
      "最新の配信でv2の取り下げを確認できないため、旧形式への更新を中止しました",
    );
  }
}

// A pre-withdrawal v2 response can arrive late. If the saved bundle
// was already replaced by legacy, prove this exact v2 is still offered.
export async function assertV2OfferStillCurrent(pref, plan, candidateManifest, fetchFresh) {
  const response = await fetchFresh(plan.manifest);
  const current = await readManifestResponse(response, plan, readResponseMetadata(response));
  const hash = candidateManifest.prefectureSha256?.[pref.code];
  if (!hash || hash !== current.prefectureSha256?.[pref.code] ||
      candidateManifest.retrievedAt !== current.retrievedAt) {
    throw new Error("最新の配信で同じv2世代を確認できません");
  }
}

/**
 * Rollback guard for an explicit refresh (C2): a candidate that
 * passed validatePrefectureRefresh is internally consistent, but it
 * can still be an OLDER generation than the copy already on the
 * device (stale CDN / old service worker / rolled-back deployment).
 * Replacing the saved copy with it would silently lose newer
 * shelters and stated conditions while claiming "updated", so
 * compare the candidate against every usable current copy — both
 * saved generations and the in-memory loaded data for this
 * prefecture — before anything is written or displayed as new.
 *
 * Rules per current copy with a known retrievedAt:
 * - candidate older than current: reject, with one designed
 *   exception — a legacy candidate after a verified v2-manifest 404
 *   (plan.generation "legacy") may retire a saved v2 copy even when
 *   its date is older (v2 withdrawal). It is still checked against
 *   any saved legacy copy, so it cannot roll that back.
 * - candidate with the same retrievedAt: it claims to be the same
 *   generation, so the record count must match (also across the
 *   v1-projection/v2 pair, whose counts are identical by design),
 *   and within the same row format the records themselves must be
 *   identical — same date and count with different conditions is a
 *   mixed/tampered generation, not an update.
 * - candidate newer: allowed even when the count decreased
 *   (shelters are legitimately removed between generations).
 * A current copy whose retrievedAt is unknown cannot prove a
 * rollback; a validated, dated candidate may replace it. A broken
 * saved entry is not a usable current copy and does not block the
 * refresh, but a storage read failure means the saved state is
 * unknown, so the refresh aborts instead of guessing.
 * match(path) reads the data cache like selectSavedPrefecture's;
 * pass null when Cache Storage is unavailable (only the loaded
 * copy is then compared).
 */
export async function assertRefreshNotRolledBack(pref, result, match, loadedData = null, confirmV2 = null) {
  const candidate = result?.data;
  const candidateAt =
    typeof candidate?.retrievedAt === "string"
      ? Date.parse(candidate.retrievedAt)
      : NaN;
  if (!Number.isFinite(candidateAt) || !Array.isArray(candidate?.records)) {
    throw new Error(
      "取得データの取得日が不明なため、保存済みデータとの新旧を比較できません（保存済みデータは置き換えません）",
    );
  }
  const currents = [];
  if (
    loadedData?.code === pref.code &&
    Array.isArray(loadedData.records) &&
    loadedData.skipped === 0
  ) {
    currents.push(loadedData);
  }
  if (typeof match === "function") {
    let bundled;
    try {
      bundled = await match(savedPrefectureBundlePath(pref.code));
      if (bundled) {
        const prior = await decodePrefectureBundle(bundled, pref);
        if (prior.generation !== "v2" && result.plan?.generation === "v2") {
          if (typeof confirmV2 !== "function") throw new Error("v2再公開未確認");
          await confirmV2();
        }
        if (prior.state === "saved") currents.push(prior.data);
      }
    } catch {
      throw new Error("保存済みの県データを確認できないため、更新を中止しました（保存済みデータは置き換えません）");
    }
    for (const [i, path] of (bundled ? [] : savedPrefecturePaths(pref.code)).entries()) {
      let cached;
      try {
        cached = await match(path);
      } catch {
        throw new Error(
          "保存済みデータを読み取れず新旧を比較できないため、更新を中止しました（保存済みデータは置き換えません）",
        );
      }
      if (!cached) continue;
      const meta = readResponseMetadata(cached);
      if (!meta || meta.redirected) {
        cancelUnreadBody(cached);
        throw new Error(
          "保存済みデータの状態が不明なため更新を中止しました（保存済みデータは置き換えません）",
        );
      }
      if (!meta.ok) {
        cancelUnreadBody(cached);
        continue;
      }
      let body;
      try {
        body = new TextDecoder().decode(
          await readBoundedResponseBytes(cached, MAX_PREFECTURE_BYTES),
        );
      } catch {
        throw new Error(
          "保存済みデータ本文を読み取れず新旧を比較できないため、更新を中止しました（保存済みデータは置き換えません）",
        );
      }
      try {
        const data = parsePrefectureData(parseJsonStrict(body));
        const version = i === 0 ? 2 : 1;
        if (
          data.prefecture === pref.name &&
          (data.code === undefined || data.code === pref.code) &&
          data.skipped === 0 &&
          data.rowFormatVersion === version
        ) {
          currents.push(data);
        }
      } catch {
        // Broken entry: not a usable current copy; replacing it is
        // the refresh's job, so it does not block here.
      }
    }
  }
  for (const current of currents) {
    const currentAt =
      typeof current.retrievedAt === "string"
        ? Date.parse(current.retrievedAt)
        : NaN;
    if (!Number.isFinite(currentAt)) continue;
    const withdrawal =
      result.plan?.generation === "legacy" &&
      current.rowFormatVersion === 2 &&
      candidate.rowFormatVersion === 1;
    if (candidateAt < currentAt) {
      if (withdrawal) continue;
      throw new Error(
        `取得データ（${candidate.retrievedAt}）が保存済みデータ（${current.retrievedAt}）より古いため、巻戻りとして更新を中止しました（保存済みデータは置き換えません）`,
      );
    }
    if (candidateAt === currentAt) {
      if (candidate.records.length !== current.records.length) {
        throw new Error(
          `取得データと保存済みデータの取得日が同じ（${candidate.retrievedAt}）なのに件数が異なります（取得: ${candidate.records.length}件 / 保存済み: ${current.records.length}件）。世代が混在している可能性があるため更新を中止しました（保存済みデータは置き換えません）`,
        );
      }
      if (
        candidate.rowFormatVersion === current.rowFormatVersion &&
        JSON.stringify(candidate.records) !== JSON.stringify(current.records)
      ) {
        throw new Error(
          `取得データと保存済みデータの取得日・件数が同じ（${candidate.retrievedAt}、${candidate.records.length}件）なのに内容が異なります。世代が混在している可能性があるため更新を中止しました（保存済みデータは置き換えません）`,
        );
      }
    }
  }
}

/**
 * Cache-busting URL for forced-refresh fetches. cache:"reload" alone
 * is not enough: if an OLD service worker (from before the reload
 * bypass existed) still controls the page, it can answer the refresh
 * fetch from its stale cache, and the page would validate and rewrite
 * that stale copy while claiming "updated". A unique query string
 * misses every cache keyed by URL (Cache Storage matching ignores
 * nothing by default), so even an old worker must go to the network.
 * The response is still stored under the canonical URL by the caller.
 * Throws on an empty token instead of silently returning a
 * cacheable URL.
 */
export function cacheBustingUrl(url, token) {
  if (typeof url !== "string" || url === "") {
    throw new Error(`URLが不正です: ${url}`);
  }
  if (typeof token !== "string" || token === "") {
    throw new Error("キャッシュ回避用トークンが空です");
  }
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}safety-kit-refresh=${encodeURIComponent(token)}`;
}

/**
 * Data paths for one distribution generation. The v2 generation
 * (full condition columns) ships under data/v2/; the legacy v1
 * projection ships under data/ for old shells. Manifest and
 * prefecture file always come from the SAME generation path — mixing
 * a v2 manifest with a legacy prefecture file (or vice versa) would
 * silently downgrade stated conditions to 未収録 or present rows the
 * manifest cannot describe. The pet-status overlay is not part of
 * the v2 distribution and always stays at data/pet-status.json.
 * Throws on an unknown prefecture code or generation instead of
 * guessing a URL.
 */
export function refreshPlan(prefectureCode, generation = "v2") {
  const pref = PREFECTURES.find((p) => p.code === prefectureCode);
  if (!pref) throw new Error(`不明な都道府県コードです: ${prefectureCode}`);
  if (generation !== "v2" && generation !== "legacy") {
    throw new Error(`不明なデータ世代です: ${generation}`);
  }
  const dir = generation === "v2" ? "data/v2" : "data";
  return {
    generation,
    manifest: `${dir}/manifest.json`,
    pet: "data/pet-status.json",
    prefecture: `${dir}/${pref.code}.json`,
  };
}

/**
 * Saved-prefecture cache keys in preference order (v2 first, then the
 * legacy key older shells saved under). Saved legacy entries are
 * read, never deleted, by the new shell.
 */
export function savedPrefecturePaths(prefectureCode) {
  return [
    refreshPlan(prefectureCode, "v2").prefecture,
    refreshPlan(prefectureCode, "legacy").prefecture,
  ];
}

// C0 controls other than tab/LF/CR, DEL, and C1 controls (slice 62,
// data parity,
// Q-09 slices 53-56). Manifest attribution is displayed verbatim and
// may be copied to a terminal; a crafted manifest must not smuggle a
// raw ESC through it. Optional source fields stay optional.
function hasDisallowedTextControl(v) {
  return typeof v === "string" && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u.test(v);
}

// Shared by build, display, download and saved-bundle validation.
export function manifestTextProblem(manifest) {
  const source = manifest?.source;
  const fields = [
    source?.name, source?.publicPageUrl, source?.attribution,
    source?.emergencyCsvUrl, source?.shelterCsvUrl, source?.licenseNote,
    manifest?.retrievedAt, manifest?.rowFormat,
  ];
  if (fields.some((v) => v !== undefined && typeof v !== "string")) return "type";
  if (fields.some(hasDisallowedTextControl)) return "control";
  return null;
}

function assertManifestText(manifest, plan) {
  const problem = manifestTextProblem(manifest);
  if (problem === "type") {
    throw new Error(
      "'" + plan.manifest + "' の出典または取得日などの文字列が不正です（保存済みデータは置き換えません）",
    );
  }
  if (problem === "control") {
    throw new Error(
      `${plan.manifest} の出典または取得日に制御文字が含まれているため読み取れませんでした（保存済みデータは置き換えません）`,
    );
  }
}

function assertManifestGeneration(manifest, plan) {
  const version = manifest?.rowFormatVersion;
  if (plan.generation === "v2" && version !== 2) {
    throw new Error(
      `${plan.manifest} の rowFormatVersion が v2 世代と一致しません（保存済みデータは置き換えません）`,
    );
  }
  if (plan.generation === "legacy" && version !== undefined && version !== 1) {
    throw new Error(
      `${plan.manifest} の rowFormatVersion が不明な版です（保存済みデータは置き換えません）`,
    );
  }
}

async function readManifestResponse(res, plan, meta) {
  if (!meta || meta.redirected) {
    if (typeof res === "object" && res !== null) cancelUnreadBody(res);
    throw new Error(
      `${plan.manifest} の応答が不正なため読み取れませんでした（保存済みデータは置き換えません）`,
    );
  }
  if (!meta.ok) {
    cancelUnreadBody(res);
    throw new Error(
      `${plan.manifest} の取得に失敗しました（HTTP ${meta.status}）。保存済みデータは置き換えません`,
    );
  }
  let manifest;
  try {
    const bytes = await readBoundedResponseBytes(res, MAX_MANIFEST_BYTES);
    manifest = parseJsonStrict(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(
      `${plan.manifest} を読み取れませんでした（保存済みデータは置き換えません）`,
    );
  }
  assertManifestGeneration(manifest, plan);
  assertManifestText(manifest, plan);
  return manifest;
}

/**
 * Fetch and validate one prefecture file with its manifest, as one
 * generation, preferring data/v2/. fetchFresh(url) must return the
 * raw Response (callers bypass caches); nothing is written here, so
 * a failure leaves every saved copy untouched.
 *
 * Absent vs broken v2 — the exact rule: only an HTTP 404 from
 * data/v2/manifest.json proves the v2 generation is not shipped
 * (the current v1-bundled state) and falls back to the legacy data/
 * generation, whose conditions display as not-collected. Any other
 * outcome — another HTTP status, an unparseable manifest, a
 * rowFormatVersion that is not 2, a missing/mismatched prefecture
 * file, or a network failure (which cannot prove absence) — is
 * "v2 present but broken / unproven": it throws, never silently
 * downgrades to legacy, and never replaces saved data. Once a
 * generation is chosen, the prefecture file is fetched only from
 * that generation's path and cross-checked with
 * validatePrefectureRefresh.
 */
export async function fetchValidatedPrefecture(pref, fetchFresh) {
  let plan = refreshPlan(pref.code, "v2");
  let manifestRes = await fetchFresh(plan.manifest);
  let meta = readResponseMetadata(manifestRes);
  // Only a genuine, unredirected 404 proves v2 absent; the single
  // metadata snapshot also determines whether the manifest can be read.
  if (meta && !meta.redirected && meta.status === 404) {
    cancelUnreadBody(manifestRes);
    plan = refreshPlan(pref.code, "legacy");
    manifestRes = await fetchFresh(plan.manifest);
    meta = readResponseMetadata(manifestRes);
  }
  const manifest = await readManifestResponse(manifestRes, plan, meta);
  if (
    typeof manifest?.source?.attribution !== "string" ||
    manifest.source.attribution.trim() === "" ||
    typeof manifest?.retrievedAt !== "string" ||
    manifest.retrievedAt === ""
  ) {
    throw new Error("manifest.json に出典または取得日がありません（保存済みデータは置き換えません）");
  }
  const prefRes = await fetchFresh(plan.prefecture);
  const prefMeta = readResponseMetadata(prefRes);
  if (!prefMeta || prefMeta.redirected) {
    if (typeof prefRes === "object" && prefRes !== null) cancelUnreadBody(prefRes);
    throw new Error(
      `${plan.prefecture} の応答が不正なため読み取れませんでした（保存済みデータは置き換えません）`,
    );
  }
  if (!prefMeta.ok) {
    cancelUnreadBody(prefRes);
    throw new Error(
      `${plan.prefecture} の取得に失敗しました（HTTP ${prefMeta.status}）。保存済みデータは置き換えません`,
    );
  }
  const prefBytes = await readBoundedResponseBytes(prefRes, MAX_PREFECTURE_BYTES);
  const data = await parseVerifiedPrefecture(pref, plan, manifest, prefBytes);
  return { plan, manifest, prefBytes, data };
}

async function parseVerifiedPrefecture(pref, plan, manifest, bytes) {
  assertManifestGeneration(manifest, plan);
  assertManifestText(manifest, plan);
  if (typeof manifest?.source?.attribution !== "string" ||
      !manifest.source.attribution.trim() ||
      typeof manifest?.retrievedAt !== "string" ||
      !Number.isFinite(Date.parse(manifest.retrievedAt))) {
    throw new Error("manifest.json に出典または有効な取得日がありません（保存済みデータは置き換えません）");
  }
  if (bytes.byteLength > MAX_PREFECTURE_BYTES) throw new Error("県データの上限を超えています");
  if (plan.generation === "v2") {
    const expected = manifest.prefectureSha256?.[pref.code];
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected) || !globalThis.crypto?.subtle) {
      throw new Error("v2県データのSHA-256を確認できません（保存済みデータは置き換えません）");
    }
    const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    const actual = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (actual !== expected) {
      throw new Error("v2県データのSHA-256が一致しません（保存済みデータは置き換えません）");
    }
  }
  const data = parsePrefectureData(parseJsonStrict(new TextDecoder().decode(bytes)));
  validatePrefectureRefresh(manifest, pref, data);
  return data;
}

/**
 * Read-only manifest for display (attribution + bundled date),
 * preferring data/v2/. Same absent-vs-broken rule as
 * fetchValidatedPrefecture (404 = not shipped, fall back to legacy;
 * other HTTP errors / unparseable / wrong version = broken, throw
 * instead of silently showing the legacy generation), with one
 * display-only exception: a network failure also falls back to
 * legacy, because offline with only a legacy manifest saved the v2
 * fetch cannot reach the network, and this path never writes or
 * replaces saved data. If the legacy fetch also fails, that error
 * propagates and the caller shows the date as unknown.
 */
export async function fetchDataManifest(fetchFn) {
  const v2Plan = { generation: "v2", manifest: "data/v2/manifest.json" };
  let v2Res;
  let unreachable = false;
  try {
    v2Res = await fetchFn(v2Plan.manifest);
  } catch {
    unreachable = true; // offline/unreachable: legacy saved copy may answer
  }
  if (!unreachable) {
    const meta = readResponseMetadata(v2Res);
    // Only a genuine, unredirected 404 falls back to legacy display;
    // contradictory metadata is broken v2, shown as unknown upstream.
    if (!meta || meta.redirected || meta.status !== 404) {
      return { generation: "v2", manifest: await readManifestResponse(v2Res, v2Plan, meta) };
    }
    cancelUnreadBody(v2Res);
  }
  const legacyPlan = { generation: "legacy", manifest: "data/manifest.json" };
  const legacyRes = await fetchFn(legacyPlan.manifest);
  return { generation: "legacy", manifest: await readManifestResponse(legacyRes, legacyPlan, readResponseMetadata(legacyRes)) };
}

/** Days after which bundled data is flagged stale (mirrors @safety-kit-jp/data). */
export const DATA_STALE_AFTER_DAYS = 30;

/**
 * Freshness of the bundled dataset from its manifest retrievedAt.
 * Returns null when it cannot be determined: callers must show the
 * date as unknown, never as fresh.
 */
export function dataFreshness(retrievedAt, now = new Date()) {
  if (typeof retrievedAt !== "string" || retrievedAt === "") return null;
  const retrievedMs = Date.parse(retrievedAt);
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  if (Number.isNaN(retrievedMs) || Number.isNaN(nowMs)) return null;
  // Future date = indeterminate, never fresh age 0 (would suppress
  // the stale warning forever on corrupt/mis-dated data).
  if (retrievedMs > nowMs) return null;
  const ageDays = Math.floor((nowMs - retrievedMs) / 86_400_000);
  return { ageDays, stale: ageDays > DATA_STALE_AFTER_DAYS };
}

/**
 * Update-check record saved with the bundled manifest (Q-04 slice 4),
 * mirroring @safety-kit-jp/data `dataUpdateCheck`: absence (legacy
 * manifest) and any malformed record fail closed to `unknown` —
 * never shown as a successful or never-run check, and never allowed
 * to break the manifest/prefecture freshness display around it.
 * Timestamps must be canonical millisecond UTC, not in the future,
 * and internally consistent; exact key sets only, so a crafted
 * manifest cannot smuggle extra display text through this field.
 */
function updateCheckTimestamp(v, nowMs) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(v)) return null;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || ms > nowMs || new Date(ms).toISOString() !== v) return null;
  return ms;
}

// New changed generations are written in canonical UTC. Existing
// unchanged generations can carry older zoned ISO timestamps (e.g.
// no milliseconds). Validate the original calendar day before parsing;
// Date.parse alone can silently roll a nonexistent day into next month.
function updateCheckRetrievalTime(v, changed, nowMs) {
  if (changed) return updateCheckTimestamp(v, nowMs);
  if (typeof v !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(v);
  if (!match || match[0] !== v) return null;
  const day = Date.parse(match[1] + "T00:00:00.000Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && ms <= nowMs ? ms : null;
}

function hasExactKeys(v, keys) {
  const actual = Object.keys(v).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((k, i) => k === expected[i]);
}

export function dataUpdateCheck(manifest, now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  const rec = manifest?.updateCheck;
  if (Number.isNaN(nowMs) || typeof rec !== "object" || rec === null) {
    return { status: "unknown" };
  }
  if (rec.status === "never-run" && hasExactKeys(rec, ["status"])) {
    return { status: "never-run" };
  }
  if (
    rec.status === "succeeded" &&
    hasExactKeys(rec, ["status", "attemptedAt", "checkedAt", "changed"]) &&
    typeof rec.changed === "boolean"
  ) {
    const attemptedMs = updateCheckTimestamp(rec.attemptedAt, nowMs);
    const checkedMs = updateCheckTimestamp(rec.checkedAt, nowMs);
    // Keep record-only callers compatible. A full manifest binds
    // success to its bundled generation.
    const hasGeneration = manifest != null && Object.hasOwn(manifest, "retrievedAt");
    const retrievedMs = updateCheckRetrievalTime(manifest?.retrievedAt, rec.changed, nowMs);
    if (
      attemptedMs !== null && checkedMs !== null && checkedMs >= attemptedMs &&
      (!hasGeneration ||
        (retrievedMs !== null && retrievedMs <= checkedMs &&
          (!rec.changed || attemptedMs <= retrievedMs)))
    ) {
      return {
        status: "succeeded",
        attemptedAt: rec.attemptedAt,
        checkedAt: rec.checkedAt,
        changed: rec.changed,
      };
    }
    return { status: "unknown" };
  }
  if (
    rec.status === "failed" &&
    hasExactKeys(rec, ["status", "attemptedAt", "lastSucceededAt"])
  ) {
    const attemptedMs = updateCheckTimestamp(rec.attemptedAt, nowMs);
    const lastMs =
      rec.lastSucceededAt === null
        ? null
        : updateCheckTimestamp(rec.lastSucceededAt, nowMs);
    if (
      attemptedMs !== null &&
      (rec.lastSucceededAt === null ||
        (lastMs !== null && lastMs <= attemptedMs))
    ) {
      return {
        status: "failed",
        attemptedAt: rec.attemptedAt,
        lastSucceededAt: rec.lastSucceededAt,
      };
    }
    return { status: "unknown" };
  }
  return { status: "unknown" };
}

/** One-line Japanese label distinguishing the four check states. */
export function dataUpdateCheckLabel(check) {
  switch (check?.status) {
    case "never-run":
      return "未実行";
    case "succeeded":
      return (
        `最終照合成功: ${check.checkedAt}` +
        (check.changed ? "（差分あり）" : "（差分なし）") +
        `／最終更新試行: ${check.attemptedAt}`
      );
    case "failed":
      return (
        `最終更新試行: ${check.attemptedAt} に失敗` +
        `（最終照合成功: ${check.lastSucceededAt ?? "記録なし"}）`
      );
    default:
      return "照合記録なし（未実行か旧記録か判定不能）";
  }
}

/** Human-readable distance: metres under 1 km, else km with 1 decimal. */
export function formatDistance(distanceKm) {
  if (!Number.isFinite(distanceKm) || distanceKm < 0) return "距離不明";
  if (distanceKm < 0.995) return `約${Math.round(distanceKm * 1000)}m`;
  return `約${distanceKm.toFixed(1)}km`;
}

/**
 * Offline schematic relative-position map （模式図） for search hits.
 *
 * Deliberately NOT a street map: no external map tiles are fetched
 * (tiles would leak the search location to a tile server and break
 * offline use), and no roads/terrain/buildings/routes are drawn.
 * The search point is the centre, north is up, distance rings show
 * straight-line distance, and numbered markers match the result
 * list order. Projection is a local equirectangular approximation
 * (east/north offsets in km), which is ample at shelter-search
 * distances and keeps bearing/distance honest without a tile grid.
 *
 * Fail-closed rules:
 * - Invalid centre / non-array hits / invalid maxRadiusKm throw.
 * - Hits with invalid coordinates are excluded from the drawing and
 *   disclosed in `excluded` (with their list number), never plotted
 *   at a guessed position.
 * - Hits at identical coordinates share one marker listing every
 *   list number, instead of being nudged to a false position.
 * - Scale is capped at maxRadiusKm when given. Without a radius, a
 *   far outlier (max distance > 4x the upper-quartile distance)
 *   does not compress the near hits into the centre: the scale is
 *   capped and farther hits are clamped to the rim with
 *   `clamped: true` so the UI must disclose that their drawn
 *   position is not to scale (true distance stays in the list).
 */
export const SCHEMATIC_MAP_DIRECTIONS = [
  "北", "北東", "東", "南東", "南", "南西", "西", "北西",
];

/** 8-wind Japanese direction label for a bearing in degrees (0 = north). */
export function bearingDirectionLabel(bearingDeg) {
  if (typeof bearingDeg !== "number" || !Number.isFinite(bearingDeg)) {
    return "方角不明";
  }
  const normalized = ((bearingDeg % 360) + 360) % 360;
  return SCHEMATIC_MAP_DIRECTIONS[Math.round(normalized / 45) % 8];
}

const SCHEMATIC_RING_STEPS_KM = [
  0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 2.5, 5, 10, 25, 50, 100, 200, 500,
  1000, 2000, 5000,
];

/** Nice ring step + outer scale covering targetKm with 2-4 rings. */
function schematicScale(targetKm) {
  const step =
    SCHEMATIC_RING_STEPS_KM.find((candidate) => targetKm / candidate <= 4) ??
    SCHEMATIC_RING_STEPS_KM[SCHEMATIC_RING_STEPS_KM.length - 1];
  const ringCount = Math.max(2, Math.ceil(targetKm / step));
  // Round away binary noise (0.30000000000000004) so labels stay exact.
  const round = (v) => Math.round(v * 1000) / 1000;
  const rings = Array.from({ length: ringCount }, (_, i) => {
    const distanceKm = round(step * (i + 1));
    return { distanceKm, radiusFraction: distanceKm / round(step * ringCount) };
  });
  return { scaleKm: round(step * ringCount), rings };
}

/**
 * Project hits around `center` ({ lat, lon }) for the schematic map.
 * Options: { maxRadiusKm? } caps the scale (e.g. a search radius).
 * Returns { scaleKm, rings, points, entries, excluded,
 *           cappedByRadius, cappedByOutlier } where point x/y are in
 * [-1, 1] (x east, y south for SVG), `indices` are 1-based list
 * numbers, and `entries` is the per-hit text alternative in list
 * order (including excluded hits, marked as such).
 */
export function projectSchematicMap(center, hits, options = {}) {
  if (!isValidCoordinates(center?.lat, center?.lon)) {
    throw new Error(`模式図の中心座標が不正です: lat=${center?.lat} lon=${center?.lon}`);
  }
  if (!Array.isArray(hits)) {
    throw new Error("模式図の検索結果が配列ではありません");
  }
  const { maxRadiusKm } = options ?? {};
  if (
    maxRadiusKm !== undefined &&
    !(typeof maxRadiusKm === "number" && Number.isFinite(maxRadiusKm) && maxRadiusKm > 0)
  ) {
    throw new Error(`模式図の最大半径が不正です: ${maxRadiusKm}`);
  }

  const R = 6371.0088;
  const toRad = (d) => (d * Math.PI) / 180;
  const valid = [];
  const excluded = [];
  hits.forEach((hit, i) => {
    const index = i + 1;
    const name =
      typeof hit?.name === "string" && hit.name !== "" ? hit.name : "名称不明";
    if (!isValidCoordinates(hit?.lat, hit?.lon)) {
      excluded.push({
        index,
        name,
        reason: "座標が不正なため模式図に表示できません（一覧の情報で確認してください）",
      });
      return;
    }
    // Wrap the longitude difference so points across the antimeridian
    // project the short way round instead of across the whole map.
    const dLonDeg = ((hit.lon - center.lon + 540) % 360) - 180;
    const eastKm = R * Math.cos(toRad(center.lat)) * toRad(dLonDeg);
    const northKm = R * toRad(hit.lat - center.lat);
    const distanceKm = haversineKm(center.lat, center.lon, hit.lat, hit.lon);
    const bearingDeg =
      distanceKm === 0
        ? null
        : ((Math.atan2(eastKm, northKm) * 180) / Math.PI + 360) % 360;
    valid.push({
      index, name, lat: hit.lat, lon: hit.lon,
      eastKm, northKm, distanceKm, bearingDeg,
      directionLabel:
        bearingDeg === null ? "検索地点と同じ位置" : bearingDirectionLabel(bearingDeg),
    });
  });

  const distances = valid.map((v) => v.distanceKm).sort((a, b) => a - b);
  const maxDistanceKm = distances.length ? distances[distances.length - 1] : 0;
  let targetKm = maxDistanceKm;
  let cappedByRadius = false;
  let cappedByOutlier = false;
  if (maxRadiusKm !== undefined && targetKm > maxRadiusKm) {
    targetKm = maxRadiusKm;
    cappedByRadius = true;
  } else if (distances.length >= 4) {
    const upperQuartileKm = distances[Math.floor((distances.length - 1) * 0.75)];
    if (upperQuartileKm > 0 && maxDistanceKm > 4 * upperQuartileKm) {
      targetKm = 2 * upperQuartileKm;
      cappedByOutlier = true;
    }
  }
  const { scaleKm, rings } = schematicScale(targetKm);

  const pointsByCoords = new Map();
  const entries = [];
  for (const v of valid) {
    const rawX = v.eastKm / scaleKm;
    const rawY = -v.northKm / scaleKm;
    const radius = Math.hypot(rawX, rawY);
    const clamped = radius > 1;
    const x = clamped ? rawX / radius : rawX;
    const y = clamped ? rawY / radius : rawY;
    entries.push({
      index: v.index, name: v.name, distanceKm: v.distanceKm,
      bearingDeg: v.bearingDeg, directionLabel: v.directionLabel,
      clamped, excluded: false,
    });
    const key = `${v.lat},${v.lon}`;
    const existing = pointsByCoords.get(key);
    if (existing) {
      existing.indices.push(v.index);
      existing.names.push(v.name);
    } else {
      pointsByCoords.set(key, {
        indices: [v.index], names: [v.name], x, y,
        distanceKm: v.distanceKm, bearingDeg: v.bearingDeg,
        directionLabel: v.directionLabel, clamped,
        atCenter: v.distanceKm === 0,
      });
    }
  }
  for (const e of excluded) {
    entries.push({
      index: e.index, name: e.name, distanceKm: null, bearingDeg: null,
      directionLabel: "方角不明", clamped: false, excluded: true,
      reason: e.reason,
    });
  }
  entries.sort((a, b) => a.index - b.index);

  return {
    scaleKm, rings,
    points: [...pointsByCoords.values()],
    entries, excluded, cappedByRadius, cappedByOutlier,
  };
}

/**
 * Text alternative for the schematic map, one line per result in
 * list order, so direction/distance are available without seeing
 * the drawing. Clamped and excluded hits say so explicitly.
 */
export function formatSchematicMapText(map) {
  return (map?.entries ?? []).map((entry) => {
    if (entry.excluded) return `${entry.index}. ${entry.name}: ${entry.reason}`;
    const where =
      entry.bearingDeg === null
        ? "検索地点と同じ位置"
        : `検索地点から${entry.directionLabel}の方向`;
    const clampedNote = entry.clamped
      ? "（模式図では外側の円の縁に寄せて表示しています。実際の直線距離はこの値です）"
      : "";
    return `${entry.index}. ${entry.name}: ${where}、直線距離 ${formatDistance(entry.distanceKm)}${clampedNote}`;
  });
}

/**
 * Pet-accompaniment （ペット同行避難） overlay — same fail-closed
 * semantics as @safety-kit-jp/data (parsePetStatusOverlay /
 * petStatusForShelter), reimplemented dependency-free for the browser:
 * - Only "allowed" / "not-allowed" records backed by an official
 *   source (name + URL + verification date) are stored. "unknown" is
 *   never stored; it is the derived status of every shelter with no
 *   matching record, and must never be presented as not-allowed.
 * - Matching prefers the 全国共通避難所・避難場所ID (commonId). Without
 *   it, a record matches only on exact name + coordinates within
 *   0.5 km.
 * - If matching records disagree, the status is "unknown".
 * - A malformed overlay throws (parsePetStatusOverlay) instead of
 *   being silently treated as "no data": the caller shows the pet
 *   status as unknown/取得失敗 and keeps shelter search working.
 */
function isNonEmptyString(v) {
  // Control characters other than tab/LF/CR never appear in sourced
  // overlay text (data parity, Q-09 slice 55).
  return typeof v === "string" && v.trim().length > 0 &&
    !hasDisallowedTextControl(v);
}

const DISASTER_TYPE_IDS = DISASTER_TYPES.map((t) => t.id);

function isRealDateString(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function isRealMonthOrDateString(v) {
  if (isRealDateString(v)) return true;
  if (typeof v !== "string" || !/^\d{4}-\d{2}$/.test(v)) return false;
  const month = Number(v.slice(5, 7));
  return month >= 1 && month <= 12;
}

function isDisasterTypeList(v) {
  return (
    Array.isArray(v) && v.length > 0 &&
    v.every((t) => DISASTER_TYPE_IDS.includes(t)) &&
    new Set(v).size === v.length
  );
}

function isValidPetScope(r) {
  if (r.disasterTypes !== undefined && !isDisasterTypeList(r.disasterTypes)) {
    return false;
  }
  if (
    r.notAllowedDisasterTypes !== undefined &&
    (!isDisasterTypeList(r.notAllowedDisasterTypes) ||
      r.status !== "allowed" ||
      (Array.isArray(r.disasterTypes) &&
        r.notAllowedDisasterTypes.some((t) => r.disasterTypes.includes(t))))
  ) {
    return false;
  }
  if (
    r.appliesTo !== undefined &&
    r.appliesTo !== "shelter" && r.appliesTo !== "emergency" &&
    r.appliesTo !== "both"
  ) {
    return false;
  }
  return true;
}

/**
 * Validate a parsed pet-status.json. Throws on any defect.
 * Returns { version: 1, records, coverage } where coverage counts the
 * sourced records ({ records, allowed, notAllowed }) so the UI can
 * disclose how sparse the overlay is.
 */
export function parsePetStatusOverlay(parsed) {
  const bad = (msg) => {
    throw new Error(`ペット同行データ（pet-status.json）の形式が不正です: ${msg}`);
  };
  if (typeof parsed !== "object" || parsed === null) bad("オブジェクトではありません");
  if (parsed.version !== 1) bad(`未対応の version です: ${parsed.version}`);
  if (!Array.isArray(parsed.records)) bad("records が配列ではありません");
  const seenCommonIds = new Set();
  parsed.records.forEach((r, i) => {
    const at = `records[${i}]`;
    if (typeof r !== "object" || r === null) bad(`${at} がオブジェクトではありません`);
    if (!isNonEmptyString(r.name)) bad(`${at}.name が空です`);
    for (const key of ["commonId", "prefecture", "municipality", "note"]) {
      if (r[key] !== undefined && !isNonEmptyString(r[key])) {
        bad(`${at}.${key} は空でない文字列が必要です`);
      }
    }
    if (r.status !== "allowed" && r.status !== "not-allowed") {
      bad(`${at}.status は "allowed" か "not-allowed" のみです（unknown は収録しません）`);
    }
    const hasId = isNonEmptyString(r.commonId);
    const hasCoords = isValidCoordinates(r.lat, r.lon);
    if (!hasId && !hasCoords) {
      bad(`${at} には commonId か有効な lat/lon が必要です`);
    }
    if (hasId) {
      if (seenCommonIds.has(r.commonId)) bad(`commonId が重複しています: ${r.commonId}`);
      seenCommonIds.add(r.commonId);
    }
    if (!isValidPetScope(r)) {
      bad(`${at} の適用範囲（disasterTypes / notAllowedDisasterTypes / appliesTo）が不正です`);
    }
    const src = r.source;
    if (
      typeof src !== "object" || src === null ||
      !isNonEmptyString(src.name) ||
      !isNonEmptyString(src.url) || !/^https?:\/\//.test(src.url) ||
      !isRealDateString(src.retrievedAt)
    ) {
      bad(`${at}.source には出典名・http(s) URL・実在する取得日 retrievedAt（YYYY-MM-DD）が必要です`);
    }
    if (src.updatedAt !== undefined && !isRealMonthOrDateString(src.updatedAt)) {
      bad(`${at}.source.updatedAt は実在する日付（YYYY-MM-DD）か月（YYYY-MM）が必要です`);
    }
  });
  const records = parsed.records;
  return {
    version: 1,
    records,
    coverage: {
      records: records.length,
      allowed: records.filter((r) => r.status === "allowed").length,
      notAllowed: records.filter((r) => r.status === "not-allowed").length,
    },
  };
}

/**
 * Resolve one shelter's pet-accompaniment status from overlay records.
 * Mirrors @safety-kit-jp/data petStatusForShelter, including the
 * structured scope cross-check: `shelter.kind` and
 * `context.disasterType` decide applicability, so an earthquake-only
 * （風水害時×） facility never resolves to "allowed" in a flood
 * search. Outside the stated scope is "unknown", except a disaster
 * type the source explicitly marks not-allowed.
 */
export function petStatusForShelter(shelter, records, context) {
  const unknown = { status: "unknown" };
  if (
    typeof shelter !== "object" || shelter === null ||
    typeof shelter.name !== "string" ||
    (shelter.commonId !== undefined && typeof shelter.commonId !== "string") ||
    (shelter.kind !== undefined &&
      shelter.kind !== "emergency" && shelter.kind !== "shelter") ||
    !Array.isArray(records) ||
    (context !== undefined &&
      (typeof context !== "object" || context === null ||
        (context.disasterType !== undefined &&
          !DISASTER_TYPE_IDS.includes(context.disasterType))))
  ) {
    return unknown;
  }
  const usable = records.filter(
    (r) =>
      typeof r === "object" && r !== null &&
      isNonEmptyString(r.name) &&
      (r.commonId === undefined || isNonEmptyString(r.commonId)) &&
      (r.prefecture === undefined || isNonEmptyString(r.prefecture)) &&
      (r.municipality === undefined || isNonEmptyString(r.municipality)) &&
      (r.note === undefined || isNonEmptyString(r.note)) &&
      (r.status === "allowed" || r.status === "not-allowed") &&
      isValidPetScope(r) &&
      typeof r.source === "object" && r.source !== null &&
      isNonEmptyString(r.source.name) &&
      isNonEmptyString(r.source.url) &&
      isNonEmptyString(r.source.retrievedAt) &&
      (r.source.updatedAt === undefined || isNonEmptyString(r.source.updatedAt)),
  );
  if (usable.length !== records.length) {
    const usableSet = new Set(usable);
    const malformedMatches = records.some(
      (r) =>
        !usableSet.has(r) &&
        typeof r === "object" && r !== null &&
        ((shelter.commonId && r.commonId === shelter.commonId) ||
          r.name === shelter.name),
    );
    if (malformedMatches) return unknown;
  }
  let matches = shelter.commonId
    ? usable.filter((r) => r.commonId === shelter.commonId)
    : [];
  if (matches.length === 0) {
    if (!Number.isFinite(shelter.lat) || !Number.isFinite(shelter.lon)) {
      return unknown;
    }
    matches = usable.filter((r) => {
      if (r.commonId || r.name !== shelter.name) return false;
      if (typeof r.lat !== "number" || typeof r.lon !== "number") return false;
      const dKm = Math.hypot(
        (r.lat - shelter.lat) * 111.0,
        (r.lon - shelter.lon) * 91.0,
      );
      return dKm <= 0.5;
    });
  }
  const disasterType = context?.disasterType;
  const resolved = [];
  for (const m of matches) {
    if (m.appliesTo !== undefined && m.appliesTo !== "both") {
      if (shelter.kind !== m.appliesTo) continue;
    }
    if (disasterType !== undefined) {
      if (m.notAllowedDisasterTypes?.includes(disasterType)) {
        resolved.push({ record: m, status: "not-allowed" });
        continue;
      }
      if (m.disasterTypes !== undefined && !m.disasterTypes.includes(disasterType)) {
        continue;
      }
    }
    resolved.push({ record: m, status: m.status });
  }
  if (resolved.length === 0) return unknown;
  if (new Set(resolved.map((r) => r.status)).size > 1) return unknown;
  const scopeKey = (r) =>
    JSON.stringify([
      r.disasterTypes ?? null,
      r.notAllowedDisasterTypes ?? null,
      r.appliesTo ?? null,
    ]);
  if (new Set(resolved.map((r) => scopeKey(r.record))).size > 1) {
    return unknown;
  }
  const m = resolved[0].record;
  return {
    status: resolved[0].status,
    source: m.source,
    note: m.note,
    ...(m.disasterTypes ? { disasterTypes: m.disasterTypes } : {}),
    ...(m.notAllowedDisasterTypes
      ? { notAllowedDisasterTypes: m.notAllowedDisasterTypes }
      : {}),
    ...(m.appliesTo ? { appliesTo: m.appliesTo } : {}),
  };
}

/** Japanese label for a pet status; unknown is never shown as 不可. */
export function petStatusLabel(status) {
  if (status === "allowed") return "可";
  if (status === "not-allowed") return "不可";
  return "不明";
}

/**
 * Human-readable scope of a sourced pet status, e.g.
 * "地震時のみ（洪水・…時は不可）／指定避難所のみ". Empty string when
 * the source stated no restriction. Presenters must show this next
 * to 可/不可 so a conditional status never reads as unconditional.
 */
export function petScopeLabel(pet) {
  if (typeof pet !== "object" || pet === null) return "";
  const label = (id) => DISASTER_TYPES.find((t) => t.id === id)?.label ?? id;
  const parts = [];
  if (Array.isArray(pet.disasterTypes) && pet.disasterTypes.length > 0) {
    parts.push(`${pet.disasterTypes.map(label).join("・")}時のみ`);
  }
  if (
    Array.isArray(pet.notAllowedDisasterTypes) &&
    pet.notAllowedDisasterTypes.length > 0
  ) {
    parts.push(`${pet.notAllowedDisasterTypes.map(label).join("・")}時は不可`);
  }
  if (pet.appliesTo === "shelter") parts.push("指定避難所のみ");
  if (pet.appliesTo === "emergency") parts.push("指定緊急避難場所のみ");
  return parts.join("／");
}

/**
 * Address geocoding (online only, explicit user action).
 *
 * Mirrors @safety-kit-jp/core geocode.ts semantics — the PWA is
 * dependency-free vanilla JS, so the pure parse/selection logic is
 * ported here and must stay in sync. Direct CSIS Simple Geocoding
 * experiment (東京大学空間情報科学研究センター): the visible
 * "CSISシンプルジオコーディング実験を利用" notice with a link to
 * https://geocode.csis.u-tokyo.ac.jp/ is shown in the UI. iConf=4
 * (same-name ambiguity) and iConf=3 (only a coarse level matched;
 * lower levels may not match) never auto-select a candidate; only
 * iConf=5 goes through the exact/safe-containment selection.
 * Anything else is "ambiguous" and the user picks explicitly.
 *
 * Privacy: the typed address string is sent to CSIS only when the
 * user presses the address-search button. Coordinates/geolocation
 * are never sent, address/result are never stored, and the service
 * worker does not handle or cache cross-origin requests. The
 * experiment may stop without notice; failures are reported, never
 * papered over with a guessed coordinate.
 */
export const CSIS_GEOCODING_URL =
  "https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi";
export const CSIS_GEOCODING_HOME_URL = "https://geocode.csis.u-tokyo.ac.jp/";
export const CSIS_GEOCODING_SOURCE_NAME =
  "CSISシンプルジオコーディング実験を利用（東京大学空間情報科学研究センター）";

const KANJI_DIGITS = {
  "一": 1, "二": 2, "三": 3, "四": 4, "五": 5,
  "六": 6, "七": 7, "八": 8, "九": 9,
};

function kanjiNumeralToNumber(run) {
  let total = 0;
  let current = 0;
  for (const ch of run) {
    if (ch in KANJI_DIGITS) {
      current = KANJI_DIGITS[ch];
    } else if (ch === "十" || ch === "百" || ch === "千") {
      const unit = ch === "十" ? 10 : ch === "百" ? 100 : 1000;
      total += (current === 0 ? 1 : current) * unit;
      current = 0;
    } else {
      return undefined;
    }
  }
  return total + current;
}

/** Normalize an address/title for match comparison only (core parity). */
export function normalizeAddressForMatch(value) {
  let s = String(value).normalize("NFKC").toLowerCase();
  s = s.replace(/[\s、,，・]/g, "");
  s = s.replace(/[‐‑‒–—―]/g, "-");
  s = s.replace(/[一二三四五六七八九十百千]+(?=丁目|番地|番|号)/g, (run) => {
    const n = kanjiNumeralToNumber(run);
    return n === undefined ? run : String(n);
  });
  // Unify 丁目・番地・番 notation with hyphen notation (core parity),
  // limited to address positions so place names like 三番町 keep 番.
  s = s.replace(/(\d)(?:丁目|番地|番)(?=\d|$)/g, "$1-");
  s = s.replace(/(\d)号$/, "$1");
  s = s.replace(/-+$/, "");
  return s;
}

/**
 * Explicit address suffixes (丁目/番地/番/号, 番地 canonicalized to
 * 番) in order. A suffix counts only in address position — followed
 * by a digit, a kanji numeral, a hyphen, or the end — so place
 * names like 三番町 or building names like 1号館 contribute none.
 * Normalization erases these suffixes, so 高島2丁目, 高島2番 and
 * 高島2 all normalize to 高島2; comparing the explicit suffixes
 * keeps a 丁目 query from auto-adopting a 番 candidate (and vice
 * versa), while a bare/hyphen form (no explicit suffix) stays
 * compatible with either, preserving 綱島西4-12-18 =
 * 綱島西四丁目12番18号.
 */
function explicitAddressSuffixes(value) {
  const s = String(value).normalize("NFKC").replace(/[\u2010-\u2015]/g, "-");
  const suffixes = [];
  for (const m of s.matchAll(
    /(?:\d+|[一二三四五六七八九十百千]+)(丁目|番地|番|号)(?=\d|[一二三四五六七八九十百千]|-|$)/g,
  )) {
    suffixes.push(m[1] === "番地" ? "番" : m[1]);
  }
  return suffixes;
}

/** True unless both sides state explicit suffixes that disagree. */
function suffixesCompatible(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const ADDRESS_DETAIL_REMAINDER =
  /^(\d+丁目)?\d*(番地|番|号)?(-\d+(番地|番|号)?)*$/;
const PREFECTURE_ONLY = /^(北海道|東京都|大阪府|京都府|.{2,3}県)$/;

function isSafeContainment(q, t, querySuffixes = [], titleSuffixes = []) {
  if (t.length === 0 || q.length === 0) return false;
  if (!suffixesCompatible(querySuffixes, titleSuffixes)) return false;
  if (q.startsWith(t)) {
    const rest = q.slice(t.length);
    // Digit-boundary guard: suffix erasure can leave a coarse title
    // ending in a bare digit (綱島西一丁目 -> 綱島西1); if the
    // remainder also starts with a digit, the prefix match cut
    // through a number (query 綱島西12-3-4, remainder "2-3-4") and
    // the title is a different address, not a coarser level of it.
    if (/\d$/.test(t) && /^\d/.test(rest)) return false;
    return /\d/.test(rest) && ADDRESS_DETAIL_REMAINDER.test(rest);
  }
  if (t.endsWith(q)) {
    return PREFECTURE_ONLY.test(t.slice(0, t.length - q.length));
  }
  return false;
}

/**
 * Decide whether one candidate may be picked automatically (core
 * parity, fail-closed). Returns { kind: "exact" | "normalized-match"
 * | "single", candidate } or { kind: "ambiguous", candidates }.
 */
export function selectGeocodeCandidate(query, candidates) {
  const q = normalizeAddressForMatch(query);
  const querySuffixes = explicitAddressSuffixes(query);
  const exact = candidates.filter(
    (c) =>
      normalizeAddressForMatch(c.title) === q &&
      suffixesCompatible(querySuffixes, explicitAddressSuffixes(c.title)),
  );
  if (exact.length === 1) return { kind: "exact", candidate: exact[0] };
  if (exact.length > 1) return { kind: "ambiguous", candidates };
  const containment = candidates.filter((c) =>
    isSafeContainment(
      q,
      normalizeAddressForMatch(c.title),
      querySuffixes,
      explicitAddressSuffixes(c.title),
    ),
  );
  if (containment.length === 1) {
    return candidates.length === 1
      ? { kind: "single", candidate: containment[0] }
      : { kind: "normalized-match", candidate: containment[0] };
  }
  return { kind: "ambiguous", candidates };
}

/**
 * Decode XML text in a SINGLE pass (core parity): CDATA content is
 * literal and a decoded "&" is never re-scanned, so "&#38;lt;" /
 * "&amp;lt;" stay "&lt;" instead of double-decoding to "<".
 * Numeric character references outside the XML 1.0 character range
 * throw a user-facing Error (parse failure), never a raw RangeError
 * from String.fromCodePoint.
 */
// Same application policy as core: DEL/C1, every Bidi_Control
// character, and invisible format characters (all XML-legal).
const DISALLOWED_XML_DISPLAY_CONTROL = /[\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\ud800-\udfff\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u;
const XML_VALIDATION_TOKEN = new RegExp(
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|&#x([0-9a-fA-F]+);|&#(\d+);|&(?!(?:lt|gt|quot|apos|amp);)/u.source +
    "|" + DISALLOWED_XML_DISPLAY_CONTROL.source,
  "gu",
);

function isAllowedXmlReference(cp) {
  const inXmlRange = cp === 0x9 || cp === 0xa || cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff);
  return inXmlRange && !DISALLOWED_XML_DISPLAY_CONTROL.test(String.fromCodePoint(cp));
}

function checkXmlDisplayText(text) {
  if (DISALLOWED_XML_DISPLAY_CONTROL.test(text)) {
    throw new Error("住所検索の応答形式が不正です（制御文字が含まれています）");
  }
}

/**
 * Reject raw XML-forbidden characters everywhere, including comments
 * and PIs. The later reference and display scan skips inert metadata,
 * but the legacy regex extractor separately checks every field it reads.
 * This function does not validate the XML document structure.
 */
function validateXmlCharacterReferences(xml) {
  // A single leading BOM is a file signature, not displayed text.
  if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(xml)) {
    throw new Error("住所検索の応答形式が不正です（制御文字が含まれています）");
  }
  xml.replace(
    XML_VALIDATION_TOKEN,
    (part, hex, dec) => {
      if (part.startsWith("<!--") || part.startsWith("<?")) return part;
      checkXmlDisplayText(part);
      if (part === "&") {
        throw new Error("住所検索の応答形式が不正です（文字参照が不正です）");
      }
      if (hex !== undefined || dec !== undefined) {
        const cp = parseInt(hex ?? dec, hex !== undefined ? 16 : 10);
        if (!isAllowedXmlReference(cp)) {
          throw new Error("住所検索の応答形式が不正です（文字参照が範囲外です）");
        }
      }
      return part;
    },
  );
}

function decodeXmlText(value) {
  const named = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
  return value
    .replace(
      /<!\[CDATA\[([\s\S]*?)\]\]>|&#x([0-9a-fA-F]+);|&#(\d+);|&(lt|gt|quot|apos|amp);/g,
      (_m, cdata, hex, dec, name) => {
        if (cdata !== undefined) return cdata;
        if (name !== undefined) return named[name];
        const cp = parseInt(hex ?? dec, hex !== undefined ? 16 : 10);
        if (!isAllowedXmlReference(cp)) {
          throw new Error("住所検索の応答形式が不正です（文字参照が範囲外です）");
        }
        return String.fromCodePoint(cp);
      },
    )
    .trim();
}

/**
 * Strict decimal number for CSIS numeric fields (core parity):
 * Number("") === 0 and Number("0x23") === 35 must never turn an
 * empty/hex coordinate into a real one.
 */
const STRICT_DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
function parseStrictDecimal(text) {
  if (typeof text !== "string" || !STRICT_DECIMAL.test(text)) return NaN;
  return Number(text);
}

/** CSIS geocodes Japanese addresses; outside Japan's extent (incl.
 * remote islands) is a broken/sentinel response, never a place. */
function isJapanCoordinate(lat, lon) {
  return lat >= 20 && lat <= 47 && lon >= 122 && lon <= 154;
}
function xmlTagText(block, tag) {
  const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  if (m === null) return undefined;
  // Inline comments or PIs can remain literal in this legacy read. Do
  // not allow controls just because the outer XML reference scan skipped them.
  checkXmlDisplayText(m[1]);
  return decodeXmlText(m[1]);
}

/**
 * Parse the expected CSIS Simple Geocoding XML response fields.
 * Reference validation is shared in intent with core; field extraction
 * still uses the existing tag matcher rather than a full XML parser.
 * Missing/invalid iConf and unusable candidates fail closed;
 * coordinates are never fabricated and sentinel/out-of-range
 * coordinates are dropped. Returns
 * { query, candidates, selection, confidence, caution? }.
 */
export function parseGeocodeResponseBytes(bytes, query) {
  // XML validation owns the single leading BOM; never strip one here.
  return parseGeocodeResponse(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), query);
}

export function parseGeocodeResponse(xmlText, query) {
  if (typeof xmlText !== "string" || !/<results[\s>]/.test(xmlText)) {
    throw new Error("住所検索の応答を読み取れませんでした（XML形式ではありません）");
  }
  validateXmlCharacterReferences(xmlText);
  const geodetic = xmlTagText(xmlText, "geodetic");
  if (geodetic !== undefined && geodetic !== "" && geodetic !== "wgs1984") {
    throw new Error("住所検索の応答形式が不正です（測地系が想定と異なります）");
  }
  const iConfText = xmlTagText(xmlText, "iConf");
  const confidence = parseStrictDecimal(iConfText);
  if (confidence !== 3 && confidence !== 4 && confidence !== 5) {
    throw new Error("住所検索の応答形式が不正です（iConfがありません）");
  }
  const blocks = [...xmlText.matchAll(/<candidate>([\s\S]*?)<\/candidate>/g)].map((m) => m[1]);
  if (blocks.length === 0) {
    throw new Error(
      "住所の候補が見つかりませんでした。都道府県から詳しく指定するか、緯度・経度を手入力してください",
    );
  }
  const candidates = [];
  const seen = new Set();
  for (const block of blocks) {
    const address = xmlTagText(block, "address");
    const lonText = xmlTagText(block, "longitude");
    const latText = xmlTagText(block, "latitude");
    if (!address || lonText === undefined || latText === undefined) continue;
    const title = address.split("/").map((part) => part.trim()).filter(Boolean).join("");
    const lon = parseStrictDecimal(lonText);
    const lat = parseStrictDecimal(latText);
    if (!title || !isValidCoordinates(lat, lon) || !isJapanCoordinate(lat, lon)) continue;
    const iLvlText = xmlTagText(block, "iLvl");
    let level;
    if (iLvlText !== undefined && iLvlText !== "") {
      level = parseStrictDecimal(iLvlText);
      if (!Number.isInteger(level) || level < 1 || level > 8) continue;
    }
    const candidate = { title, lat, lon, ...(level !== undefined ? { level } : {}) };
    const key = `${candidate.title}\0${candidate.lat}\0${candidate.lon}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }
  if (candidates.length === 0) {
    throw new Error("住所検索の応答に使える候補がありませんでした");
  }
  const caution =
    confidence === 3
      ? "住所の一部（下位の地名・番地など）が一致していない可能性があります（CSIS iConf=3）。候補を確認してください。"
      : confidence === 4
        ? "同名の候補があり曖昧です（CSIS iConf=4）。先頭候補を無条件に採用せず、候補を確認してください。"
        : undefined;
  return {
    query, candidates, confidence, ...(caution ? { caution } : {}),
    selection: confidence === 5
      ? selectGeocodeCandidate(query, candidates)
      : { kind: "ambiguous", candidates },
  };
}

/**
 * Prefecture whose name prefixes a candidate title, or null. Used to
 * switch the dataset selection to the matched prefecture (disclosed
 * in the UI) instead of searching the wrong prefecture's data.
 */
export function prefectureForTitle(title) {
  if (typeof title !== "string") return null;
  return PREFECTURES.find((p) => title.startsWith(p.name)) ?? null;
}

/**
 * Hazard coloring at a coordinate (online only, explicit button press).
 *
 * Mirrors @safety-kit-jp/core hazard.ts semantics: raster tiles from
 * the Hazard Map Portal open data (GSI), one tile per layer at zoom
 * 17, read the pixel for the coordinate. Fail-closed: "not-colored"
 * and "no-tile" NEVER mean safe — coverage is partial and a missing
 * tile cannot be distinguished from "no hazard area in this tile".
 * Legend interpretation (inundation-depth band / landslide zone kind)
 * only on an exact opaque legend-color match, exactly as core; any
 * other color is left uninterpreted rather than guessed. Landslide
 * layers are opt-in (terms) and the inland-flood layer is opt-in
 * (only 65 municipalities listed, 0-0.1m not drawn, river flooding /
 * storm surge out of scope), so neither is judged by default and
 * both notices are always shown.
 *
 * Privacy: fetching a tile sends its z/x/y to disaportaldata.gsi.go.jp,
 * which reveals the approximate area (a zoom-17 tile is a few hundred
 * metres across) but not the exact coordinate or pixel. That is why
 * this runs only on an explicit button press, is disclosed in the UI,
 * and results are never stored or cached (the service worker does not
 * handle cross-origin requests). Offline it is simply unavailable.
 */
export const HAZARD_OPENDATA_URL =
  "https://disaportal.gsi.go.jp/hazardmap/copyright/opendata.html";
export const HAZARD_SOURCE_NAME = "ハザードマップポータルサイト（国土地理院）";
export const HAZARD_DISCLAIMER =
  "出典：ハザードマップポータルサイト（国土地理院）のオープンデータ配信タイルをもとに" +
  "safety-kit-jp が加工して作成（座標に対応する画素の着色判定と凡例区分への変換）。" +
  "掲載範囲は都道府県・市町村により異なり、着色なし・タイルなしは安全を意味しません。" +
  "最新の詳細は各市町村のハザードマップをご確認ください。";
export const LANDSLIDE_HAZARD_LAYER_IDS = [
  "landslide-debris-flow",
  "landslide-steep-slope",
  "landslide-landslide",
];
export const LANDSLIDE_EXCLUDED_NOTICE =
  "土砂災害3レイヤーは未判定です（不明。安全を意味しません）。土砂災害警戒区域データは国土数値情報の規約と各都道府県の条件への同意が必要で、神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開（条件本文は未確認）のため、既定では無効です。有効化する場合は利用条件を確認してください。";
export const LANDSLIDE_INCLUDED_NOTICE =
  "土砂災害3レイヤーを含みます。土砂災害警戒区域データは国土数値情報の規約と各都道府県の条件への同意が必要です（神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開で、商用・再配信の可否は都道府県により異なります）。利用条件を確認したうえで利用してください。";
export const INLAND_FLOOD_HAZARD_LAYER_ID = "inland-flood";
export const INLAND_FLOOD_EXCLUDED_NOTICE =
  "内水（雨水出水）浸水想定レイヤーは未判定です（不明。安全を意味しません）。掲載は65市町村のみ（2026-12-12に公式ページで確認）でカバレッジが狭いため、既定では判定せず明示選択時のみ判定します。";
export const INLAND_FLOOD_INCLUDED_NOTICE =
  "内水（雨水出水）浸水想定レイヤーを含みます。掲載は65市町村のみ（2026-12-12に公式ページで確認）で、浸水深0m〜0.1mの範囲は表示されず、河川の氾濫・高潮等による浸水は考慮されていません。着色なし・タイルなしは安全を意味しません。";
/**
 * Layers to judge: landslide and inland-flood only on explicit
 * opt-in (core parity). Default is flood / tsunami / storm-surge.
 */
export function hazardLayersFor(includeLandslide, includeInlandFlood) {
  return HAZARD_LAYERS.filter(
    (l) =>
      (includeLandslide === true ||
        !LANDSLIDE_HAZARD_LAYER_IDS.includes(l.id)) &&
      (includeInlandFlood === true || l.id !== INLAND_FLOOD_HAZARD_LAYER_ID),
  );
}

/** Inland-flood notice matching what was judged (core parity). */
export function inlandFloodNoticeForLayers(selectedLayerIds) {
  return Array.isArray(selectedLayerIds) &&
    selectedLayerIds.includes(INLAND_FLOOD_HAZARD_LAYER_ID)
    ? INLAND_FLOOD_INCLUDED_NOTICE
    : INLAND_FLOOD_EXCLUDED_NOTICE;
}

/**
 * Landslide notice that matches what was actually judged (core
 * parity): all 3 judged, none judged (with the opt-in-but-not-
 * selected case called out), or a partial subset naming the judged
 * layers and the rest as 未判定. Never claims all 3 are included
 * when only some were judged.
 */
export function landslideNoticeForLayers(selectedLayerIds, includeLandslide) {
  const judged = HAZARD_LAYERS.filter(
    (l) => LANDSLIDE_HAZARD_LAYER_IDS.includes(l.id) &&
      selectedLayerIds.includes(l.id),
  );
  const unjudged = HAZARD_LAYERS.filter(
    (l) => LANDSLIDE_HAZARD_LAYER_IDS.includes(l.id) &&
      !selectedLayerIds.includes(l.id),
  );
  if (unjudged.length === 0) return LANDSLIDE_INCLUDED_NOTICE;
  if (judged.length === 0) {
    if (includeLandslide === true) {
      return "土砂災害3レイヤーは未判定です（土砂レイヤーの利用は有効化されていますが、判定対象のレイヤーに土砂災害レイヤーが含まれていないため判定していません。不明。安全を意味しません）。土砂災害警戒区域データは国土数値情報の規約と各都道府県の条件への同意が必要です（神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開で、商用・再配信の可否は都道府県により異なります）。利用条件を確認したうえで利用してください。";
    }
    return LANDSLIDE_EXCLUDED_NOTICE;
  }
  const names = (layers) => layers.map((l) => `「${l.labelJa}」`).join("・");
  return `土砂災害レイヤーのうち判定したのは${names(judged)}のみです。残りの${names(unjudged)}は未判定です（不明。安全を意味しません）。土砂災害警戒区域データは国土数値情報の規約と各都道府県の条件への同意が必要です（神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開で、商用・再配信の可否は都道府県により異なります）。利用条件を確認したうえで利用してください。`;
}
export const HAZARD_TILE_SIZE_PX = 256;
export const HAZARD_ZOOM = 17;

/** Same layers / official names / tile templates as core HAZARD_LAYERS. */
export const HAZARD_LAYERS = [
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
];

/**
 * Slippy-map tile + pixel for a coordinate (core tilePixelForLatLon
 * parity). Returns null on invalid input instead of guessing.
 */
export function hazardTilePixelForLatLon(lat, lon, zoom = HAZARD_ZOOM) {
  if (!Number.isFinite(lat) || lat < -85.05112878 || lat > 85.05112878) {
    return null;
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) return null;
  if (!Number.isInteger(zoom) || zoom < 2 || zoom > 17) return null;
  const n = 2 ** zoom;
  const xFloat = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const yFloat =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  const tileX = Math.min(Math.floor(xFloat), n - 1);
  const tileY = Math.min(Math.max(Math.floor(yFloat), 0), n - 1);
  return {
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
  };
}

/** Tile URL for a known layer, or null for unknown layer / bad tile. */
export function hazardTileUrl(layer, tile) {
  const known = HAZARD_LAYERS.find((l) => l.id === layer?.id);
  if (!known || known.urlTemplate !== layer.urlTemplate) return null;
  if (
    !tile ||
    !Number.isInteger(tile.zoom) || tile.zoom < 2 || tile.zoom > 17 ||
    !Number.isInteger(tile.tileX) || tile.tileX < 0 ||
    !Number.isInteger(tile.tileY) || tile.tileY < 0
  ) {
    return null;
  }
  return known.urlTemplate
    .replace("{z}", String(tile.zoom))
    .replace("{x}", String(tile.tileX))
    .replace("{y}", String(tile.tileY));
}

const depthBand = (labelJa, minMeters, maxMeters) => ({
  labelJa,
  minMeters,
  maxMeters,
});

// Official inundation-depth legend palette (core DEPTH_BANDS parity).
// Flood / storm-surge municipalities publish standard or detailed
// legends where two colors differ, so those use the wider band that is
// true under both; tsunami is always the detailed 8-band legend.
// Inland-flood has its own legend (img/naisui_legend.png): same RGB
// values, but 255,255,179 = 0.1-0.3m and 247,245,169 = 0.1-0.5m
// (0-0.1m is not drawn), so its low bands differ from flood.
const DEPTH_BANDS = [
  { rgb: [255, 255, 179], wide: depthBand("0.3m未満", 0, 0.3), detailed: depthBand("0.3m未満", 0, 0.3), inland: depthBand("0.1m以上0.3m未満", 0.1, 0.3) },
  { rgb: [247, 245, 169], wide: depthBand("0.5m未満", 0, 0.5), detailed: depthBand("0.3m以上0.5m未満", 0.3, 0.5), inland: depthBand("0.1m以上0.5m未満", 0.1, 0.5) },
  { rgb: [248, 225, 166], wide: depthBand("0.5m以上1.0m未満", 0.5, 1), detailed: depthBand("0.5m以上1.0m未満", 0.5, 1), inland: depthBand("0.5m以上1.0m未満", 0.5, 1) },
  { rgb: [255, 216, 192], wide: depthBand("0.5m以上3.0m未満", 0.5, 3), detailed: depthBand("1.0m以上3.0m未満", 1, 3), inland: depthBand("0.5m以上3.0m未満", 0.5, 3) },
  { rgb: [255, 183, 183], wide: depthBand("3.0m以上5.0m未満", 3, 5), detailed: depthBand("3.0m以上5.0m未満", 3, 5), inland: depthBand("3.0m以上5.0m未満", 3, 5) },
  { rgb: [255, 145, 145], wide: depthBand("5.0m以上10.0m未満", 5, 10), detailed: depthBand("5.0m以上10.0m未満", 5, 10), inland: depthBand("5.0m以上10.0m未満", 5, 10) },
  { rgb: [242, 133, 201], wide: depthBand("10.0m以上20.0m未満", 10, 20), detailed: depthBand("10.0m以上20.0m未満", 10, 20), inland: depthBand("10.0m以上20.0m未満", 10, 20) },
  { rgb: [220, 122, 220], wide: depthBand("20.0m以上", 20, null), detailed: depthBand("20.0m以上", 20, null), inland: depthBand("20.0m以上", 20, null) },
];

function isRgba(rgba) {
  return (
    rgba !== null && typeof rgba === "object" &&
    [rgba.r, rgba.g, rgba.b, rgba.a].every(
      (v) => Number.isInteger(v) && v >= 0 && v <= 255,
    )
  );
}

/**
 * Inundation-depth band for an exact opaque legend color, else
 * undefined (landslide layers, semi-transparent edge pixels, unknown
 * colors and malformed input are never guessed). Core parity.
 */
export function inundationDepthBandForPixel(layerId, rgba) {
  if (
    (layerId !== "flood-l2" && layerId !== "inland-flood" &&
      layerId !== "tsunami" && layerId !== "storm-surge-l2") ||
    !isRgba(rgba) || rgba.a !== 255
  ) {
    return undefined;
  }
  const entry = DEPTH_BANDS.find(
    (e) => e.rgb[0] === rgba.r && e.rgb[1] === rgba.g && e.rgb[2] === rgba.b,
  );
  if (layerId === "tsunami") return entry?.detailed;
  if (layerId === "inland-flood") return entry?.inland;
  return entry?.wide;
}

// Official landslide legend palettes per layer (core parity). The
// planned-zone dotted outline color is deliberately uninterpreted.
const LANDSLIDE_ZONES = {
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

/** Landslide warning-zone kind for an exact opaque legend color. */
export function landslideZoneForPixel(layerId, rgba) {
  if (!isRgba(rgba) || rgba.a !== 255) return undefined;
  const entry = LANDSLIDE_ZONES[layerId]?.find(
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

/**
 * User-facing label for one layer result:
 * { status: "colored"|"not-colored"|"no-tile"|"error", rgba?,
 *   depthBand?, landslideZone? }.
 * Never says "safe": absence of coloring is unknown, not safety.
 */
export function hazardResultLabel(result) {
  switch (result?.status) {
    case "colored":
      if (result.depthBand?.labelJa) {
        return `着色あり（浸水深 ${result.depthBand.labelJa}）`;
      }
      if (result.landslideZone?.labelJa) {
        return `着色あり（${result.landslideZone.labelJa}）`;
      }
      return "着色あり（凡例色と一致しないため区分は不明）";
    case "not-colored":
      return "着色なし（掲載データに着色が無いという意味で、安全を意味しません）";
    case "no-tile":
      return "タイルなし（不明。安全を意味しません）";
    default:
      return "取得失敗（不明）";
  }
}
