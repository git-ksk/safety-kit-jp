import { cancelResponseBody, DEFAULT_FETCH_TIMEOUT_MS, err, isOptionsObject, isTimeoutError, ok, readFetchResponseMetadata, readResponseBytes,
  USER_AGENT, type FetchFn, type Result } from "./types.js";

/** Historical snapshots only. No live status, fetch, distribution, or notifications. */
const header = "府県予報区,都府県・振興局表示番号,都府県・振興局表示番号サブ,府県予報区等コード,都道府県名,都道府県コード,TargetDate1フラグ,TargetDate2フラグ,日最高WBGT（10:00）,日最高WBGT（17:00）,日最高WBGT（5:00）";
const flag = { "0": "no-announcement-in-snapshot", "1": "heat-alert-announced", "2": "special-alert-assessment", "3": "special-alert-announced", "9": "outside-announcement-hours" } as const;
type Flag = keyof typeof flag;
function date(value: string): string {
  if (!/^20\d\d\/\d\d\/\d\d$/.test(value)) throw new Error("Invalid archive date");
  const iso = value.replaceAll("/", "-");
  const t = Date.parse(iso);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== iso) throw new Error("Invalid archive date");
  return iso;
}
function split(line: string): string[] {
  const result: string[] = [];
  const fields = /(?:^|,)(?:"((?:""|[^"])*)"|([^",]*))(?=,|$)/gy;
  for (let i = 0, match; (match = fields.exec(line)); i++) {
    result.push(match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'));
    if (fields.lastIndex === line.length) return result;
    if (i >= 10) break;
  }
  throw new Error("Malformed archive CSV row");
}
type ArchiveHour = "05" | "10" | "14" | "17";

class NonOperationalArchive extends Error {
  constructor(readonly status: "訓練" | "試験") {
    super(`${status}用の配信ファイルのため、通常の発表記録として表示しません。`);
  }
}

function archiveAddress(expectedDate: string, expectedHour: ArchiveHour, now: Date) {
  const iso = date(expectedDate);
  const todayJst = new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(iso) + 86_400_000).toISOString().slice(0, 10);
  if (!/^(05|10|14|17)$/.test(expectedHour) || tomorrow >= todayJst) throw new Error("Not a fully historical archive");
  const sourceUrl = `https://www.wbgt.env.go.jp/alert/dl/${iso.slice(0, 4)}/alert_${iso.replaceAll("-", "")}_${expectedHour}.csv`;
  return {iso, tomorrow, sourceUrl};
}

export function parseHeatAlertArchive(raw: string, expectedDate: string, expectedHour: ArchiveHour, now: Date) {
  // A single leading BOM is a file signature; interior FEFF rejects.
  const text = raw.replace(/^\uFEFF/, "");
  if (raw.length > 160_000 || /[\u0000-\u0009\u000b-\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\ud800-\udfff\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}\ufffd]/u.test(text))
    throw new Error("Invalid archive text");
  const {iso, tomorrow, sourceUrl} = archiveAddress(expectedDate, expectedHour, now);
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const start = lines.indexOf(header);
  if (start !== 22 || lines.length !== start + 59) throw new Error("Incomplete or unsupported archive layout");
  const metadata = new Map<string, string>();
  for (const line of lines.slice(0, start)) {
    const item = split(line);
    if (item.length !== 11 || item.slice(2).some(Boolean) || metadata.has(item[0])) throw new Error("Invalid archive metadata");
    metadata.set(item[0], item[1]);
  }
  const reportTime = `${expectedHour}:00:00`;
  if (metadata.get("Title") !== "熱中症特別警戒情報・熱中症警戒情報" ||
      metadata.get("Encoding") !== "UTF-8" || metadata.get("TimeZone") !== "+09:00" ||
      metadata.get("PublishingOffice") !== "環境省" ||
      metadata.get("ReportDate") !== expectedDate || metadata.get("ReportTime") !== reportTime ||
      metadata.get("TargetDate1") !== expectedDate || date(metadata.get("TargetDate2") ?? "") !== tomorrow ||
      metadata.get("TargetTime1") !== "05:00:00" || metadata.get("DurationTime1") !== "19:00:00" ||
      metadata.get("TargetTime2") !== "00:00:00" || metadata.get("DurationTime2") !== "24:00:00")
    throw new Error("Unexpected archive metadata");
  const status = metadata.get("Status");
  if (status === "訓練" || status === "試験") throw new NonOperationalArchive(status);
  if (status !== "通常") throw new Error("Unexpected archive status");
  const codes = new Set<string>();
  const prefectures = new Set<string>();
  const rows = lines.slice(start + 1).map(line => {
    const [area, regionId, subId, areaCode, prefecture, prefectureCode, f1, f2, ...rest] = split(line);
    if (!area || !prefecture || !/^\d{2}$/.test(regionId) || !/^\d$/.test(subId) ||
        !/^\d{6}$/.test(areaCode) || codes.has(areaCode) || !/^(0[1-9]|[1-3]\d|4[0-7])$/.test(prefectureCode) ||
        !Object.hasOwn(flag, f1) || !Object.hasOwn(flag, f2) || rest.length !== 3)
      throw new Error("Malformed or duplicate archive area");
    codes.add(areaCode);
    prefectures.add(prefectureCode);
    return {area, areaCode, prefecture, prefectureCode, dayOne: flag[f1 as Flag], dayTwo: flag[f2 as Flag]};
  });
  if (prefectures.size !== 47) throw new Error("Incomplete archive coverage");
  return {
    kind: "historical-snapshot" as const,
    reportAt: `${iso}T${reportTime}+09:00`, targetDates: [iso, tomorrow] as const,
    source: "環境省熱中症予防情報サイト（加工）",
    sourceUrl,
    disclaimer: "過去の配信ファイルです。表示はファイル内の行単位で、地域名や区域コードの公式一覧との照合は行っていません。訂正後に差し替えられる場合があり、現在の発表状況や安全を示しません。",
    rows,
  };
}

