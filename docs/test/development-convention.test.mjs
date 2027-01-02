import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The current development convention (Issue/PR as the source of truth) is
// stated in CONTRIBUTING.md and mirrored in ROADMAP.md's introduction and
// agent-operation section. Historical progress records elsewhere in
// ROADMAP.md describe past practice and must not be treated as current
// instructions, so only the current-operation sections are checked.

function sectionBetween(text, startHeading, endHeading) {
  const start = text.indexOf(startHeading);
  assert.notEqual(start, -1, `missing section: ${startHeading}`);
  const end = text.indexOf(endHeading, start + startHeading.length);
  assert.notEqual(end, -1, `missing section end: ${endHeading}`);
  return text.slice(start, end);
}

function currentRoadmapText(roadmap) {
  const intro = roadmap.slice(0, roadmap.indexOf("## 方針"));
  assert.ok(intro.length > 0, "ROADMAP introduction not found");
  const operation = sectionBetween(
    roadmap,
    "### 開発エージェントの運用",
    "\n## ",
  );
  const order = sectionBetween(
    roadmap,
    "### 次に取り組む改善項目",
    "**現行公開PWAの受入方針",
  );
  return [intro, operation, order].join("\n");
}

function currentContributingText(contributing) {
  return sectionBetween(contributing, "## 開発運用規約", "## データ更新");
}

const REQUIRED = [
  // Issue/PR is the single source of truth; ROADMAP is not a queue.
  /正本は GitHub Issue と Pull Request/,
  /直接の実装キューにはしません/,
  // Ready queue: multiple ready Issues, no fixed cap.
  /`agent:ready` は、?優先度・依存・承認・受入条件を明記した着手可能な Issue に複数付与でき、件数の固定上限は設けない/,
  // One delivery at a time until the related PR merges.
  /同時 ?delivery は 1 ?件とし、現在の Issue に関連する PR がマージされるまで次 Issue へ 着手しない/,
  // No ready label for unapproved / dependency-blocked / blocked Issues.
  /未承認・依存未解消・`agent:blocked` の Issue に `agent:ready` を付けない/,
];

const FORBIDDEN = [
  // Old rule: pick the next task directly from ROADMAP open items.
  /未完了項目から優先度の高いものを ?選んで着手/,
  /未完了項目から直接着手(?!せず)/,
  // Old rule: Issues only when handoff tracking is needed.
  /ときだけ\s*Issue\s*を使い/,
  // Old rule: fixed cap on ready Issues.
  /`agent:ready` は最大\s*\d+\s*件/,
  // Old rule: implementation owner updates an existing PR.
  /同じ変更のPRがすでに開いていれば更新する/,
  // Old rule: skip an in-progress delivery whose PR is unmerged.
  /(?:関連PRが未マージでも|進行中[^。]*外部待ち[^。]*)[^。]*次[^。]*(?:着手してよい|進んでよい|着手できる)/,
];

const ROADMAP_REQUIRED = [
  /同じ ?Issue ?に対応する既存PRがある場合、実装担当は再着手・更新しない/,
  /最新 ?head\/base ?に結び付いた未処理の修正要求には、PR修正担当のみが ?同一PR・同一ブランチで対応する/,
  /未着手候補が外部待ちの場合は、未達・再開条件を残して次の未着手候補へ進んでよい/,
  /進行中 ?Issue ?の関連PRが未マージの間は、外部待ちを理由に次 ?Issue ?へ着手しない/,
];

function checkConvention(roadmap, contributing) {
  // Normalize line wrapping so reflowed paragraphs keep matching.
  const normalize = (text) => text.replace(/\s+/g, " ");
  const current = [
    normalize(currentRoadmapText(roadmap)),
    normalize(currentContributingText(contributing)),
  ];
  for (const [index, text] of current.entries()) {
    for (const pattern of REQUIRED) {
      assert.match(text, pattern, `document ${index} missing convention: ${pattern}`);
    }
    for (const pattern of FORBIDDEN) {
      assert.doesNotMatch(text, pattern, `document ${index} keeps old convention: ${pattern}`);
    }
  }
  for (const pattern of ROADMAP_REQUIRED) {
    assert.match(current[0], pattern, `ROADMAP missing convention: ${pattern}`);
  }
}

const roadmap = readFileSync(new URL("../../ROADMAP.md", import.meta.url), "utf8");
const contributing = readFileSync(
  new URL("../../CONTRIBUTING.md", import.meta.url),
  "utf8",
);

