import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  VERIFY_PREFECTURES,
  parseCsvForVerify,
  verifyGeneration,
} from "../scripts/verify-data.mjs";

// Synthetic fixtures only: facility names/conditions below are invented
// for the reconciliation contract, not copied from the official data.
const EMERGENCY_HEADER =
  "NO,共通ID,都道府県名及び市町村名,施設・場所名,住所,洪水," +
  "崖崩れ、土石流及び地滑り,高潮,地震,津波,大規模な火事,内水氾濫,火山現象," +
  "指定避難所との住所同一,緯度,経度,備考";
const SHELTER_HEADER =
  "NO,共通ID,都道府県名及び市町村名,施設・場所名,住所," +
  "指定緊急避難場所との住所同一,その他市町村長が必要と認める事項," +
  "受入対象者,緯度,経度,備考";

// Two identical emergency rows (duplicate designations must survive as
// a multiset), one stated remark; one skipped out-of-bounds row.
const emergencyRow = (no, id, name, address, lat, lon, remarks) =>
  [no, id, "北海道札幌市", name, address,
    "1", "", "", "", "1", "", "", "", // 洪水 + 津波
    "1", lat, lon, remarks].join(",");
const emergencyCsv = [
  EMERGENCY_HEADER,
  emergencyRow(1, "E0000000000001", "合成センター", "北海道札幌市合成1-1",
    "43.060000", "141.350000", "津波時は3階以上"),
  emergencyRow(2, "E0000000000001", "合成センター", "北海道札幌市合成1-1",
    "43.060000", "141.350000", "津波時は3階以上"),
  emergencyRow(3, "E0000000000002", "範囲外", "北海道札幌市合成2-2",
    "0", "0", ""),
].join("\n") + "\n";

// Same common ID as the emergency rows but a shelter designation with
// its own conditions; a second shelter with blank condition fields.
const shelterCsv = [
  SHELTER_HEADER,
  "1,E0000000000001,北海道札幌市,合成センター,北海道札幌市合成1-1,1,,要配慮者,43.060000,141.350000,",
  "2,E0000000000003,北海道帯広市,合成高校,北海道帯広市合成3-3,0,,,42.920000,143.200000,洪水時は2階以上",
].join("\n") + "\n";

const retrievedAt = "2026-12-14T00:00:00.000Z";
const hokkaidoRows = () => [
  [0, "合成センター", "北海道札幌市合成1-1", 43.06, 141.35, 17, "札幌市",
    "E0000000000001", "津波時は3階以上", null, null],
  [0, "合成センター", "北海道札幌市合成1-1", 43.06, 141.35, 17, "札幌市",
    "E0000000000001", "津波時は3階以上", null, null],
  [1, "合成センター", "北海道札幌市合成1-1", 43.06, 141.35, 0, "札幌市",
    "E0000000000001", "", "要配慮者", ""],
  [1, "合成高校", "北海道帯広市合成3-3", 42.92, 143.2, 0, "帯広市",
    "E0000000000003", "洪水時は2階以上", "", ""],
];

function makeGeneration(mutate = () => {}) {
  const files = new Map();
  VERIFY_PREFECTURES.forEach((prefecture, i) => {
    const code = String(i + 1).padStart(2, "0");
    files.set(code, {
      prefecture,
      code,
      retrievedAt,
      rowFormatVersion: 2,
      rows: prefecture === "北海道" ? hokkaidoRows() : [],
    });
  });
  const manifest = {
    source: { name: "GSI" },
    retrievedAt,
    rowFormatVersion: 2,
    counts: { emergency: 2, shelter: 2, skippedEmergency: 1, skippedShelter: 0 },
    prefectureCounts: Object.fromEntries(
      VERIFY_PREFECTURES.map((p) => [p, p === "北海道" ? 4 : 0]),
    ),
  };
  const generation = { emergencyCsv, shelterCsv, manifest, files };
  mutate(generation);
  return generation;
}

