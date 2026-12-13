import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LOCALIZED_WARNINGS_DISCLAIMER,
  WARNING_LOCALES,
  formatWarnings,
  isWarningLocale,
  localizeWarning,
  selectWarningsForLimit,
  warningLevelForKind,
} from "../dist/index.js";
// Internal helpers, not part of the public API (see public-api.test.mjs).
import {
  UNTRANSLATED_MARKER,
  WARNING_PHENOMENA_JA,
} from "../dist/i18n.js";

// Dictionary-based localization: offline, deterministic, fail-closed.
// Unknown kinds must stay in the original Japanese with an explicit
// marker — never a guessed translation, never fabricated guidance.

const w = (kindName, extra = {}) => ({
  kindName,
  areaName: "神奈川県",
  status: "継続",
  ...extra,
});

test("dictionary covers the standard JMA phenomenon taxonomy", () => {
  for (const name of [
    "大雨", "洪水", "暴風", "暴風雪", "大雪", "波浪", "高潮",
    "強風", "風雪", "雷", "乾燥", "なだれ", "低温", "霜",
    "着氷", "着雪", "融雪", "濃霧", "津波", "土砂災害",
  ]) {
    assert.ok(WARNING_PHENOMENA_JA.includes(name), `missing ${name}`);
  }
  assert.equal(WARNING_PHENOMENA_JA.length, 20);
});

test("every phenomenon converts at every level in easy and en", () => {
  for (const phenomenon of WARNING_PHENOMENA_JA) {
    for (const suffix of ["特別警報", "警報", "注意報"]) {
      const kindName = `${phenomenon}${suffix}`;
      for (const locale of ["easy", "en"]) {
        const out = localizeWarning(w(kindName), locale);
        assert.equal(out.translated, true, `${kindName} (${locale})`);
        assert.equal(out.phenomenonJa, phenomenon);
        assert.ok(out.kindName.includes(kindName), "original kept for cross-check");
        assert.ok(out.guidance, `${kindName} (${locale}) guidance`);
        assert.equal(out.untranslatedMarker, undefined);
      }
    }
  }
});

test("ja locale returns the original wording unchanged", () => {
  const out = localizeWarning(w("大雨警報"), "ja");
  assert.equal(out.kindName, "大雨警報");
  assert.equal(out.headline, "神奈川県: 大雨警報 (継続)");
  assert.equal(out.translated, true);
  assert.equal(out.level, "warning");
  assert.equal(out.severity, 2);
});

test("easy Japanese: plain wording, level explained, status converted", () => {
  const out = localizeWarning(w("大雨特別警報", { status: "発表" }), "easy");
  assert.match(out.kindName, /とても強い雨/);
  assert.match(out.kindName, /一番危ないお知らせ/);
  assert.match(out.headline, /神奈川県に「/);
  assert.match(out.headline, /新しく出ました/);
  assert.match(out.guidance, /命が危ないです/);
  assert.match(out.guidance, /市や町の指示ではありません/);
  assert.equal(out.level, "special-warning");
  assert.equal(out.severity, 3);
});

test("English: emergency warning / warning / advisory levels", () => {
  assert.match(
    localizeWarning(w("暴風特別警報"), "en").kindName,
    /^Violent wind \(storm\) emergency warning \(暴風特別警報\)$/,
  );
  assert.match(
    localizeWarning(w("洪水警報"), "en").kindName,
    /^Flooding warning \(洪水警報\)$/,
  );
  const advisory = localizeWarning(w("雷注意報"), "en");
  assert.match(advisory.kindName, /advisory/);
  assert.match(advisory.headline, /in 神奈川県 \(continuing\)\./);
  assert.match(advisory.guidance, /not an official instruction/);
  assert.equal(advisory.level, "advisory");
  assert.equal(advisory.severity, 1);
});

