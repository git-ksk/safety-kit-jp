import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getShortHeavyRainBulletins, readLegacyShortHeavyRainBulletin, readShortHeavyRainBulletin } from '../dist/short-heavy-rain.js';

// Official worked VPBS50 and VPOA50 specimens from the JMA 2026-12-09 samples: https://xml.kishou.go.jp/jmaxml_20261209_Samples.zip
const xml = readFileSync(new URL('./fixtures/jma-vpbs50-record-rain-header.xml', import.meta.url), 'utf8');
// Synthetic VPBS50-shaped source URL: fixture comes from the archive above, not this URL.
const source = { name: '気象庁防災情報XML（サンプル・加工）',
  url: 'https://www.data.jma.go.jp/developer/xml/data/20230713042926_0_VPBS50_013000.xml',
  retrievedAt: '2026-12-10T15:25:00Z' };
const now = Date.parse(source.retrievedAt);
const result = (v = xml) => readShortHeavyRainBulletin(v, source, now);

test('official worked sample preserves geographic code and timestamps without expiry inference', () => {
  const r = result();
  assert.equal(r.ok, true);
  assert.equal(r.data.kind, 'published');
  assert.equal(r.data.eventId, 'JPSB202307131329_202307131329');
  assert.deepEqual(r.data.issuanceAreas, [{ name: '網走地方', code: '013010' }]);
  assert.equal(r.source.publishedAt, '2023-07-13T13:29:26+09:00');
  assert.equal(r.data.transmittedAt, '2023-07-13T04:29:26Z');
  assert.equal(r.data.editorialOffice, '網走地方気象台');
  assert.equal('validUntil' in r.data, false);
});

test('VPBS50 report after transmission is accepted; future report is not', () => {
  // Note 1 report clock vs transmission system clock (row 82).
  const early = xml.replace('2023-07-13T04:29:26Z', '2023-07-13T04:27:00Z');
  const r = result(early);
  assert.equal(r.ok, true);
  assert.ok(Date.parse(r.data.issuedAt) > Date.parse(r.data.transmittedAt));
  assert.equal(
    readShortHeavyRainBulletin(early, source, Date.parse('2023-07-13T04:28:00Z')).ok,
    false,
  );
});

test('VPBS50 alone is not rain; mixed titles and tags fail closed', () => {
  const other = xml.replace('記録的短時間大雨','線状降水帯発生');
  assert.equal(result(other.replace('記録雨','線状降水帯')).data.kind, 'not-record-short-heavy-rain');
  assert.equal(result(xml.replace('記録雨','概況 記録雨 注意')).data.kind, 'published');
  assert.equal(result(xml.replace('記録雨','非記録雨')).ok, false);
  assert.equal(result(other).ok, false);
  assert.equal(result(xml.replace('記録雨','線状降水帯')).ok, false);
});

test('training, test, correction and cancellation are not fresh publications', () => {
  for (const dataStatus of ['訓練','試験']) {
    assert.deepEqual(result(xml.replace('>通常<', '>'+dataStatus+'<')).data, {kind:'non-operational',dataStatus});
  }
  assert.equal(result(xml.replace('>発表<','>訂正<')).data.kind, 'correction');
  const cancellation = result(xml.replace('>発表<','>取消<').replace(/<Headline>[\s\S]*?<\/Headline>/u,''));
  assert.equal(cancellation.data.kind, 'cancellation');
  assert.equal('issuanceAreas' in cancellation.data, false);
  assert.equal(result(xml.replace('>発表<','>取消<').replace(/<Title>網走[\s\S]*?<\/Title>/u,'<Title>取消</Title>').replace(/<Headline>[\s\S]*?<\/Headline>/u,'')).ok, false);
});

test('scope, malformed data, unknown version and impossible dates fail closed', () => {
  assert.equal(readShortHeavyRainBulletin(xml, {...source, url:source.url.replace('VPBS50','VPOA50')}, now).ok, false);
  assert.equal(readShortHeavyRainBulletin(xml, {...source, url:source.url.replace('www.data.jma.go.jp','example.org')}, now).ok, false);
  assert.equal(readShortHeavyRainBulletin(xml, source, Date.parse('2023-07-12T00:00:00Z')).ok, false);
  assert.equal(result(xml.replaceAll('2023-07-13T13','2023-02-31T13')).ok,false);
  assert.equal(result(xml.replace('1.5_0','2.0_0')).ok,false);
  assert.equal(result(xml.replace('013010','unknown')).ok,false);
  assert.equal(result(xml.replace('jmaxml1/informationBasis1','not-jma')).ok,false);
  assert.equal(result(xml.replace('<Report', '<!DOCTYPE Report><Report')).ok,false);
});

test("modern Body keeps measured stations separate from vicinity estimates and their qualifiers", () => {
  const r = result();
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.observations, [
    { kind: "analyzed", endedAt: "2023-07-13T13:10:00+09:00", millimeters: 100, qualifier: "about", description: "約１００ミリ",
      location: { name: "美幌町", code: "0154300", vicinity: true } },
    { kind: "measured", endedAt: "2023-07-13T13:10:00+09:00", millimeters: 93, qualifier: "exact", description: "９３ミリ",
      location: { name: "美幌", code: "17631", prefecture: "北海道" } },
  ]);
  const min = result(xml.replace('description="約１００ミリ"', 'description="１００ミリ以上"').replace('condition="約"', 'condition="以上"'));
  assert.equal(min.data.observations[0].qualifier, "at-least");
  for (const unusable of [
    xml.replace(/<Body[\s\S]+?<\/Body>/u, ''),
    xml.replace(/unit="mm"/u, 'unit="cm"'),
    xml.replace('condition="約"', 'condition="確定風"'),
    xml.replace('前１時間解析雨量', '前１時間降水量'),
    xml.replace('2023-07-13T13:10:00+09:00', '2023-07-13T14:10:00+09:00'),
    xml.replace('アメダス地点番号', '自治体コード'),
    xml.replace('jmaxml1/elementBasis1/', 'not-jma'),
  ]) assert.equal(result(unusable).ok, false);
});