export async function fetchHeatAlertArchive(options: {
  date: string; hour: ArchiveHour; fetchFn?: FetchFn;
}): Promise<Result<ReturnType<typeof parseHeatAlertArchive>>> {
  if (!isOptionsObject(options) || typeof options.date !== "string" ||
      typeof options.hour !== "string" || (options.fetchFn !== undefined && typeof options.fetchFn !== "function")) {
    return err("invalid-input", "過去の発表日と配信時刻を指定してください。");
  }
  const attemptedAt = new Date();
  let url: string;
  try { url = archiveAddress(options.date, options.hour, attemptedAt).sourceUrl; }
  catch { return err("invalid-input", "日本時間で対象2日が終わった過去の日付と05・10・14・17時を指定してください。"); }
  const source = {name:"環境省熱中症予防情報サイト（加工）",url,retrievedAt:attemptedAt.toISOString()};
  let bytes: Uint8Array;
  try {
    const response = await (options.fetchFn ?? fetch)(url, {
      method:"GET", redirect:"error", credentials:"omit",
      headers: {"user-agent":USER_AGENT, accept:"text/csv"},
      signal:AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });
    const meta = readFetchResponseMetadata(response);
    if (!meta) {
      if (typeof response === "object" && response !== null) cancelResponseBody(response);
      return err("network", "過去の配信ファイルの取得に失敗しました（応答メタデータ不正）。",source);
    }
    if (meta.redirected || meta.status !== 200) {
      cancelResponseBody(response);
      return meta.status === 404 && !meta.redirected
        ? err("not-found", "過去の配信ファイルが見つかりません。アラートがなかったことを示すものではありません。",source)
        : err("http", "過去の配信ファイルを取得できませんでした。",source);
    }
    bytes = await readResponseBytes(response,160_000);
  } catch (cause) {
    return err("network",isTimeoutError(cause) ? "過去の配信ファイルの取得が時間切れになりました。"
      : "過去の配信ファイルの取得に失敗したか、サイズ上限を超えました。",source);
  }
  const now=new Date();
  try {
    const result=parseHeatAlertArchive(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes),options.date,options.hour,now);
    return ok(result,{...source,retrievedAt:now.toISOString(),publishedAt:result.reportAt});
  } catch (cause) {
    if (cause instanceof NonOperationalArchive) {
      return err("parse", cause.message, source, cause.status === "訓練" ? "training-archive" : "test-archive");
    }
    return err("parse","過去の配信ファイルの内容・形式を確認できませんでした。現在の警報や安全は未確認です。",source);
  }
}