test("exact-match kinds: 土砂災害警戒情報 and tsunami kinds", () => {
  const landslide = localizeWarning(w("土砂災害警戒情報"), "en");
  assert.equal(landslide.translated, true);
  assert.match(landslide.kindName, /^Landslide alert/);
  assert.equal(landslide.level, "warning");
  const major = localizeWarning(w("大津波警報"), "easy");
  assert.equal(major.level, "special-warning");
  assert.match(major.guidance, /高い場所へ行ってください/);
  assert.equal(localizeWarning(w("津波注意報"), "en").level, "advisory");
});

test("unknown kind fails closed: original Japanese + marker, no guidance", () => {
  for (const locale of ["easy", "en"]) {
    const out = localizeWarning(w("火山噴火警報"), locale);
    assert.equal(out.translated, false);
    assert.equal(out.kindName, "火山噴火警報");
    assert.equal(out.untranslatedMarker, UNTRANSLATED_MARKER[locale]);
    assert.ok(out.headline.includes("火山噴火警報"));
    assert.ok(out.headline.includes(UNTRANSLATED_MARKER[locale]));
    assert.equal(out.guidance, undefined);
    assert.equal(out.level, "unknown");
    assert.equal(out.severity, 0);
    assert.equal(out.phenomenonJa, undefined);
  }
  // A known suffix with an unknown phenomenon is still unknown.
  assert.equal(localizeWarning(w("未知現象注意報"), "en").translated, false);
  // No suffix at all is unknown too.
  assert.equal(localizeWarning(w("大雨"), "en").translated, false);
});

test("unknown kind in ja is the original, with no fabricated guidance", () => {
  const out = localizeWarning(w("火山噴火警報"), "ja");
  assert.equal(out.kindName, "火山噴火警報");
  assert.equal(out.translated, true);
  assert.equal(out.level, "unknown");
  assert.equal(out.guidance, undefined);
});

test("area names pass through untranslated; original item is preserved", () => {
  const item = w("大雪警報", { areaName: "北海道", kindCode: "33" });
  const out = localizeWarning(item, "en");
  assert.equal(out.areaName, "北海道");
  assert.equal(out.original, item);
});

test("unknown status stays verbatim instead of being guessed", () => {
  const out = localizeWarning(w("強風注意報", { status: "何か" }), "en");
  assert.equal(out.statusText, "何か");
  assert.equal(out.translated, true);
});

test("formatWarnings orders by severity desc, stable within a level", () => {
  const input = [
    w("雷注意報", { areaName: "A" }),
    w("大雨警報", { areaName: "B" }),
    w("暴風特別警報", { areaName: "C" }),
    w("洪水警報", { areaName: "D" }),
    w("火山噴火警報", { areaName: "E" }),
    w("濃霧注意報", { areaName: "F" }),
  ];
  const out = formatWarnings(input, "en");
  assert.deepEqual(
    out.map((x) => x.areaName),
    ["C", "B", "D", "A", "F", "E"],
  );
  assert.deepEqual(
    out.map((x) => x.severity),
    [3, 2, 2, 1, 1, 0],
  );
  // Input array is not mutated.
  assert.equal(input[0].areaName, "A");
});

test("locale guard and disclaimers cover all locales", () => {
  assert.deepEqual([...WARNING_LOCALES], ["ja", "easy", "en"]);
  for (const locale of WARNING_LOCALES) {
    assert.equal(isWarningLocale(locale), true);
    assert.ok(LOCALIZED_WARNINGS_DISCLAIMER[locale].length > 0);
  }
  assert.equal(isWarningLocale("fr"), false);
  assert.equal(isWarningLocale(undefined), false);
});


test("warningLevelForKind: dictionary phenomena at every suffix", () => {
  for (const phenomenon of WARNING_PHENOMENA_JA) {
    assert.equal(
      warningLevelForKind(`${phenomenon}特別警報`),
      "special-warning",
      phenomenon,
    );
    assert.equal(warningLevelForKind(`${phenomenon}警報`), "warning", phenomenon);
    assert.equal(
      warningLevelForKind(`${phenomenon}注意報`),
      "advisory",
      phenomenon,
    );
  }
});

