import assert from "node:assert/strict";

const header = "府県予報区,都府県・振興局表示番号,都府県・振興局表示番号サブ,府県予報区等コード,都道府県名,都道府県コード,TargetDate1フラグ,TargetDate2フラグ,日最高WBGT（10:00）,日最高WBGT（17:00）,日最高WBGT（5:00）";

export const archiveRetrievedAt = "2026-09-02T03:21:45.678Z";

export function syntheticHeatAlertArchive({ date, nextDate, hour, groups }) {
  const meta = {
    Title: "熱中症特別警戒情報・熱中症警戒情報", Encoding: "UTF-8", TimeZone: "+09:00",
    CreateDate: date, CreateTime: hour === "05" ? "04:30:00" : "09:30:00", PublishingOffice: "環境省",
    ReportDate: date, ReportTime: hour + ":00:00", TargetDate1: date,
    TargetTime1: "05:00:00", DurationTime1: "19:00:00", TargetDate2: nextDate,
    TargetTime2: "00:00:00", DurationTime2: "24:00:00", BriefComment1: "",
    BriefComment2: "", KeyMessage1: "", KeyMessage2: "", KeyMessage3: "",
    FlagExplanation: "", Status: "通常", InternalFlag: "",
  };
  const pairs = groups.flatMap(([count, dayOne, dayTwo]) =>
    Array.from({ length: count }, () => [dayOne, dayTwo]));
  assert.equal(pairs.length, 58);
  return [
    ...Object.entries(meta).map(([key, value]) => [key, value, ...Array(9).fill("")].join(",")),
    header,
    ...pairs.map(([dayOne, dayTwo], i) =>
      ["架空区域" + i, "11", "0", 420000 + i, "架空県", String(i % 47 + 1).padStart(2, "0"),
        dayOne, dayTwo, "", "", ""].join(",")),
  ].join("\n");
}

// Two independent, synthetic days. Shape only follows the published timing and
// example files, not actual locations, flags, or observations.
// https://www.wbgt.env.go.jp/man15NH/R08_wbgt_data_service_manual.pdf#page=3
export const heatAlertArchiveCases = [
  {
    date: "2026/08/29", nextDate: "2026/08/30", hour: "05",
    groups: [[41, 0, 9], [12, 1, 9], [5, 3, 9]],
    url: "https://www.wbgt.env.go.jp/alert/dl/2026/alert_20260829_05.csv",
    reportAt: "2026-08-29T05:00:00+09:00",
    targetDates: ["2026-08-29", "2026-08-30"],
    summaryLines: [
      "2026-08-29: 発表 12行、特別警戒の発表 5行、特別警戒の評価中 0行、非発表 41行、発表時間外 0行（配信ファイル 58行）",
      "2026-08-30: 発表 0行、特別警戒の発表 0行、特別警戒の評価中 0行、非発表 0行、発表時間外 58行（配信ファイル 58行）",
    ],
    areaFlags: [
      ["420000", "no-announcement-in-snapshot", "outside-announcement-hours"],
      ["420041", "heat-alert-announced", "outside-announcement-hours"],
      ["420053", "special-alert-announced", "outside-announcement-hours"],
    ],
  },
  {
    date: "2026/08/31", nextDate: "2026/09/01", hour: "10",
    groups: [[38, 0, 0], [10, 0, 2], [7, 1, 0], [3, 1, 2]],
    url: "https://www.wbgt.env.go.jp/alert/dl/2026/alert_20260831_10.csv",
    reportAt: "2026-08-31T10:00:00+09:00",
    targetDates: ["2026-08-31", "2026-09-01"],
    summaryLines: [
      "2026-08-31: 発表 10行、特別警戒の発表 0行、特別警戒の評価中 0行、非発表 48行、発表時間外 0行（配信ファイル 58行）",
      "2026-09-01: 発表 0行、特別警戒の発表 0行、特別警戒の評価中 13行、非発表 45行、発表時間外 0行（配信ファイル 58行）",
    ],
    areaFlags: [
      ["420000", "no-announcement-in-snapshot", "no-announcement-in-snapshot"],
      ["420038", "no-announcement-in-snapshot", "special-alert-assessment"],
      ["420048", "heat-alert-announced", "no-announcement-in-snapshot"],
      ["420055", "heat-alert-announced", "special-alert-assessment"],
    ],
  },
];

export function assertHistoricalHeatAlertSnapshot(out, sample) {
  assert.equal(out.ok, true);
  assert.equal(out.data.kind, "historical-snapshot");
  assert.equal(out.data.reportAt, sample.reportAt);
  assert.deepEqual(out.data.targetDates, sample.targetDates);
  assert.equal(out.data.rows.length, 58);
  assert.equal(new Set(out.data.rows.map(row => row.areaCode)).size, 58);
  // Explicit code/day pairs catch swaps even when totals look plausible.
  for (const [code, dayOne, dayTwo] of sample.areaFlags) {
    const row = out.data.rows.find(row => row.areaCode === code);
    assert.ok(row, "Missing synthetic area " + code);
    assert.deepEqual([row.dayOne, row.dayTwo], [dayOne, dayTwo], code);
  }
  if (sample.hour === "05") assert.ok(out.data.rows.every(row => row.dayTwo === "outside-announcement-hours"));
  assert.match(out.data.disclaimer, /現在の発表状況や安全を示しません/);
  assert.equal(out.data.sourceUrl, sample.url);
  assert.equal(out.source.url, sample.url);
  assert.equal(out.source.publishedAt, sample.reportAt);
  assert.equal(out.source.retrievedAt, archiveRetrievedAt);
  assert.ok(Date.parse(out.source.retrievedAt) > Date.parse(out.source.publishedAt));
}