test("official VPOA50 retains opaque headline where Body has no measurement", () => {
  const old = readFileSync(new URL('./fixtures/jma-vpoa50-record-rain.xml', import.meta.url), 'utf8');
  const src = { ...source, url: source.url.replace('VPBS50','VPOA50') };
  const decode = (doc = old, info = src) => readLegacyShortHeavyRainBulletin(doc, info, now);
  const publication = decode();
  assert.equal(publication.ok, true);
  assert.equal(publication.data.kind, 'published');
  assert.deepEqual(publication.data.issuanceAreas, [{ name: '京都府', code: '260000' }]);
  assert.match(publication.data.officialHeadline, /舞鶴市西部付近で１２０ミリ以上/);
  assert.match(publication.data.officialHeadline, /上京区付近で約９０ミリ/);
  assert.ok(Date.parse(publication.data.issuedAt) > Date.parse(publication.data.transmittedAt));
  assert.equal('observations' in publication.data, false);
  assert.equal(decode(old.replace('>通常<','>訓練<')).data.kind, 'non-operational');
  assert.equal(decode(old.replace('>発表<','>訂正<')).data.kind, 'correction');
  assert.equal(decode(old.replace('>発表<','>取消<').replace(/<Headline>[\s\S]*?<\/Headline>/u, '')).data.kind, 'cancellation');
  assert.equal(decode(old.replace(/<Headline>[\s\S]*?<\/Headline>/u, '')).ok, false);
  assert.equal(decode(old, source).ok, false);
});


const legacy = readFileSync(new URL('./fixtures/jma-vpoa50-record-rain.xml', import.meta.url), 'utf8');
const feedUrl = 'https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml';
const oldUrl = source.url.replace('VPBS50','VPOA50');
const readFeed = async (items, loaded = {}) => {
  const atom = '<feed>' + items.map(([link,at]) =>
    `<entry><title>気象情報</title><updated>${at}</updated><link href="${link}"/></entry>`).join('') + '</feed>';
  const requests = [];
  const result = await getShortHeavyRainBulletins({ nowMs: now, fetchFn: async (query, init) => {
    const link = String(query);
    requests.push(link);
    assert.equal(init.redirect, 'error');
    if (link === feedUrl) return new Response(atom);
    if (Object.hasOwn(loaded, link)) return new Response(loaded[link], {status:loaded[link] === null ? 503 : 200});
    return new Response(link.includes('VPBS50') ? xml : legacy);
  } });
  return { result, requests };
};

test('feed retains each generation without inferred pairing and reads legacy-only coverage', async () => {
  const at = source.retrievedAt;
  const mixed = await readFeed([[source.url,at],[oldUrl,at],[oldUrl,at]]);
  assert.equal(mixed.result.ok,true);
  assert.equal(mixed.result.data.bulletins[0].observations.length,2);
  assert.match(mixed.result.data.legacyBulletins[0].officialHeadline,/舞鶴市/);
  assert.equal(mixed.result.data.legacyMatchingEntries,1);
  assert.equal(mixed.result.data.legacyFetched,1);
  assert.equal(mixed.result.data.uncheckedLegacyEntries,0);
  assert.equal(mixed.requests.length,3);
  const oldOnly = await readFeed([[oldUrl,at]]);
  assert.equal(oldOnly.result.data.state,"bulletins-in-feed");
  assert.deepEqual([oldOnly.result.data.matchingEntries,oldOnly.result.data.legacyFetched],[0,1]);
  assert.deepEqual(oldOnly.requests,[feedUrl,oldUrl]);
  assert.match(oldOnly.result.data.interpretation,/同一事象を照合していません/);
});

test('aggregate state counts legacy reports and only inspected non-record documents', async () => {
  const at = source.retrievedAt;
  const other = xml.replace('記録的短時間大雨','線状降水帯発生').replace('記録雨','線状降水帯');
  const { result: mixed } = await readFeed([[source.url,at],[oldUrl,at]], { [source.url]: other });
  assert.equal(mixed.ok,true);
  assert.equal(mixed.data.bulletins.length,0);
  assert.equal(mixed.data.legacyBulletins.length,1);
  assert.equal(mixed.data.state,"bulletins-in-feed");
  const { result: exercise } = await readFeed([[oldUrl,at]], { [oldUrl]: legacy.replace('>通常<','>訓練<') });
  assert.equal(exercise.ok,true);
  assert.equal(exercise.data.legacyFetched,1);
  assert.equal(exercise.data.legacyBulletins.length,0);
  assert.equal(exercise.data.state,"no-record-rain-in-inspected-documents");
});