test("exact generation reconciles, duplicates and conditions included", () => {
  const report = verifyGeneration(makeGeneration());
  assert.deepEqual(report.problems, []);
  assert.equal(report.ok, true);
  assert.deepEqual(report.counts, {
    emergency: { csvRows: 3, published: 2, skipped: 1 },
    shelter: { csvRows: 2, published: 2, skipped: 0 },
  });
  assert.deepEqual(report.conditionCounts.expected, {
    emergency: { remarks: 2, acceptedPersons: null, mayorNotes: null },
    shelter: { remarks: 1, acceptedPersons: 1, mayorNotes: 0 },
  });
  assert.equal(report.prefectures["北海道"].expected, 4);
});

test("independent verification still reconciles previously accepted condition text verbatim", () => {
  const remarks = "備考 \u1820\u180b\u2028別館\u20292階 a\u034f\u0301";
  const report = verifyGeneration(makeGeneration((generation) => {
    generation.emergencyCsv = generation.emergencyCsv.replaceAll("津波時は3階以上", remarks);
    for (const row of generation.files.get("01").rows.filter((row) => row[0] === 0)) {
      row[8] = remarks;
    }
  }));
  assert.deepEqual(report.problems, []);
  assert.equal(report.ok, true);
  assert.equal(report.conditionCounts.expected.emergency.remarks, 2);
});

test("control characters in manifest text fail verification (Q-09 slice 56)", () => {
  const report = verifyGeneration(
    makeGeneration(({ manifest }) => {
      manifest.source = { name: "GSI\u001b[2K", attribution: "出典\u0007" };
      manifest.prefectureCounts["未知\u001b県"] = 0;
    }),
  );
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) =>
    p.includes("manifest source or retrievedAt contains a disallowed control character")));
  assert.ok(report.problems.every((p) => !p.includes("\u001b") && !p.includes("\u0007")),
    "diagnostics echo no raw control characters");
});

test("malformed bundled text fails verification without echoing row contents", () => {
  const label = "fixture label";
  const report = verifyGeneration(
    makeGeneration(({ files }) => {
      files.get("01").rows[0][1] = label + "\u007f";
    }),
  );
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.includes("malformed row (disallowed control character)")));
  assert.ok(report.problems.every((p) => !p.includes(label) && !p.includes("\u007f")));
});

test("altered condition text is a mismatch, not a silent pass", () => {
  const report = verifyGeneration(
    makeGeneration(({ files }) => {
      files.get("01").rows[2][9] = "";
    }),
  );
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.includes("北海道")));
  assert.ok(
    report.problems.some((p) => p.includes("shelter.acceptedPersons")),
  );
});

test("dropping one of two identical rows breaks the multiset", () => {
  const report = verifyGeneration(
    makeGeneration(({ files }) => {
      files.get("01").rows.splice(1, 1);
    }),
  );
  assert.equal(report.ok, false);
  assert.equal(report.prefectures["北海道"].missing, 1);
});

test("a v1 generation fails closed: conditions were not collected", () => {
  const report = verifyGeneration(
    makeGeneration(({ manifest, files }) => {
      delete manifest.rowFormatVersion;
      for (const file of files.values()) {
        delete file.rowFormatVersion;
        file.rows = file.rows.map((row) => row.slice(0, 8));
      }
    }),
  );
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.includes("rowFormatVersion")));
});

test("manifest counts and generation timestamps must agree", () => {
  const report = verifyGeneration(
    makeGeneration(({ manifest, files }) => {
      manifest.counts.shelter = 3;
      manifest.prefectureCounts["北海道"] = 5;
      files.get("02").retrievedAt = "2026-12-01T00:00:00.000Z";
    }),
  );
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.includes("counts.shelter")));
  assert.ok(report.problems.some((p) => p.includes("prefectureCounts.北海道")));
  assert.ok(report.problems.some((p) => p.includes("青森県")));
});

test("missing/extra files and kind-invalid condition cells fail", () => {
  const report = verifyGeneration(
    makeGeneration(({ files }) => {
      files.set("47", null);
      files.set("48", { prefecture: "合成県", code: "48", rows: [] });
      files.get("01").rows[0][9] = "要配慮者";
    }),
  );
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.includes("沖縄県")));
  assert.ok(report.problems.some((p) => p.includes("unexpected prefecture file")));
  assert.ok(report.problems.some((p) => p.includes("null acceptedPersons")));
});

