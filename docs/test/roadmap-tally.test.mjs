import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const proposalHeading = "## 提案（ユーザー承認後に通常タスク化）";
const maintenanceHeading = "## 定時開発の保守";
const tallyPrefix = "通常タスクのチェック欄は";

function checkTally(text) {
  const lines = text.split(/\r?\n/);
  const uniqueIndex = (heading) => {
    const indices = lines.flatMap((line, index) => line === heading ? [index] : []);
    assert.equal(indices.length, 1, "ROADMAP must contain exactly one " + heading);
    return indices[0];
  };
  const propStart = uniqueIndex(proposalHeading);
  const maintStart = uniqueIndex(maintenanceHeading);
  assert.ok(propStart > 0 && maintStart > propStart, "ROADMAP sections out of order");

  // Count Markdown task markers, including nested items, alternate list
  // markers and upper-case X. A marker must end or be followed by whitespace.
  const count = (rows) => {
    const result = { done: 0, open: 0 };
    for (const row of rows) {
      const marker = row.match(/^\s*[-*+]\s+\[([ xX])\](?:\s|$)/);
      if (marker) result[marker[1] === " " ? "open" : "done"] += 1;
    }
    return result;
  };
  const normal = count([...lines.slice(0, propStart), ...lines.slice(maintStart)]);
  const proposals = count(lines.slice(propStart, maintStart));
  assert.equal(proposals.done, 0, "ROADMAP proposals must remain unchecked");

  const tallyLines = lines.filter((line) => line.startsWith(tallyPrefix));
  assert.equal(tallyLines.length, 1, "ROADMAP must contain exactly one tally line");
  const stated = tallyLines[0].match(
    /^通常タスクのチェック欄は\d{4}-\d{2}-\d{2}時点で(\d+)\/(\d+)件にチェック済み（未チェック(\d+)件、「提案」欄の未承認項目(\d+)件を母数から除く）。/,
  );
  assert.ok(stated, "ROADMAP tally line malformed");
  assert.deepEqual(stated.slice(1).map(Number), [
    normal.done,
    normal.done + normal.open,
    normal.open,
    proposals.open,
  ], "ROADMAP tally differs from task markers");
}

test("docs: ROADMAP checkbox tally matches the derived count", () => {
  checkTally(readFileSync(new URL("../../ROADMAP.md", import.meta.url), "utf8"));
});

const tally = "通常タスクのチェック欄は2026-12-26時点で3/5件にチェック済み（未チェック2件、「提案」欄の未承認項目2件を母数から除く）。";
const fixture = [
  "# ROADMAP fixture",
  tally,
  "- [x] normal done",
  "  * [X] nested done",
  "+ [ ] normal open",
  "- [ ] normal open",
  "- [x]not a task marker",
  proposalHeading,
  "  + [ ] nested proposal",
  "* [ ] proposal",
  maintenanceHeading,
  "   + [X] maintenance done",
].join("\n");

test("docs: tally accepts nested and alternate markers and upper-case X", () => {
  checkTally(fixture);
  checkTally(fixture.replaceAll("\n", "\r\n"));
  for (const marker of ["  - [x] extra", "* [X] extra", "+ [ ] extra"]) {
    assert.throws(
      () => checkTally(fixture + "\n" + marker),
      /ROADMAP tally differs from task markers/,
    );
  }
  assert.throws(
    () => checkTally(fixture.replace("2件を母数", "1件を母数")),
    /ROADMAP tally differs from task markers/,
  );
});

test("docs: tally requires unique exact sections in order and one tally line", () => {
  for (const heading of [proposalHeading, maintenanceHeading]) {
    assert.throws(
      () => checkTally(fixture + "\n" + heading),
      /ROADMAP must contain exactly one/,
    );
    assert.throws(
      () => checkTally(fixture.replace(heading, heading + " 追加")),
      /ROADMAP must contain exactly one/,
    );
  }
  assert.throws(
    () => checkTally(fixture.replace(proposalHeading, maintenanceHeading)
      .replace(/## 定時開発の保守\n   \+/, proposalHeading + "\n   +")),
    /ROADMAP sections out of order/,
  );
  assert.throws(() => checkTally(fixture + "\n" + tally), /exactly one tally line/);
  assert.throws(
    () => checkTally(fixture + "\n" + tallyPrefix + "重複"),
    /exactly one tally line/,
  );
  assert.throws(
    () => checkTally(fixture.replace(tally, tallyPrefix + "不正")),
    /tally line malformed/,
  );
});

test("docs: checked proposals fail even when the stated open count agrees", () => {
  const checked = fixture.replace("  + [ ] nested proposal", "  + [X] nested proposal")
    .replace("2件を母数", "1件を母数");
  assert.throws(() => checkTally(checked), /proposals must remain unchecked/);
});