test('mixed generations share one global cap, with separate unchecked counts', async () => {
  const reports = Array.from({length:10}, (_,i) => [
    (i%2 ? oldUrl : source.url).replace('_0_','_'+i+'_'), `2026-12-10T15:25:0${i}Z`
  ]);
  const {result,requests} = await readFeed(reports);
  assert.equal(result.ok,true);
  assert.equal(requests.length,9);
  assert.deepEqual(requests.slice(1),reports.slice(2).reverse().map(([link])=>link));
  assert.deepEqual([result.data.matchingEntries,result.data.legacyMatchingEntries,
    result.data.fetched,result.data.legacyFetched,result.data.uncheckedEntries,result.data.uncheckedLegacyEntries],[5,5,4,4,1,1]);
  assert.equal(result.data.unsupportedLegacyEntries,1);
});

test('legacy invalid path, conflicting timestamp and retrieval/read failure fail closed', async () => {
  const at = source.retrievedAt;
  for (const items of [
    [[oldUrl.replace('www.data.jma.go.jp','example.org'),at]],
    [[oldUrl,at],[oldUrl,'2026-12-10T15:24:00Z']],
  ]) {
    const check = await readFeed(items);
    assert.equal(check.result.ok,false);
    assert.equal(check.result.error.kind,'parse');
    assert.deepEqual(check.requests,[feedUrl]);
  }
  const failed = await readFeed([[oldUrl,at]],{[oldUrl]:null});
  assert.equal(failed.result.ok,false);
  assert.equal(failed.result.error.kind,'http');
  assert.equal(failed.result.source.url,oldUrl);
  const unreadable = await readFeed([[oldUrl,at]],{[oldUrl]:'<broken>'});
  assert.equal(unreadable.result.ok,false);
  assert.equal(unreadable.result.error.kind,'parse');
});

// Real operational bulletins retrieved 2026-12-17 from the 気象庁防災情報XMLデータベース
// (agora.ex.nii.ac.jp, CC BY 4.0 with database-name attribution), ids
// 20260813092815_0_VPBS50_120000 and 20260813092815_0_VPOA50_120000.
// Same issuance in both generations: EventID differs only by the modern K
// prefix and Serial/issuedAt/editorial office agree, but issuance-area codes
// differ (120010 subdivision vs 120000 prefecture), so cross-generation
// identity stays unresolved and neither bulletin suppresses the other.
test('real 2026-08-13 Chiba VPBS50/VPOA50 pair parses in both generations', () => {
  const at = '2026-12-17T00:00:00Z';
  const modernXml = readFileSync(new URL('./fixtures/record-rain-vpbs50-20260813-chiba.xml', import.meta.url), 'utf8');
  const legacyXml = readFileSync(new URL('./fixtures/record-rain-vpoa50-20260813-chiba.xml', import.meta.url), 'utf8');
  const modern = readShortHeavyRainBulletin(modernXml, {
    name: '気象庁防災情報XML', retrievedAt: at,
    url: 'https://www.data.jma.go.jp/developer/xml/data/20260813092815_0_VPBS50_120000.xml',
  }, Date.parse(at));
  const legacy = readLegacyShortHeavyRainBulletin(legacyXml, {
    name: '気象庁防災情報XML', retrievedAt: at,
    url: 'https://www.data.jma.go.jp/developer/xml/data/20260813092815_0_VPOA50_120000.xml',
  }, Date.parse(at));
  assert.equal(modern.ok, true);
  assert.equal(legacy.ok, true);
  assert.equal(modern.data.kind, 'published');
  assert.equal(legacy.data.kind, 'published');
  assert.equal(modern.data.eventId, 'K' + legacy.data.eventId);
  assert.equal(modern.data.serial, legacy.data.serial);
  assert.equal(modern.data.issuedAt, legacy.data.issuedAt);
  assert.deepEqual(modern.data.issuanceAreas, [{ name: '北西部', code: '120010' }]);
  assert.deepEqual(legacy.data.issuanceAreas, [{ name: '千葉県', code: '120000' }]);
  assert.deepEqual(modern.data.observations, [{
    kind: 'analyzed', endedAt: '2026-08-13T18:20:00+09:00', millimeters: 100,
    qualifier: 'about', description: '約１００ミリ',
    location: { name: '市原市', code: '1221900', vicinity: true },
  }]);
  assert.match(legacy.data.officialHeadline, /市原市付近で１時間に約１００ミリ/);
});

test('both rain generations preserve CDATA boundaries and decode ordinary references once', () => {
  for (const [input, url] of [[xml, source.url], [legacy, oldUrl]]) {
    const read = input === xml ? readShortHeavyRainBulletin : readLegacyShortHeavyRainBulletin;
    const parse = text => read(input.replace(/<EditorialOffice>[^<]*<\/EditorialOffice>/,
      '<EditorialOffice>' + text + '</EditorialOffice>'), {...source, url}, now);
    const mixed = parse('A&#38;lt;<![CDATA[&#0;&amp;&]]>lt;&#x42;');
    assert.equal(mixed.ok, true);
    assert.equal(mixed.data.editorialOffice, 'A&lt;&#0;&amp;&lt;B');
    assert.equal(mixed.source.publishedAt, mixed.data.issuedAt);
    for (const invalid of ['&#0;', '&#xD800;', '&#x110000;', '&unknown;']) {
      const bad = parse(invalid);
      assert.equal(bad.ok, false);
      assert.equal(bad.error.kind, 'parse');
    }
    assert.equal(read(input.replace('>通常<','><![CDATA[&#x901A;&#x5E38;]]><'), {...source,url}, now).ok, false);
  }
});

