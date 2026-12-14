// A acceptance (ROADMAP「受入」「表示の受入」): the fixed examples must
// keep their designation conditions visible on every surface, using the
// real bundled v2 dataset — not synthetic rows. Synthetic fixtures in
// packages/{data,pwa}/test already pin the row contract; this test pins
// that the shipped data still carries the conditions and that CLI
// (human + JSON), MCP search_shelters, and the PWA search/browse/group
// labels all surface the verbatim text on the right designation, while
// a sibling designation of the same facility stays 記載なし (never
// merged by facility or commonId) and the v1 projection of the same row
// reads 未収録, never 記載なし.
//
// Freeze the accepted source text independently of the bundle. An official
// correction may require updating this evidence after checking its source;
// words like 「階以上」 alone do not protect the hazard or floor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { handleMessage } from "../packages/mcp/dist/index.js";
import {
  browseRecords,
  designationConditionsLabel,
  groupConditionsSummaryLabel,
  parsePrefectureData,
  parseRow,
  searchRecords,
} from "../packages/pwa/public/logic.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "packages/cli/dist/cli.js");

// field: conditions key; column: v2 row index; label: human label.
// sibling: same-facility designation whose same field is blank in the
// source, proving conditions are not smeared across designations.
const EXAMPLES = [
  {
    code: "01", kind: 0, name: "室蘭市防災センター", id: "E0120500143201", municipality: "室蘭市",
    field: "remarks", column: 8, label: "備考", expected: "津波災害は３階以上",
  },
  {
    code: "01", kind: 0, name: "北高校（体育館等）", id: "E0120700005202", municipality: "帯広市",
    field: "remarks", column: 8, label: "備考", expected: "洪水時：２階以上に避難",
    sibling: "北高校（校庭）",
  },
  {
    code: "01", kind: 1, name: "旭川市立北光小学校（保健室）", id: "E0120400062121", municipality: "旭川市",
    field: "acceptedPersons", column: 9, label: "受入対象者", expected: "要配慮者",
    sibling: "旭川市立北光小学校",
  },
  {
    code: "07", kind: 1, nameIncludes: "ときわ荘", id: "E0721100056121", municipality: "田村市",
    field: "acceptedPersons", column: 9, label: "受入対象者", expected: "要配慮者",
  },
  {
    code: "07", kind: 1, nameIncludes: "花音", id: "E0721100057121", municipality: "田村市",
    field: "acceptedPersons", column: 9, label: "受入対象者", expected: "要配慮者",
  },
];

const prefectureFiles = new Map();
function prefectureFile(code) {
  if (!prefectureFiles.has(code)) {
    prefectureFiles.set(
      code,
      JSON.parse(readFileSync(join(root, `packages/data/data/${code}.json`), "utf8")),
    );
  }
  return prefectureFiles.get(code);
}

function findRow(example, name = example.name) {
  const matches = prefectureFile(example.code).rows.filter(
    (row) =>
      row[0] === example.kind &&
      row[6] === example.municipality &&
      (name !== undefined ? row[1] === name : row[1].includes(example.nameIncludes)),
  );
  assert.equal(
    matches.length, 1,
    `${example.municipality} ${name ?? example.nameIncludes}: expected exactly one bundled row, got ${matches.length}`,
  );
  return matches[0];
}