test("unrecognised disaster marker and bad headers are reported", () => {
  const badMarker = verifyGeneration({
    ...makeGeneration(),
    emergencyCsv: emergencyCsv.replace(",1,,,,1,,,,", ",○,,,,1,,,,"),
  });
  assert.equal(badMarker.ok, false);
  assert.ok(badMarker.problems.some((p) => p.includes("洪水")));

  const badHeader = verifyGeneration({
    ...makeGeneration(),
    shelterCsv: shelterCsv.replace("受入対象者", "対象者"),
  });
  assert.equal(badHeader.ok, false);
  assert.ok(badHeader.problems.some((p) => p.includes("shelter CSV header")));
});

test("independent CSV parser handles quotes, CRLF and truncation", () => {
  assert.deepEqual(
    parseCsvForVerify('a,b\r\n"x,""y""",z\n'),
    [["a", "b"], ['x,"y"', "z"]],
  );
  assert.throws(() => parseCsvForVerify('a\n"unterminated'), /quoted field/);
  // Control characters fail closed here too (Q-09 slice 53), so a
  // crafted bundle cannot reconcile against a poisoned source CSV.
  assert.throws(() => parseCsvForVerify("a,b\n1,体育館\u001b[2K\n"), /control character/);
  assert.throws(() => parseCsvForVerify("a,b\n1,体育館\u0085\n"), /control character/);
  assert.deepEqual(parseCsvForVerify('a,b\n1,"体育館\t別館"\n'), [["a", "b"], ["1", "体育館\t別館"]]);
});

test("the independent verifier's actual report records only a changed successful bundle", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsi-record-update-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { manifest, files } = makeGeneration();
  const manifestPath = join(dir, "manifest.json");
  const reportPath = join(dir, "report.json");
  const before = JSON.stringify(manifest);
  for (const [code, file] of files) writeFileSync(join(dir, `${code}.json`), JSON.stringify(file));
  writeFileSync(manifestPath, before);
  const emergency = join(dir, "emergency.csv");
  const shelter = join(dir, "shelter.csv");
  writeFileSync(emergency, emergencyCsv);
  writeFileSync(shelter, shelterCsv);
  const script = (name) => fileURLToPath(new URL("../scripts/" + name, import.meta.url));
  const verify = () => spawnSync(process.execPath, [
    script("verify-data.mjs"), "--emergency", emergency, "--shelter", shelter,
    "--data-dir", dir, "--json-out", reportPath,
  ], { encoding: "utf8" });
  const attemptedAt = manifest.retrievedAt;
  const record = (changed) => spawnSync(process.execPath, [
    script("record-update-check.mjs"), manifestPath, reportPath, attemptedAt, String(changed),
  ], { encoding: "utf8" });

  const verified = verify();
  assert.equal(verified.status, 0, verified.stderr);
  const noDiff = record(false);
  assert.equal(noDiff.status, 0, noDiff.stderr);
  assert.equal(readFileSync(manifestPath, "utf8"), before);
  const changed = record(true);
  assert.equal(changed.status, 0, changed.stderr);
  const stamped = readFileSync(manifestPath, "utf8");
  const { verifiedAt } = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.deepEqual(JSON.parse(stamped), {
    ...manifest, updateCheck: { status: "succeeded", attemptedAt, checkedAt: verifiedAt, changed: true },
  });
  // Independently verify the failure path with a corrupt prefecture.
  writeFileSync(join(dir, "01.json"), "{}");
  const mismatch = verify();
  assert.equal(mismatch.status, 1, mismatch.stderr);
  const rejected = record(true);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /no successful independent verification/);
  assert.equal(readFileSync(manifestPath, "utf8"), stamped);
});