test("warningLevelForKind: suffix decides even outside the dictionary", () => {
  // Translation still fails closed for these (see unknown-kind test),
  // but the level is readable from the suffix for urgency decisions.
  assert.equal(warningLevelForKind("火山噴火警報"), "warning");
  assert.equal(warningLevelForKind("未知現象特別警報"), "special-warning");
  assert.equal(warningLevelForKind("未知現象注意報"), "advisory");
  assert.equal(localizeWarning(w("火山噴火警報"), "en").level, "unknown");
});

test("warningLevelForKind: exact kinds win over the suffix", () => {
  assert.equal(warningLevelForKind("土砂災害警戒情報"), "warning");
  assert.equal(warningLevelForKind("大津波警報"), "special-warning");
  assert.equal(warningLevelForKind("津波警報"), "warning");
  assert.equal(warningLevelForKind("津波注意報"), "advisory");
});

test("warningLevelForKind: no level basis is unknown, never invented", () => {
  assert.equal(warningLevelForKind("大雨"), "unknown");
  assert.equal(warningLevelForKind("何か情報"), "unknown");
  assert.equal(warningLevelForKind("警報"), "unknown");
  assert.equal(warningLevelForKind(""), "unknown");
  assert.throws(() => warningLevelForKind(123), TypeError);
  assert.throws(() => warningLevelForKind(null), TypeError);
  assert.throws(() => warningLevelForKind(undefined), TypeError);
});

test("inherited property names are unknown kinds, never dictionary hits", () => {
  for (const name of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
    assert.equal(warningLevelForKind(name), "unknown", name);
    const localized = localizeWarning(w(name), "en");
    assert.equal(localized.level, "unknown", name);
    assert.equal(localized.translated, false, name);
  }
  assert.equal(warningLevelForKind("toString警報"), "warning");
  assert.equal(localizeWarning(w("toString警報"), "en").translated, false);
});

test("selectWarningsForLimit never drops severe/unknown behind advisories", () => {
  const input = [
    w("雷注意報", { areaName: "A" }),
    w("強風注意報", { areaName: "B" }),
    w("何か情報", { areaName: "C" }),
    w("大雨警報", { areaName: "D" }),
    w("未知現象特別警報", { areaName: "E" }),
    w("洪水警報", { areaName: "F" }),
  ];
  const sel = selectWarningsForLimit(input, 4);
  // Special > warning > unknown > advisory; kept in source order.
  assert.deepEqual(sel.items.map((x) => x.areaName), ["C", "D", "E", "F"]);
  assert.deepEqual(sel.omitted.map((x) => x.areaName), ["A", "B"]);
  assert.deepEqual(sel.omittedLevelCounts, {
    "special-warning": 0,
    warning: 0,
    unknown: 0,
    advisory: 2,
  });
  // Input array is not mutated.
  assert.deepEqual(input.map((x) => x.areaName), ["A", "B", "C", "D", "E", "F"]);
});

test("selectWarningsForLimit: equal ranks keep source order; full fit omits none", () => {
  const input = [
    w("大雨警報", { areaName: "A" }),
    w("洪水警報", { areaName: "B" }),
    w("雷注意報", { areaName: "C" }),
  ];
  const one = selectWarningsForLimit(input, 1);
  assert.deepEqual(one.items.map((x) => x.areaName), ["A"]);
  assert.deepEqual(one.omittedLevelCounts, {
    "special-warning": 0,
    warning: 1,
    unknown: 0,
    advisory: 1,
  });
  const all = selectWarningsForLimit(input, 99);
  assert.deepEqual(all.items.map((x) => x.areaName), ["A", "B", "C"]);
  assert.deepEqual(all.omitted, []);
  assert.throws(() => selectWarningsForLimit(input, 0), RangeError);
  assert.throws(() => selectWarningsForLimit(input, 1.5), RangeError);
  assert.throws(() => selectWarningsForLimit(null, 1), TypeError);
});