test("docs: ROADMAP and CONTRIBUTING state one Issue/PR convention", () => {
  checkConvention(roadmap, contributing);
});

test("docs: convention check rejects the old direct-selection rule", () => {
  const oldIntro = roadmap.replace(
    /本書の未完了項目から直接着手せず、承認・依存解消済みの\s*\n`agent:ready` Issue から着手対象を選びます。/,
    "定時起動の開発ジョブが「次のタスク」を選ぶ際は、このファイルの\n未完了項目から優先度の高いものを選んで着手してください。",
  );
  assert.notEqual(oldIntro, roadmap);
  assert.throws(() => checkConvention(oldIntro, contributing), /old convention|missing convention/);
});

test("docs: convention check rejects a fixed ready cap and Issue-as-exception", () => {
  const capped = contributing.replace(
    /- `agent:ready` は、優先度・依存・承認・受入条件を明記した着手可能な\n  Issue に複数付与でき、件数の固定上限は設けない。/,
    "- `agent:ready` は最大 3 件までとする。",
  );
  assert.notEqual(capped, contributing);
  assert.throws(() => checkConvention(roadmap, capped), /old convention|missing convention/);

  const exception = roadmap.replace(
    /- 作業状態は Issue と PR で追跡し、本書は方針・優先順位・有限な成果・\n  受入証跡の台帳として更新する。進捗を二重管理しない。/,
    "- 内部の作業はロードマップとPRで追跡する。引き継ぎや個別追跡が必要な\n  ときだけIssueを使い、進捗を二重管理しない。",
  );
  assert.notEqual(exception, roadmap);
  assert.throws(() => checkConvention(exception, contributing), /old convention|missing convention/);
});

test("docs: historical records outside current sections are not flagged", () => {
  const withHistory = roadmap.replace(
    "## v0.1（完了）",
    [
      "## 履歴（過去の運用記録）",
      "",
      "- 進捗（2026-12-20）: 当時は未完了項目から優先度の高いものを",
      "  選んで着手し、引き継ぎが必要なときだけIssueを使っていた。",
      "- 当時は同じ変更のPRがすでに開いていれば更新する運用だった。",
      "- 当時は進行中 Issue の関連PRが未マージでも、外部待ちなら次 Issue へ着手してよい運用だった。",
      "",
      "## v0.1（完了）",
    ].join("\n"),
  );
  assert.notEqual(withHistory, roadmap);
  checkConvention(withHistory, contributing);
});

test("docs: convention check rejects old PR-update and unmerged-delivery skip in current sections", () => {
  const oldUpdate = roadmap.replace(
    "同じ Issue に対応する既存PRがある場合、実装担当は再着手・更新しない。",
    "同じ Issue に対応する既存PRがある場合、実装担当は再着手・更新しない。同じ変更のPRがすでに開いていれば更新する。",
  );
  assert.notEqual(oldUpdate, roadmap);
  assert.throws(() => checkConvention(oldUpdate, contributing), /old convention/);

  const skipUnmerged = roadmap.replace(
    "進行中 Issue の関連PRが未マージの間は、外部待ちを理由に次 Issue へ着手しない。",
    "進行中 Issue の関連PRが未マージの間は、外部待ちを理由に次 Issue へ着手しない。進行中 Issue の関連PRが未マージでも、外部待ちなら次 Issue へ着手してよい。",
  );
  assert.notEqual(skipUnmerged, roadmap);
  assert.throws(() => checkConvention(skipUnmerged, contributing), /old convention/);
});

test("docs: unstarted-candidate external-wait skip is allowed", () => {
  assert.match(
    roadmap,
    /未着手候補が外部待ちの場合は、未達・再開条件を残して次の未着手候補へ進んでよい。/,
  );
  checkConvention(roadmap, contributing);
});

test("docs: ROADMAP records #440 storage-only acceptance without closing the map item", () => {
  const record = roadmap
    .split("\n")
    .find((line) => line.includes("完了記録（2027-01-02、#440 保存専用受入）"));
  assert.ok(record, "missing #440 completion record");
  assert.match(record, /実取得13\/13・永続保存11資源・独立再open照合が合格/);
  assert.match(record, /本項目（総合オフライン地図）は未完了のまま/);
  assert.match(record, /#452の画像参照／実描画・物理端末・公開は未承認かつ別受入/);
  assert.match(roadmap, /^- \[ \] \*\*PWAオフライン地図保存の可否検証と有限実装\*\*/m);
});