// Q-01 slice 10: official operation table (2026-12-09) identity forms.
// Legacy VPOA50 (通番18) EventID is office abbreviation + first/this
// report times; modern VPBS50 (通番82) EventID is an arbitrary unique
// string. Malformed identities fail closed, including on cancellations
// whose series cannot be identified.
test("rain EventID forms: legacy official form, modern unique token", () => {
  const legacyRead = (doc) => readLegacyShortHeavyRainBulletin(doc, { ...source, url: oldUrl }, now);
  assert.equal(legacyRead(legacy).ok, true);
  for (const badId of [
    "JPOA-20111215-171800",
    "jpoa201112151718_201112151718",
    "JPOA201102301718_201112151718",
    "JPOA201112151718_201112151717",
    "JPOA201112151718",
    "201112151718_201112151718",
  ]) {
    assert.equal(legacyRead(legacy.replace("JPOA201112151718_201112151718", badId)).ok, false, badId);
  }
  const legacyCancel = legacy.replace(">発表<", ">取消<")
    .replace(/<Headline>[\s\S]*?<\/Headline>/u, "");
  for (const badId of ["unknown series", "JPOA201112141718_201112141718"]) {
    const mismatch = legacyRead(legacyCancel.replace("JPOA201112151718_201112151718", badId));
    assert.equal(mismatch.ok, false, badId);
    assert.equal(mismatch.error.kind, "parse");
  }
  const withSeconds = legacyCancel.replaceAll("2011-12-15T17:18:00+09:00", "2011-12-15T08:18:22Z");
  assert.equal(legacyRead(withSeconds).data.kind, "cancellation");
  const jstMidnight = legacyCancel
    .replaceAll("2011-12-15T17:18:00+09:00", "2011-12-14T15:00:42Z")
    .replace("JPOA201112151718_201112151718", "JPOA201112150000_201112150000");
  assert.equal(legacyRead(jstMidnight).data.kind, "cancellation");
  for (const badId of ["JPSB 202307131329", ""]) {
    assert.equal(result(xml.replace("JPSB202307131329_202307131329", badId)).ok, false, badId);
  }
  const duplicate = xml.replace("</EventID>", "</EventID><EventID>other</EventID>");
  assert.equal(result(duplicate).ok, false);
  // Branch-suffixed unique strings stay acceptable for VPBS50.
  assert.equal(result(xml.replace(
    "JPSB202307131329_202307131329", "JPSB202307131329_202307131329_branch1")).ok, true);
});

// Q-01 slice 17: ValidDateTime is unused for record rain (rows
// 82/18). Absent/empty stays accepted; valued, duplicated, or nil
// is unknown. Training and other VPBS50 subtypes keep their
// existing contract.
test('valued ValidDateTime fails closed for VPBS50/VPOA50 record rain only', () => {
  const insert = (doc, v) => doc.replace('<TargetDateTime>', v + '<TargetDateTime>');
  assert.equal(result(insert(xml, '<ValidDateTime/>')).ok, true);
  for (const v of [
    '<ValidDateTime>2023-07-13T14:29:26+09:00</ValidDateTime>',
    '<ValidDateTime/><ValidDateTime/>',
    '<ValidDateTime schema:nil="true"/>',
  ]) assert.equal(result(insert(xml, v)).ok, false, v);
  const valued = '<ValidDateTime>2023-07-13T14:29:26+09:00</ValidDateTime>';
  assert.equal(result(insert(xml, valued).replace('>通常<', '>訓練<')).data.kind, 'non-operational');
  const other = insert(xml, valued)
    .replace('記録的短時間大雨', '線状降水帯発生').replace('記録雨', '線状降水帯');
  assert.equal(result(other).data.kind, 'not-record-short-heavy-rain');
  const src = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  const decode = (doc) => readLegacyShortHeavyRainBulletin(doc, src, now);
  assert.equal(decode(insert(legacy, '<ValidDateTime/>')).ok, true);
  assert.equal(decode(insert(legacy, valued)).ok, false);
  assert.equal(decode(insert(legacy, valued).replace('>通常<', '>訓練<')).data.kind, 'non-operational');
});

test("record-rain validity field uses expanded names without changing Body parsing", () => {
  const ns = "http://xml.kishou.go.jp/jmaxml1/informationBasis1/";
  const legacySource = { ...source, url: source.url.replace("VPBS50", "VPOA50") };
  const insert = (doc, field) => doc.replace("<TargetDateTime>", field + "<TargetDateTime>");
  for (const [doc, read] of [[xml, result], [legacy, d => readLegacyShortHeavyRainBulletin(d, legacySource, now)]]) {
    assert.equal(read(insert(doc, `<j:ValidDateTime xmlns:j="${ns}"/>`)).ok, true);
    const withBinding = doc.replace("<Head ", `<Head xmlns:j="${ns}" `);
    assert.equal(read(insert(withBinding, "<j:ValidDateTime/>")).ok, true);
    for (const field of [
      "<j:ValidDateTime>2023-07-13T14:29:26+09:00</j:ValidDateTime>",
      "<ValidDateTime/><j:ValidDateTime/>",
      '<j:ValidDateTime xmlns:j="urn:other"/>',
      '<j:ValidDateTime xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true"/>',
    ]) {
      const changed = insert(withBinding, field);
      assert.equal(read(changed).ok, false, field);
    }
  }
});