test("verify-data CLI catches unexpected prefecture files and malformed source bytes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsi-verify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { manifest, files } = makeGeneration();
  for (const [code, file] of files) writeFileSync(join(dir, `${code}.json`), JSON.stringify(file));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "pet-status.json"), "{}");
  const emergency = join(dir, "emergency.csv");
  const shelter = join(dir, "shelter.csv");
  writeFileSync(emergency, emergencyCsv);
  writeFileSync(shelter, shelterCsv);
  const run = () => spawnSync(process.execPath, [
    fileURLToPath(new URL("../scripts/verify-data.mjs", import.meta.url)),
    "--emergency", emergency, "--shelter", shelter, "--data-dir", dir,
  ], { encoding: "utf8" });
  assert.equal(run().status, 0);

  const sourceWithBom = Buffer.from("\ufeff" + emergencyCsv);
  writeFileSync(emergency, sourceWithBom);
  const oneBom = run();
  assert.equal(oneBom.status, 0);
  assert.ok(oneBom.stdout.includes("csv sha256 emergency=" +
    createHash("sha256").update(sourceWithBom).digest("hex")));
  assert.deepEqual(readFileSync(emergency), sourceWithBom);
  writeFileSync(emergency, "\ufeff\ufeff" + emergencyCsv);
  const twoBoms = run();
  assert.equal(twoBoms.status, 1);
  assert.match(twoBoms.stderr, /CSV contains a control character/);
  writeFileSync(emergency, emergencyCsv);

  const malformed = structuredClone(manifest);
  malformed.retrievedAt = "invalid manifest date\u007f";
  malformed.source.attribution = ["not primitive attribution"];
  malformed.prefectureCounts["unrecognized key\u007f"] = 0;
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(malformed));
  const badMetadata = run();
  assert.equal(badMetadata.status, 1);
  assert.match(badMetadata.stderr, /retrievedAt is not a valid timestamp/);
  assert.match(badMetadata.stderr, /metadata field is not a string/);
  assert.match(badMetadata.stderr, /unknown prefecture/);
  assert.doesNotMatch(badMetadata.stdout, /manifest retrievedAt/);
  assert.doesNotMatch(badMetadata.stdout + badMetadata.stderr,
    /\u007f|invalid manifest date|not primitive attribution|unrecognized key/);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  assert.ok(run().stdout.includes(retrievedAt), "valid manifest date is visible");

  const firstPath = join(dir, "01.json");
  writeFileSync(firstPath, JSON.stringify({ ...files.get("01"), retrievedAt: "invalid file date\u007f" }));
  const badFile = run();
  assert.equal(badFile.status, 1);
  assert.match(badFile.stderr, /retrievedAt does not match the manifest generation/);
  assert.doesNotMatch(badFile.stdout + badFile.stderr, /\u007f|invalid file date/);
  writeFileSync(firstPath, JSON.stringify(files.get("01")));

  writeFileSync(join(dir, "48.json"), "{}");
  const extra = run();
  assert.equal(extra.status, 1);
  assert.match(extra.stderr, /unexpected prefecture file code: 48/);
  rmSync(join(dir, "48.json"));
  writeFileSync(emergency, Buffer.concat([Buffer.from(emergencyCsv), Buffer.from([0xff])]));
  const invalid = run();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /UTF-8/i);
  // Duplicate JSON keys fail closed (Q-09 slice 48): last-wins would
  // let a second retrievedAt conceal the first and still verify.
  writeFileSync(emergency, emergencyCsv);
  const manifestText = JSON.stringify(manifest);
  writeFileSync(join(dir, "manifest.json"),
    '{"retrievedAt":"2020-01-01T00:00:00.000Z",' + manifestText.slice(1));
  assert.equal(run().status, 1);
  writeFileSync(join(dir, "manifest.json"), manifestText);
  assert.equal(run().status, 0);
  const [firstCode, firstFile] = [...files][0];
  writeFileSync(join(dir, `${firstCode}.json`),
    '{"retrievedAt":"2020-01-01T00:00:00.000Z",'
    + JSON.stringify(firstFile).slice(1));
  assert.equal(run().status, 1);
});

test("matching per-column totals cannot hide a condition reassigned to another designation", () => {
  const reordered = verifyGeneration(makeGeneration(({ files }) => {
    files.get("01").rows.reverse();
  }));
  assert.equal(reordered.ok, true, "source row order is not identity");

  const reassigned = verifyGeneration(makeGeneration(({ files }) => {
    const rows = files.get("01").rows;
    [rows[2][9], rows[3][9]] = [rows[3][9], rows[2][9]];
  }));
  assert.deepEqual(reassigned.conditionCounts.actual, reassigned.conditionCounts.expected);
  assert.equal(reassigned.prefectures["北海道"].actual, 4);
  assert.equal(reassigned.prefectures["北海道"].missing, 2);
  assert.equal(reassigned.prefectures["北海道"].extra, 2);
  assert.equal(reassigned.ok, false);
});