function runCli(row, extra) {
  const r = spawnSync(
    process.execPath,
    [cli, "shelters", "--lat", String(row[3]), "--lon", String(row[4]),
     "--limit", "20", ...extra],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

for (const example of EXAMPLES) {
  test(`fixed example ${example.municipality} ${example.name ?? example.nameIncludes} keeps its ${example.label} on CLI/MCP/PWA`, async () => {
    const row = findRow(example);
    assert.equal(row[7], example.id, "the official designation ID must not silently change");
    assert.equal(row.length, 11, "bundled row must be v2 (condition columns present)");
    const text = row[example.column];
    assert.equal(text, example.expected, `${row[1]}: source condition changed; verify the current official CSV before updating this expectation`);
    const stated = { status: "stated", text: example.expected };
    const siblingRow = example.sibling ? findRow(example, example.sibling) : null;
    if (siblingRow) {
      assert.equal(
        siblingRow[example.column], "",
        `${example.sibling}: sibling designation must stay blank in the source row`,
      );
    }

    // CLI JSON + human output, searched at the facility's own coordinates.
    const report = JSON.parse(runCli(row, ["--json"]));
    const hit = report.data.hits.find((h) => h.commonId === row[7]);
    assert.ok(hit, `CLI JSON must return ${row[1]} (${row[7]})`);
    assert.deepEqual(hit.conditions[example.field], stated);
    const humanLines = runCli(row, []).split("\n").filter((l) => l.startsWith("- "));
    const humanLine = humanLines.find((l) => l.includes(`${row[1]} [`));
    assert.ok(humanLine, `CLI human output must list ${row[1]}`);
    assert.ok(
      humanLine.includes(`${example.label}: ${text}`),
      `CLI human line must show the verbatim condition: ${humanLine}`,
    );
    if (siblingRow) {
      const siblingHit = report.data.hits.find((h) => h.commonId === siblingRow[7]);
      assert.ok(siblingHit, `CLI JSON must return sibling ${example.sibling}`);
      assert.deepEqual(siblingHit.conditions[example.field], { status: "not-stated" });
      const siblingLine = humanLines.find((l) => l.includes(`${example.sibling} [`));
      assert.ok(siblingLine, `CLI human output must list sibling ${example.sibling}`);
      assert.ok(siblingLine.includes(`${example.label}: 記載なし`), siblingLine);
      assert.ok(!siblingLine.includes(text), `sibling line must not inherit the condition: ${siblingLine}`);
    }

    // MCP search_shelters with the real (bundled-data) dependencies.
    const res = await handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: {
        name: "search_shelters",
        arguments: { lat: row[3], lon: row[4], limit: 20 },
      },
    });
    assert.equal(res.result.isError, false, JSON.stringify(res.result.structuredContent));
    const mcpHit = res.result.structuredContent.data.hits.find(
      (h) => h.commonId === row[7],
    );
    assert.ok(mcpHit, `MCP must return ${row[1]} (${row[7]})`);
    assert.deepEqual(mcpHit.conditions[example.field], stated);
    if (siblingRow) {
      const siblingHit = res.result.structuredContent.data.hits.find((h) => h.commonId === siblingRow[7]);
      assert.ok(siblingHit, `MCP must return sibling ${example.sibling}`);
      assert.deepEqual(siblingHit.conditions[example.field], { status: "not-stated" });
    }

    // PWA: GPS search, facility-group heading, and GPS-less browse over
    // the real prefecture file.
    const { records, skipped } = parsePrefectureData(prefectureFile(example.code));
    assert.equal(skipped, 0, "no bundled row may be skipped as malformed");
    const hits = searchRecords(records, { lat: row[3], lon: row[4], limit: 20 });
    const pwaHit = hits.find((h) => h.commonId === row[7]);
    assert.ok(pwaHit, `PWA search must return ${row[1]} (${row[7]})`);
    assert.deepEqual(pwaHit.conditions[example.field], stated);
    if (siblingRow) {
      const siblingHit = hits.find((h) => h.commonId === siblingRow[7]);
      assert.ok(siblingHit, `PWA search must return sibling ${example.sibling}`);
      assert.deepEqual(siblingHit.conditions[example.field], { status: "not-stated" });
      assert.ok(!designationConditionsLabel(siblingHit).includes(text));
    }
    assert.ok(
      designationConditionsLabel(pwaHit).includes(`${example.label}: ${text}`),
      "PWA hit label must show the verbatim condition",
    );
    const groups = searchRecords(records, {
      lat: row[3], lon: row[4], limit: 20, groupFacilities: true,
    });
    const group = groups.find((g) => g.members.some((m) => m.commonId === row[7]));
    assert.ok(group, `PWA grouped search must include ${row[1]}`);
    assert.ok(
      groupConditionsSummaryLabel(group.members).includes(`${example.label}: ${text}`),
      "PWA group heading must surface the condition for the fixture search",
    );
    const browse = browseRecords(records, {
      query: `${example.municipality} ${row[1]}`, limit: 20,
    });
    const browseHit = browse.hits.find((h) => h.commonId === row[7]);
    assert.ok(browseHit, `PWA browse must return ${row[1]} (${row[7]})`);
    assert.deepEqual(browseHit.conditions[example.field], stated);

    // The v1 projection of the same row (old shell / legacy path) must
    // read 未収録 for this field, never 記載なし.
    const legacy = parseRow(row.slice(0, 8), prefectureFile(example.code).prefecture);
    assert.deepEqual(legacy.conditions[example.field], { status: "not-collected" });
    const legacyLabel = designationConditionsLabel(legacy);
    assert.ok(legacyLabel.includes(`${example.label}: 未収録`), legacyLabel);
    assert.ok(!legacyLabel.includes(`${example.label}: 記載なし`), legacyLabel);
  });
}