// Q-01 slice 18: TargetDTDubious/TargetDuration are unused for
// record rain (rows 82/18), like ValidDateTime, including the
// expanded-name spellings. Training/other subtypes unchanged.
test('valued TargetDuration/TargetDTDubious fails closed for record rain only', () => {
  const insert = (doc, v) => doc.replace('<TargetDateTime>', v + '<TargetDateTime>');
  const ns = "http://xml.kishou.go.jp/jmaxml1/informationBasis1/";
  assert.equal(result(insert(xml, '<TargetDTDubious/><TargetDuration/>')).ok, true);
  assert.equal(result(insert(xml, `<j:TargetDuration xmlns:j="${ns}"/>`)).ok, true);
  for (const v of [
    '<TargetDuration>PT1H</TargetDuration>',
    '<TargetDTDubious>頃</TargetDTDubious>',
    '<TargetDuration/><TargetDuration/>',
    `<j:TargetDuration xmlns:j="${ns}">PT1H</j:TargetDuration>`,
    '<TargetDuration/><j:TargetDuration xmlns:j="' + ns + '"/>',
  ]) assert.equal(result(insert(xml, v)).ok, false, v);
  const valued = '<TargetDuration>PT1H</TargetDuration>';
  assert.equal(result(insert(xml, valued).replace('>通常<', '>訓練<')).data.kind, 'non-operational');
  const other = insert(xml, valued)
    .replace('記録的短時間大雨', '線状降水帯発生').replace('記録雨', '線状降水帯');
  assert.equal(result(other).data.kind, 'not-record-short-heavy-rain');
  const src = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  const decode = (doc) => readLegacyShortHeavyRainBulletin(doc, src, now);
  assert.equal(decode(insert(legacy, '<TargetDTDubious/><TargetDuration/>')).ok, true);
  assert.equal(decode(insert(legacy, valued)).ok, false);
  assert.equal(decode(insert(legacy, '<TargetDTDubious>頃</TargetDTDubious>')).ok, false);
});

// Q-01 slice 20: Control/PublishingOffice (rows 82/18) is part of
// the issuing identity like EditorialOffice in both generations;
// missing/empty/duplicated is unknown. Training and other VPBS50
// subtypes keep their prior reading.
test('missing/duplicated PublishingOffice fails closed in both generations', () => {
  const office = '<PublishingOffice>気象庁</PublishingOffice>';
  assert.equal(result().ok, true);
  for (const v of [
    '',
    '<PublishingOffice> </PublishingOffice>',
    office + office,
    '<PublishingOffice>気象庁<Child/></PublishingOffice>',
  ]) assert.equal(result(xml.replace(office, v)).ok, false, v);
  assert.equal(result(xml.replace(office, '')
    .replace('>通常<', '>訓練<')).data.kind, 'non-operational');
  const other = xml.replace(office, '')
    .replace('記録的短時間大雨', '線状降水帯発生').replace('記録雨', '線状降水帯');
  assert.equal(result(other).data.kind, 'not-record-short-heavy-rain');
  const src = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  const decode = (doc) => readLegacyShortHeavyRainBulletin(doc, src, now);
  const legacyOffice = '<PublishingOffice>京都地方気象台</PublishingOffice>';
  assert.equal(decode(legacy).ok, true);
  for (const v of [
    '',
    '<PublishingOffice> </PublishingOffice>',
    legacyOffice + legacyOffice,
  ]) assert.equal(decode(legacy.replace(legacyOffice, v)).ok, false, v);
  assert.equal(decode(legacy.replace(legacyOffice, '')
    .replace('>通常<', '>訓練<')).data.kind, 'non-operational');
});

test('record rain publishers use the JMAXML expanded name in both generations', () => {
  const ns = "http://xml.kishou.go.jp/jmaxml1/";
  const oldSrc = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  for (const [doc, parse] of [
    [xml, result],
    [legacy, (input) => readLegacyShortHeavyRainBulletin(input, oldSrc, now)],
  ]) {
    const office = doc.match(/<PublishingOffice>([^<]+)<\/PublishingOffice>/)[0];
    const name = doc.match(/<PublishingOffice>([^<]+)<\/PublishingOffice>/)[1];
    const spelling = ' &#x' + name.codePointAt(0).toString(16) + ';' + name.slice(1) + ' ';
    const alias = '<qualified:PublishingOffice xmlns:qualified="' + ns + '">' +
      spelling + '</qualified:PublishingOffice>';
    assert.equal(parse(doc.replace(office, alias)).ok, true);
    for (const bad of [
      office + alias,
      '<qualified:PublishingOffice xmlns:qualified="urn:wrong">' + name + '</qualified:PublishingOffice>',
      '<PublishingOffice xmlns=" ' + ns + ' ">' + name + '</PublishingOffice>',
      '<PublishingOffice type="override">' + name + '</PublishingOffice>',
      '<PublishingOffice>' + name + '<Child/></PublishingOffice>',
    ]) assert.equal(parse(doc.replace(office, bad)).ok, false, bad);
  }
});

