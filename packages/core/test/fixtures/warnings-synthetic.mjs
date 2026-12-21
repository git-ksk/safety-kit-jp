// Shared synthetic JMA warning feed and bulletins for CLI/MCP surface tests.

// --- JMA warnings ---------------------------------------------------

const WARNING_ITEMS = [
  { kind: "大雨警報", code: "03", status: "発表", area: "神奈川県", areaCode: "140000" },
  { kind: "強風注意報", code: "15", status: "継続", area: "神奈川県", areaCode: "140000" },
  { kind: "洪水警報", code: "04", status: "継続", area: "東京都", areaCode: "130000" },
  // Unknown phenomenon: must stay untranslated (marker, no guidance)
  // in easy/en output instead of being guessed at.
  { kind: "謎現象警報", code: "99", status: "発表", area: "千葉県", areaCode: "120000" },
];

// ok-v2: 東京都 洪水警報 cleared, 千葉県 波浪警報 newly issued.
const WARNING_ITEMS_V2 = [
  WARNING_ITEMS[0],
  WARNING_ITEMS[1],
  WARNING_ITEMS[3],
  { kind: "波浪警報", code: "08", status: "発表", area: "千葉県", areaCode: "120000" },
];

// Municipality-level items （市町村等 block), mirroring the real
// bulletin structure. ok: 横浜市 大雨警報 / 川崎市 強風注意報 /
// 相模原市 なし. ok-v2: 横浜市 cleared, 藤沢市 波浪警報 newly issued.
const MUNICIPALITY_ITEMS = [
  { kind: "大雨警報", code: "03", status: "発表", area: "横浜市", areaCode: "1410030" },
  { kind: "強風注意報", code: "15", status: "継続", area: "川崎市", areaCode: "1413050" },
];
const MUNICIPALITY_ITEMS_V2 = [
  { kind: "強風注意報", code: "15", status: "継続", area: "川崎市", areaCode: "1413050" },
  { kind: "波浪警報", code: "08", status: "発表", area: "藤沢市", areaCode: "1420510" },
];
const MUNICIPALITY_NONE = ["相模原市", "1415020"];

function bulletinXml(
  items,
  municipalityItems = MUNICIPALITY_ITEMS,
  municipalityBlocks = 1,
) {
  const next = items === WARNING_ITEMS_V2;
  const itemXml = items
    .map(
      (w) => `<Item><Kind><Name>${w.kind}</Name><Code>${w.code}</Code>` +
        `<Status>${w.status}</Status>` +
        `<DateTime type="発表時刻">2026-12-09T08:00:00+09:00</DateTime></Kind>` +
        `<Area><Name>${w.area}</Name><Code>${w.areaCode}</Code></Area></Item>`,
    )
    .join("");
  const noneXml =
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
    `<Area><Name>上川地方</Name><Code>012010</Code></Area></Item>` +
    (next ? `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
      `<Area><Name>東京都</Name><Code>130000</Code></Area></Item>` : "");
  const municipalityXml = (municipalityItems ?? [])
    .map(
      (w) => `<Item><Kind><Name>${w.kind}</Name><Code>${w.code}</Code>` +
        `<Status>${w.status}</Status>` +
        `<DateTime type="発表時刻">2026-12-09T08:00:00+09:00</DateTime></Kind>` +
        `<Area><Name>${w.area}</Name><Code>${w.areaCode}</Code></Area></Item>`,
    )
    .join("");
  const municipalityNoneXml =
    `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
    `<Area><Name>${MUNICIPALITY_NONE[0]}</Name>` +
    `<Code>${MUNICIPALITY_NONE[1]}</Code></Area></Item>` +
    // 横浜市 stays a known municipality in ok-v2 (cleared there).
    ((municipalityItems ?? []).some((w) => w.area === "横浜市")
      ? ""
      : `<Item><Kind><Status>発表警報・注意報はなし</Status></Kind>` +
        `<Area><Name>横浜市</Name><Code>1410030</Code></Area></Item>`);
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Report><Control><Title>気象警報・注意報（Ｒ０６）（集約通報）</Title><Status>通常</Status><EditorialOffice>気象庁本庁</EditorialOffice><PublishingOffice>気象庁</PublishingOffice></Control>` +
    `<Head><Title>警戒・注意事項集約定時通報</Title>` +
    `<ReportDateTime>2026-12-09T${next ? "09:30" : "08:30"}:00+09:00</ReportDateTime><InfoType>発表</InfoType><InfoKind>気象警報・注意報</InfoKind><InfoKindVersion>1.5_0</InfoKindVersion></Head>` +
    `<Body><Warning type="気象警報・注意報（府県予報区等）">` +
    `${itemXml}${noneXml}</Warning>` +
    (municipalityItems === null
      ? ""
      : `<Warning type="気象警報・注意報（市町村等）">${municipalityXml}${municipalityNoneXml}</Warning>`.repeat(
          municipalityBlocks,
        )) +
    `</Body></Report>`
  );
}

export const WARNING_FEED_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<feed xmlns="http://www.w3.org/2005/Atom">` +
  // An unrelated entry first: the CLI must pick the 集約通報 bulletin.
  `<entry><title>震度速報</title><updated>2026-12-09T08:00:00+09:00</updated>` +
  `<link href="https://www.data.jma.go.jp/developer/xml/data/test_VXSE51.xml"/></entry>` +
  `<entry><title>気象警報・注意報（Ｒ０６）（集約通報）</title>` +
  `<updated>2026-12-09T08:30:00+09:00</updated>` +
  `<link href="https://www.data.jma.go.jp/developer/xml/data/test_VPWS50.xml"/></entry>` +
  `</feed>`;

export function warningBulletinFixture(scenario) {
  const items =
    scenario === "warnings-empty"
      ? []
      : scenario === "ok-v2"
        ? WARNING_ITEMS_V2
        : WARNING_ITEMS;
  const municipalityItems =
    scenario === "warnings-empty"
      ? []
      : scenario === "warnings-no-municipality" || scenario === "warnings-partial-all-unusable"
        ? null
        : scenario === "ok-v2"
          ? MUNICIPALITY_ITEMS_V2
          : MUNICIPALITY_ITEMS;
  const municipalityBlocks =
    scenario === "warnings-dup-municipality" ? 2 : 1;
  return bulletinXml(items, municipalityItems, municipalityBlocks);
}