// Q-01 slice 21: EditorialOffice (rows 82/18) gets the same
// qualified single-text check as PublishingOffice in both
// generations; local-office names and a correctly qualified alias
// still pass, training and other VPBS50 subtypes are unchanged.
test('wrong-namespace/duplicated EditorialOffice fails closed in both generations', () => {
  const oldSrc = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  for (const [doc, parse] of [
    [xml, result],
    [legacy, (input) => readLegacyShortHeavyRainBulletin(input, oldSrc, now)],
  ]) {
    const office = doc.match(/<EditorialOffice>[^<]+<\/EditorialOffice>/)[0];
    const name = doc.match(/<EditorialOffice>([^<]+)<\/EditorialOffice>/)[1];
    const alias = '<qualified:EditorialOffice xmlns:qualified="http://xml.kishou.go.jp/jmaxml1/">' +
      name + '</qualified:EditorialOffice>';
    const qualified = parse(doc.replace(office, alias));
    assert.equal(qualified.ok, true);
    assert.equal(qualified.data.editorialOffice, name);
    for (const v of [
      '',
      '<EditorialOffice> </EditorialOffice>',
      office + office,
      office + alias,
      '<qualified:EditorialOffice xmlns:qualified="urn:wrong">' + name + '</qualified:EditorialOffice>',
      '<EditorialOffice type="override">' + name + '</EditorialOffice>',
      '<EditorialOffice>' + name + '<Child/></EditorialOffice>',
    ]) assert.equal(parse(doc.replace(office, v)).ok, false, v);
    assert.equal(parse(doc.replace(office, '')
      .replace('>通常<', '>訓練<')).data.kind, 'non-operational');
  }
  const office = xml.match(/<EditorialOffice>[^<]+<\/EditorialOffice>/)[0];
  const other = xml.replace(office, '')
    .replace('記録的短時間大雨', '線状降水帯発生').replace('記録雨', '線状降水帯');
  assert.equal(result(other).data.kind, 'not-record-short-heavy-rain');
});

test('legacy VPOA50 keeps editorial-office display text limits after QName validation', () => {
  const oldSrc = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  const office = legacy.match(/<EditorialOffice>[^<]+<\/EditorialOffice>/)[0];
  const qualified = (value) => '<jmx:EditorialOffice xmlns:jmx="http://xml.kishou.go.jp/jmaxml1/">' +
    value + '</jmx:EditorialOffice>';
  for (const infoType of ['発表', '取消']) {
    const doc = legacy.replace('<InfoType>発表</InfoType>', '<InfoType>' + infoType + '</InfoType>');
    const parse = (value) => readLegacyShortHeavyRainBulletin(doc.replace(office, qualified(value)), oldSrc, now);
    const limit = '気'.repeat(240);
    const accepted = parse(limit);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.data.kind, infoType === '取消' ? 'cancellation' : 'published');
    assert.equal(accepted.data.editorialOffice, limit);
    assert.equal(parse('  ' + limit + '  ').data.editorialOffice, limit);
    assert.equal(parse('気象\n<![CDATA[台]]>').data.editorialOffice, '気象台');
    for (const invalid of [limit + '気', limit + '&#x20;', '&#xA;気象台',
      '気象台&#x9;', '気象\n台', '気象\t台', '気象&#x7F;台']) {
      assert.equal(parse(invalid).ok, false, JSON.stringify(invalid));
    }
  }
});

// Q-01 slice 22: Control/Head identity slots must sit in their
// official namespaces in both generations; a foreign InfoType
// lookalike fails closed, training stays non-operational.
test('foreign-namespace header slots fail closed in both generations', () => {
  const oldSrc = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  for (const [doc, parse] of [
    [xml, result],
    [legacy, (input) => readLegacyShortHeavyRainBulletin(input, oldSrc, now)],
  ]) {
    const foreign = doc.replace(/<InfoType>([^<]+)<\/InfoType>/,
      '<x:InfoType xmlns:x="urn:foreign">$1</x:InfoType>');
    assert.equal(parse(foreign).ok, false);
    const training = foreign.replace('>通常<', '>訓練<');
    assert.equal(parse(training).data.kind, 'non-operational');
  }
});

test('both record-rain formats accept one qualified InfoType, not contradictory aliases', () => {
  const oldSrc = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  const alias = '<h:InfoType xmlns:h="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">取消</h:InfoType>';
  const plain = '<InfoType>発表</InfoType>';
  for (const [doc, parse] of [
    [xml, result],
    [legacy, (input) => readLegacyShortHeavyRainBulletin(input, oldSrc, now)],
  ]) {
    assert.ok(doc.includes(plain));
    assert.equal(parse(doc.replace(plain, alias)).data?.kind, 'cancellation');
    for (const padded of [alias.replace('取消<', '取消&#x20;<'), '<InfoType>&#x20;取消</InfoType>']) {
      assert.equal(parse(doc.replace(plain, padded)).ok, false);
    }
    for (const both of [alias + plain, plain + alias]) {
      assert.equal(parse(doc.replace(plain, both)).ok, false);
    }
    const unverified = doc.replace(/<Control(\s|>)/, '<Control xmlns:other="urn:example:other"$1')
      .replace("<Status>通常</Status>", '<other:Status>訓練</other:Status>');
    assert.notEqual(unverified, doc);
    assert.equal(parse(unverified).ok, false);
  }
});

test('a correctly prefixed VPBS50 Headline still participates in rain subtype matching', () => {
  const otherTitle = xml.replace('記録的短時間大雨', '線状降水帯発生');
  assert.equal(result(otherTitle).ok, false);
  const alias = otherTitle.replace('<Headline>', '<h:Headline xmlns:h="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">')
    .replace('</Headline>', '</h:Headline>');
  assert.notEqual(otherTitle, alias);
  assert.equal(result(alias).ok, false);
  const other = alias.replace('記録雨', '線状降水帯');
  assert.equal(result(other).data?.kind, 'not-record-short-heavy-rain');
  for (const type of ['', '<InfoType>不明</InfoType>', '<InfoType>取消&#x20;</InfoType>']) {
    assert.equal(result(other.replace('<InfoType>発表</InfoType>', type)).ok, false);
  }
});

test('localized Headline recognition does not broaden valid publication payloads', () => {
  const aliasHeading = (doc) => doc
    .replace('<Headline>', '<h:Headline xmlns:h="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">')
    .replace('</Headline>', '</h:Headline>');
  const oldSrc = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  assert.notEqual(aliasHeading(xml), xml);
  assert.notEqual(aliasHeading(legacy), legacy);
  assert.equal(result(aliasHeading(xml)).ok, false);
  assert.equal(readLegacyShortHeavyRainBulletin(aliasHeading(legacy), oldSrc, now).ok, false);
  assert.equal(result(aliasHeading(xml).replace('<InfoType>発表</InfoType>', '<InfoType>取消</InfoType>')).data?.kind, 'cancellation');
});


test('VPBS50 subtype checks all qualified direct Information forms but does not broaden publication', () => {
  const ib = 'http://xml.kishou.go.jp/jmaxml1/informationBasis1/';
  const group = xml.match(/<Information type="情報タグ">[\s\S]*?<\/Information>/u)?.[0];
  assert.ok(group);
  const qualified = group.replace('<Information ', '<h:Information xmlns:h="' + ib + '" ')
    .replace('</Information>', '</h:Information>');
  const ordinaryOther = group.replace('記録雨', '線状降水帯');
  const other = xml.replace('記録的短時間大雨', '線状降水帯発生');
  assert.equal(result(other.replace(group, qualified)).ok, false);
  assert.equal(result(other.replace(group, ordinaryOther + qualified)).ok, false);
  assert.equal(result(other.replace(group, qualified.replace('記録雨', '線状降水帯'))).data?.kind,
    'not-record-short-heavy-rain');
  assert.equal(result(xml.replace(group, group + group)).data?.kind, 'published');
  assert.equal(result(xml.replace(group, group + qualified)).ok, false);
});

test('record-rain readers do not publish from only the unprefixed part of a mixed payload', () => {
  const oldSrc = { ...source, url: source.url.replace('VPBS50', 'VPOA50') };
  const otherArea = legacy.match(/<Information[^>]*>[\s\S]*?<\/Information>/u)?.[0];
  assert.ok(otherArea);
  const aliasedArea = otherArea.replace('<Information', '<h:Information xmlns:h="http://xml.kishou.go.jp/jmaxml1/informationBasis1/"')
    .replace('</Information>', '</h:Information>').replace('260000', '270000');
  assert.equal(readLegacyShortHeavyRainBulletin(legacy, oldSrc, now).ok, true);
  assert.equal(readLegacyShortHeavyRainBulletin(legacy.replace(otherArea, otherArea + aliasedArea), oldSrc, now).ok, false);
  const met = xml.match(/<MeteorologicalInfos type="観測実況">[\s\S]*?<\/MeteorologicalInfos>/u)?.[0];
  assert.ok(met);
  const aliasedMet = met.replace('<MeteorologicalInfos ', '<m:MeteorologicalInfos xmlns:m="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/" ')
    .replace('</MeteorologicalInfos>', '</m:MeteorologicalInfos>')
    .replace('美幌町', '別の地点');
  assert.equal(result().ok, true);
  assert.equal(result(xml.replace(met, met + aliasedMet)).ok, false);
});


test("VPBS50 classifies all qualified tag descendants but cannot publish a partial aliased payload", () => {
  const ib = "http://xml.kishou.go.jp/jmaxml1/informationBasis1/";
  const group = xml.match(/<Information type="情報タグ">[\s\S]*?<\/Information>/u)?.[0];
  assert.ok(group);
  const other = xml.replace("記録的短時間大雨", "線状降水帯発生");
  const alias = (doc, slot) => doc
    .replace("<" + slot + ">", "<a:" + slot + ' xmlns:a="' + ib + '">')
    .replace("</" + slot + ">", "</a:" + slot + ">");
  for (const field of ["Item", "Kind", "Condition"]) {
    const aliased = alias(group, field);
    assert.notEqual(aliased, group);
    assert.equal(result(other.replace(group, aliased)).ok, false);
    assert.equal(result(other.replace(group, aliased.replace("記録雨", "線状降水帯"))).data?.kind,
      "not-record-short-heavy-rain");
    assert.equal(result(xml.replace(group, group + aliased)).ok, false);
  }
});

test("VPBS50 does not read rain quantity from a locally rebound elementBasis prefix", () => {
  const scoped = xml.replace("<jmx_eb:Precipitation ",
    '<jmx_eb:Precipitation xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/" ');
  assert.notEqual(scoped, xml);
  assert.equal(result(scoped).ok, false);
  assert.deepEqual(result().data?.observations.map((item) => item.millimeters), [100, 93]);
});


test("namespace declarations on rain-filter scalars cannot silently omit an issuance area or observation", () => {
  const group = xml.match(/<Item>[\s\S]*?<\/Item>/u)?.[0];
  assert.ok(group?.includes("記録雨"));
  const second = group.replace("013010", "013020").replace("網走地方", "北見地方");
  const declared = second.replace("<Condition>",
    '<Condition xmlns="http://xml.kishou.go.jp/jmaxml1/informationBasis1/">');
  assert.notEqual(declared, second);
  assert.equal(result(xml.replace(group, group + second)).data?.issuanceAreas.length, 2);
  assert.equal(result(xml.replace(group, group + declared)).ok, false);
  const observed = xml.replace("<Type>雨の実況", '<Type xmlns="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/">雨の実況');
  assert.notEqual(observed, xml);
  assert.equal(result(observed).ok, false);
});


test("another VPBS50 subtype does not inspect Body-only attributes", () => {
  const other = xml.replace("記録的短時間大雨", "線状降水帯発生").replace("記録雨", "線状降水帯");
  const decorated = other.replace('<MeteorologicalInfos type="観測実況">',
    '<MeteorologicalInfos xmlns:x="urn:unknown" x:type="unused" type="観測実況">');
  assert.notEqual(decorated, other);
  assert.equal(result(other).data?.kind, "not-record-short-heavy-rain");
  assert.equal(result(decorated).data?.kind, "not-record-short-heavy-rain");
  assert.equal(result(decorated.replace("線状降水帯発生", "記録的短時間大雨").replace("線状降水帯", "記録雨")).ok, false);
});

// Q-01 slice 75: entry-point validation, same level as
// getTornadoBulletins (slice 74). Invalid options are
// invalid-input before any fetch; a valid empty sample and
// omitted options behave as before.
test("invalid options are rejected before fetching; valid sample unchanged", async () => {
  let calls = 0;
  const atom = '<feed><entry><title>気象情報</title><updated>' + source.retrievedAt +
    '</updated><link href="https://www.data.jma.go.jp/developer/xml/data/other.xml"/></entry></feed>';
  const fetchFn = async () => { calls++; return new Response(atom); };
  for (const bad of [
    null, "options", 42,
    { fetchFn: "x" }, { fetchFn: null },
    { nowMs: NaN, fetchFn }, { nowMs: Infinity, fetchFn },
    { nowMs: null, fetchFn }, { nowMs: "now", fetchFn },
    { nowMs: { toString: null }, fetchFn }, { nowMs: Symbol("invalid"), fetchFn },
  ]) {
    const r = await getShortHeavyRainBulletins(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.error.kind, "invalid-input", JSON.stringify(bad));
  }
  assert.equal(calls, 0);
  for (const good of [{ nowMs: now, fetchFn }, { fetchFn }]) {
    const r = await getShortHeavyRainBulletins(good);
    assert.equal(r.ok, true);
    assert.equal(r.data.state, "no-supported-bulletin-in-feed");
  }
  assert.equal(calls, 2);
});

test('VPBS50 title/tag area names carrying controls fail closed', () => {
  for (const bad of [
    xml.replace('網走・北見・紋別地方気象防災速報', '網走\n地方気象防災速報'),
    xml.replace('網走・北見・紋別地方気象防災速報', '網走\t地方気象防災速報'),
    xml.replace('<Name>網走地方</Name>', '<Name>網走\n地方</Name>'),
    xml.replace('<Name>網走地方</Name>', '<Name>網走&#x9;地方</Name>'),
  ]) {
    const r = result(bad);
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'parse');
  }
  assert.equal(result().ok, true);
});

test('qualified unrelated VPBS50 formatting does not hide record rain in a mixed feed', async () => {
  const otherUrl = source.url.replace('_0_', '_1_');
  const other = xml
    .replace('網走・北見・紋別地方気象防災速報（記録的短時間大雨）', '網走\n地方気象防災速報（線状降水帯発生）')
    .replace('記録雨', '線状降水帯');
  assert.equal(result(other).data.kind, 'not-record-short-heavy-rain');
  assert.equal(result(other.replace('>線状降水帯<', '>記録雨<')).ok, false);
  assert.equal(result(other.replace('（線状降水帯発生）', '（記録的短時間大雨）')).ok, false);
  const at = source.retrievedAt;
  const mixed = await readFeed([[otherUrl, at], [source.url, at]], { [otherUrl]: other });
  assert.equal(mixed.result.ok, true);
  assert.equal(mixed.result.data.fetched, 2);
  assert.equal(mixed.result.data.bulletins.length, 1);
  assert.match(mixed.result.data.bulletins[0].title, /記録的短時間大雨/);
});

// Q-09 slice 90: VPBS50 office names are single-line; controls fail
// closed via the same metadata gate as missing offices.
test("VPBS50 office names carrying controls fail closed", () => {
  assert.equal(result().ok, true);
  const editorial = xml.match(/<EditorialOffice>[^<]+<\/EditorialOffice>/)[0];
  const publishing = xml.match(/<PublishingOffice>[^<]+<\/PublishingOffice>/)[0];
  const withControl = (tag) => tag.replace(/>(.)/, ">$1\n");
  assert.equal(result(xml.replace(editorial, withControl(editorial))).ok, false);
  assert.equal(result(xml.replace(publishing, withControl(publishing))).ok, false);
});

// VPOA50 PublishingOffice retains the pre-existing qualified XML list contract.
test("VPOA50 publishing office accepts XML list whitespace", () => {
  const src = { ...source, url: oldUrl };
  const publishing = legacy.match(/<PublishingOffice>[^<]+<\/PublishingOffice>/)[0];
  const read = (value) => readLegacyShortHeavyRainBulletin(legacy.replace(publishing, value), src, now);
  for (const value of ["気象庁\n東京管区気象台", "気象庁&#9;東京管区気象台", "気象\n<![CDATA[庁]]>"]) {
    assert.equal(read("<PublishingOffice>" + value + "</PublishingOffice>").ok, true, JSON.stringify(value));
  }
  assert.equal(read("<PublishingOffice>気象庁&#x7f;</PublishingOffice>").ok, false);
});
