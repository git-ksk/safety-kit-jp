import type { WarningItem } from "./warnings.js";

/**
 * Dictionary-based localization of JMA warning/advisory names into
 * やさしい日本語 (easy Japanese) and English, for foreign residents
 * and elderly readers. Fully offline and deterministic: no external
 * translation API is used, so the same input always produces the
 * same output and nothing leaves the machine.
 *
 * Scope and fail-closed rules:
 * - Only the standard JMA weather warning taxonomy is covered: the
 *   phenomenon names in WARNING_PHENOMENA_JA combined with the level
 *   suffixes 特別警報 / 警報 / 注意報, plus a few exact-match products
 *   （土砂災害警戒情報, 大津波警報 / 津波警報 / 津波注意報）. Not every
 *   phenomenon×level combination is actually issued by JMA; the
 *   conversion is compositional so a rare combination still renders
 *   with the correct level wording instead of failing.
 * - An unknown kindName is NEVER guessed at: it is returned in the
 *   original Japanese with an explicit untranslated marker, no
 *   phenomenon guidance is attached, and `translated` is false.
 * - Area names （神奈川県 etc.) are proper nouns and are passed through
 *   untranslated in every locale; only the warning kind, status, and
 *   templates are localized.
 * - The action guidance is generic, official-style wording written
 *   for this dictionary. It is general information, NOT an official
 *   instruction for a specific event; every guidance string carries
 *   a label saying so, and callers must keep the source attribution
 *   and disclaimer from the original warnings result.
 */

export const WARNING_LOCALES = ["ja", "easy", "en"] as const;

/** "ja" = original Japanese, "easy" = やさしい日本語, "en" = English. */
export type WarningLocale = (typeof WARNING_LOCALES)[number];

export function isWarningLocale(value: unknown): value is WarningLocale {
  return (
    value === "ja" || value === "easy" || value === "en"
  );
}

export type WarningLevel =
  | "special-warning"
  | "warning"
  | "advisory"
  | "unknown";

/** Severity rank for ordering: 特別警報 (3) > 警報 (2) > 注意報 (1) > unknown (0). */
export const WARNING_LEVEL_SEVERITY: Record<WarningLevel, number> = {
  "special-warning": 3,
  warning: 2,
  advisory: 1,
  unknown: 0,
};

interface PhenomenonEntry {
  /** Easy-Japanese noun phrase, e.g. とても強い雨 for 大雨. */
  easy: string;
  /** English noun phrase, e.g. "heavy rain" for 大雨. */
  en: string;
  /** Generic action guidance per locale (general information only). */
  guidance: Record<WarningLocale, string>;
}

/**
 * The phenomenon dictionary. Keys are the JMA phenomenon names as
 * they appear before the level suffix in kindName (e.g. 大雨 in
 * 大雨警報）. Guidance wording is deliberately generic: it describes
 * the kind of danger and the standard precaution, never a specific
 * evacuation order for a specific place or time.
 */
const PHENOMENA: Record<string, PhenomenonEntry> = {
  大雨: {
    easy: "とても強い雨",
    en: "heavy rain",
    guidance: {
      ja: "川や用水路、低い土地に近づかないでください。土砂災害や浸水のおそれがある場所では、自治体の避難情報に注意してください。",
      easy: "川や低い場所に行かないでください。水が来るかもしれません。住んでいる市や町の知らせを聞いてください。",
      en: "Stay away from rivers, irrigation channels, and low-lying land. Watch for evacuation information from your municipality if you are in an area at risk of flooding or landslides.",
    },
  },
  洪水: {
    easy: "川の水が増えること",
    en: "flooding",
    guidance: {
      ja: "増水した川や用水路に近づかないでください。低い土地では浸水のおそれがあるため、自治体の避難情報に注意してください。",
      easy: "川に行かないでください。川の水が増えて、危ないです。住んでいる市や町の知らせを聞いてください。",
      en: "Stay away from swollen rivers and channels. Low-lying areas may flood, so watch for evacuation information from your municipality.",
    },
  },
  暴風: {
    easy: "とても強い風",
    en: "violent wind (storm)",
    guidance: {
      ja: "不要不急の外出は避け、飛来物や倒木に注意してください。屋外の物は固定するか屋内に入れてください。",
      easy: "外に行かないでください。物が飛んできます。窓から離れてください。",
      en: "Avoid going out unless necessary. Watch for flying debris and falling trees, and secure or bring in outdoor objects.",
    },
  },
  暴風雪: {
    easy: "とても強い風と雪",
    en: "snowstorm (blizzard)",
    guidance: {
      ja: "猛吹雪による視界不良や交通障害のおそれがあります。不要不急の外出や車の運転は避けてください。",
      easy: "雪と風がとても強いです。外が見えなくなります。外に行かないでください。車も運転しないでください。",
      en: "Blowing snow may cause whiteouts and traffic disruption. Avoid going out or driving unless necessary.",
    },
  },
  大雪: {
    easy: "たくさんの雪",
    en: "heavy snow",
    guidance: {
      ja: "交通障害や路面の凍結、屋根からの落雪に注意してください。雪かきの際は無理をしないでください。",
      easy: "雪がたくさん降ります。道が滑ります。屋根から雪が落ちることもあります。気をつけてください。",
      en: "Watch for traffic disruption, icy roads, and snow falling from roofs. Do not overexert yourself when shoveling snow.",
    },
  },
  波浪: {
    easy: "海の高い波",
    en: "high waves",
    guidance: {
      ja: "海岸や防波堤、河口付近に近づかないでください。",
      easy: "海に行かないでください。波が高いです。危ないです。",
      en: "Stay away from the coast, seawalls, and river mouths.",
    },
  },
  高潮: {
    easy: "海の水が高くなること",
    en: "storm surge",
    guidance: {
      ja: "海岸や河口付近の低い土地では浸水のおそれがあります。自治体の避難情報に注意してください。",
      easy: "海の近くの低い場所に水が来るかもしれません。住んでいる市や町の知らせを聞いてください。",
      en: "Low-lying coastal and river-mouth areas may flood. Watch for evacuation information from your municipality.",
    },
  },
  強風: {
    easy: "強い風",
    en: "strong wind",
    guidance: {
      ja: "飛来物や転倒に注意し、屋外の物は固定してください。",
      easy: "風が強いです。物が飛ぶかもしれません。気をつけてください。",
      en: "Watch for flying objects and falls, and secure outdoor items.",
    },
  },
  風雪: {
    easy: "風と雪",
    en: "wind and snow",
    guidance: {
      ja: "吹雪による視界不良や路面の凍結に注意してください。",
      easy: "風と雪で、外が見えにくくなります。道も滑ります。気をつけてください。",
      en: "Watch for poor visibility in blowing snow and icy roads.",
    },
  },
  雷: {
    easy: "雷（かみなり）",
    en: "thunderstorms (lightning)",
    guidance: {
      ja: "屋外では建物や車の中など安全な場所に避難し、木の下や水辺に近づかないでください。急な強い雨や突風にも注意してください。",
      easy: "雷が鳴ったら、建物の中に入ってください。木の下や川・海に行かないでください。",
      en: "If you are outdoors, take shelter in a building or car. Stay away from trees and water, and watch for sudden heavy rain and gusts.",
    },
  },
  乾燥: {
    easy: "空気が乾いていること",
    en: "dry air (fire risk)",
    guidance: {
      ja: "空気が乾燥し、火災が起こりやすくなっています。火の取り扱いに注意してください。",
      easy: "空気が乾いています。火事になりやすいです。火に気をつけてください。",
      en: "The air is very dry and fires start easily. Be careful with fire.",
    },
  },
  なだれ: {
    easy: "山の雪が落ちること",
    en: "avalanche",
    guidance: {
      ja: "雪崩のおそれがある斜面やその周辺に近づかないでください。",
      easy: "山の雪が落ちるかもしれません。山の斜面に行かないでください。",
      en: "Stay away from slopes where avalanches may occur and from the area below them.",
    },
  },
  低温: {
    easy: "とても寒いこと",
    en: "low temperature (severe cold)",
    guidance: {
      ja: "農作物や水道管の凍結に注意し、防寒を心がけてください。",
      easy: "とても寒くなります。暖かくしてください。水道の水が凍ることもあります。",
      en: "Protect crops and water pipes from freezing, and dress warmly.",
    },
  },
  霜: {
    easy: "霜（しも）が降りること",
    en: "frost",
    guidance: {
      ja: "農作物の霜害に注意してください。",
      easy: "霜が降ります。畑の野菜や果物に気をつけてください。",
      en: "Protect crops from frost damage.",
    },
  },
  着氷: {
    easy: "船などに氷が付くこと",
    en: "icing",
    guidance: {
      ja: "船舶や構造物への着氷に注意してください。",
      easy: "船などに氷が付きます。気をつけてください。",
      en: "Watch for ice forming on ships and structures.",
    },
  },
  着雪: {
    easy: "電線や木などに雪が付くこと",
    en: "snow accretion",
    guidance: {
      ja: "電線や樹木への着雪による停電や倒木に注意してください。",
      easy: "電線や木に雪がたくさん付きます。電気が止まるかもしれません。木が倒れることもあります。",
      en: "Snow building up on power lines and trees may cause power outages and falling trees.",
    },
  },
  融雪: {
    easy: "雪が解けること",
    en: "snowmelt",
    guidance: {
      ja: "雪解けによる土砂災害や河川の増水、なだれに注意してください。",
      easy: "雪が解けます。川の水が増えます。山の土や雪が落ちることもあります。気をつけてください。",
      en: "Melting snow may cause landslides, rising rivers, and avalanches.",
    },
  },
  濃霧: {
    easy: "濃い霧（きり）",
    en: "dense fog",
    guidance: {
      ja: "視界が悪くなります。車の運転や船舶の航行では速度を落とし、十分に注意してください。",
      easy: "霧が濃くて、外が見えにくいです。車をゆっくり運転してください。",
      en: "Visibility is poor. Drive and navigate slowly and with extra care.",
    },
  },
  津波: {
    easy: "津波（つなみ）",
    en: "tsunami",
    guidance: {
      ja: "海岸や河口付近から離れ、高い場所へ避難してください。津波は繰り返し押し寄せるため、警報・注意報が解除されるまで戻らないでください。",
      easy: "海から離れてください。高い場所へ行ってください。波は何回も来ます。知らせが終わるまで、海に戻らないでください。",
      en: "Move away from the coast and river mouths to high ground. Tsunamis arrive in repeated waves, so do not return until the warning or advisory is lifted.",
    },
  },
  土砂災害: {
    easy: "山や崖が崩れること",
    en: "landslide",
    guidance: {
      ja: "崖や急な斜面の近くなど、土砂災害のおそれがある場所から離れ、自治体の避難情報に注意してください。",
      easy: "山や崖の近くから離れてください。土が落ちてくるかもしれません。住んでいる市や町の知らせを聞いてください。",
      en: "Move away from cliffs, steep slopes, and other places at risk of landslides, and watch for evacuation information from your municipality.",
    },
  },
};

/** Phenomenon names covered by the dictionary, in dictionary order. */
export const WARNING_PHENOMENA_JA: readonly string[] = Object.keys(PHENOMENA);

interface ExactKind {
  phenomenonJa: string;
  level: Exclude<WarningLevel, "unknown">;
  easyName: string;
  enName: string;
}

/**
 * Exact-match products whose kindName does not decompose into
 * phenomenon + level suffix. 土砂災害警戒情報 is issued jointly with
 * prefectures when landslide risk is high; the tsunami kinds come
 * from the tsunami warning product rather than the weather bulletin,
 * but are included so downstream relays can localize them too.
 */
const EXACT_KINDS: Record<string, ExactKind> = {
  土砂災害警戒情報: {
    phenomenonJa: "土砂災害",
    level: "warning",
    easyName: "山や崖が崩れる危ないお知らせ（土砂災害警戒情報）",
    enName: "Landslide alert (土砂災害警戒情報)",
  },
  大津波警報: {
    phenomenonJa: "津波",
    level: "special-warning",
    easyName: "とても大きい津波の警報（大津波警報）",
    enName: "Major tsunami warning (大津波警報)",
  },
  津波警報: {
    phenomenonJa: "津波",
    level: "warning",
    easyName: "津波の警報（津波警報）",
    enName: "Tsunami warning (津波警報)",
  },
  津波注意報: {
    phenomenonJa: "津波",
    level: "advisory",
    easyName: "津波の注意報（津波注意報）",
    enName: "Tsunami advisory (津波注意報)",
  },
};

/** Level suffixes, longest first so 特別警報 wins over 警報. */
const LEVEL_SUFFIXES: { suffix: string; level: Exclude<WarningLevel, "unknown"> }[] = [
  { suffix: "特別警報", level: "special-warning" },
  { suffix: "警報", level: "warning" },
  { suffix: "注意報", level: "advisory" },
];

const LEVEL_WORD: Record<
  Exclude<WarningLevel, "unknown">,
  Record<WarningLocale, string>
> = {
  "special-warning": {
    ja: "特別警報",
    easy: "特別警報（一番危ないお知らせ）",
    en: "emergency warning",
  },
  warning: { ja: "警報", easy: "警報（危ないお知らせ）", en: "warning" },
  advisory: { ja: "注意報", easy: "注意報（気をつけるお知らせ）", en: "advisory" },
};

/** Level framing sentence, prepended to the phenomenon guidance. */
const LEVEL_GUIDANCE: Record<
  Exclude<WarningLevel, "unknown">,
  Record<WarningLocale, string>
> = {
  "special-warning": {
    ja: "特別警報は警報よりさらに危険な状況で発表されます。命を守る行動を最優先にしてください。",
    easy: "命が危ないです。すぐに安全な場所へ行ってください。",
    en: "An emergency warning is the highest level, issued when a disaster is very likely or already occurring. Take action to protect your life immediately.",
  },
  warning: {
    ja: "重大な災害のおそれがあります。自治体や気象庁の最新情報を確認してください。",
    easy: "危ないお知らせです。住んでいる市や町、気象庁の新しい知らせを聞いてください。",
    en: "A serious disaster may occur. Check the latest information from your municipality and the Japan Meteorological Agency (JMA).",
  },
  advisory: {
    ja: "災害のおそれがあります。最新情報に注意してください。",
    easy: "気をつけるお知らせです。新しい知らせを聞いてください。",
    en: "A disaster may occur. Pay attention to the latest information.",
  },
};

/** Label making clear the guidance is general, not an official instruction. */
const GUIDANCE_LABEL: Record<WarningLocale, string> = {
  ja: "一般的な注意（公式の避難指示ではありません）: ",
  easy: "気をつけること（市や町の指示ではありません）: ",
  en: "General guidance (not an official instruction): ",
};

/** Marker attached when a kindName is not in the dictionary. */
export const UNTRANSLATED_MARKER: Record<WarningLocale, string> = {
  ja: "",
  easy: "［翻訳できませんでした。元の日本語です］",
  en: "[untranslated — original Japanese shown]",
};

/** Disclaimer for localized output, per locale. */
export const LOCALIZED_WARNINGS_DISCLAIMER: Record<WarningLocale, string> = {
  ja: "※公式の緊急速報の代替ではありません。自治体・気象庁の公式情報を確認してください。",
  easy: "※これは公式の知らせの代わりではありません。住んでいる市や町、気象庁の知らせを聞いてください。",
  en: "Note: This is not a substitute for official emergency alerts. Check official information from your municipality and the Japan Meteorological Agency (JMA).",
};

/** Known status values （発表/継続/解除） per locale; unknown stays verbatim. */
const STATUS_WORD: Record<string, Record<WarningLocale, string>> = {
  発表: { ja: "発表", easy: "新しく出ました", en: "issued" },
  継続: { ja: "継続", easy: "続いています", en: "continuing" },
  解除: { ja: "解除", easy: "終わりました", en: "lifted" },
};

export interface LocalizedWarning {
  locale: WarningLocale;
  /** Original warning item, unchanged, for attribution and audit. */
  original: WarningItem;
  /** Localized kind name; original Japanese when untranslated. */
  kindName: string;
  /** Dictionary phenomenon name (Japanese), when recognized. */
  phenomenonJa?: string;
  level: WarningLevel;
  /** WARNING_LEVEL_SEVERITY[level], for ordering. */
  severity: number;
  /** Area name, passed through untranslated (proper noun). */
  areaName: string;
  /** Localized status （発表/継続/解除）, or the original verbatim. */
  statusText?: string;
  /**
   * True when the kind name was converted by the dictionary (always
   * true for locale "ja", which is the original language). False
   * means kindName/headline show the original Japanese plus
   * untranslatedMarker — never a guessed translation.
   */
  translated: boolean;
  /** Explicit marker when translated is false; absent otherwise. */
  untranslatedMarker?: string;
  /** One-line summary suitable for notification titles. */
  headline: string;
  /**
   * Generic action guidance with its "not an official instruction"
   * label. Absent for untranslated kinds: no guidance is fabricated
   * for a phenomenon we do not recognize.
   */
  guidance?: string;
}

interface ParsedKind {
  phenomenonJa: string;
  level: Exclude<WarningLevel, "unknown">;
  easyName?: string;
  enName?: string;
}

function parseKindName(kindName: string): ParsedKind | undefined {
  // Object.hasOwn: inherited names ("toString", "constructor", ...)
  // are not dictionary entries and must fail closed as unknown.
  const exact = Object.hasOwn(EXACT_KINDS, kindName)
    ? EXACT_KINDS[kindName]
    : undefined;
  if (exact) return exact;
  for (const { suffix, level } of LEVEL_SUFFIXES) {
    if (kindName.endsWith(suffix) && kindName.length > suffix.length) {
      const phenomenonJa = kindName.slice(0, -suffix.length);
      if (Object.hasOwn(PHENOMENA, phenomenonJa)) {
        return { phenomenonJa, level };
      }
      return undefined;
    }
  }
  return undefined;
}

/**
 * Warning level of a kindName, for severity decisions (e.g. watcher
 * notification urgency) rather than translation. Unlike
 * parseKindName/localizeWarning — which fail closed to "unknown"
 * when the phenomenon is outside the dictionary, because guessing a
 * translation would fabricate guidance — this reads the level from
 * the suffix alone: 火山噴火警報 is a 警報 (warning) even though the
 * phenomenon is untranslated, and 未知現象特別警報 is a
 * special-warning. Exact-match kinds win first （大津波警報 is a
 * special-warning, not a plain 警報； 土砂災害警戒情報 has no level
 * suffix but is warning-level). A bare suffix with no phenomenon
 * （警報 alone) and names with no level suffix are "unknown": the
 * level is never invented. Localization behavior is unchanged.
 */
export function warningLevelForKind(kindName: string): WarningLevel {
  if (typeof kindName !== "string") {
    throw new TypeError(
      `kindName must be a string, got ${kindName === null ? "null" : typeof kindName}`,
    );
  }
  const exact = Object.hasOwn(EXACT_KINDS, kindName)
    ? EXACT_KINDS[kindName]
    : undefined;
  if (exact) return exact.level;
  for (const { suffix, level } of LEVEL_SUFFIXES) {
    if (kindName.endsWith(suffix) && kindName.length > suffix.length) {
      return level;
    }
  }
  return "unknown";
}

function capitalize(s: string): string {
  return s.length === 0 ? s : s[0].toUpperCase() + s.slice(1);
}

/**
 * Localize one warning item. Deterministic and offline.
 * Unknown kinds fail closed: original Japanese + explicit marker,
 * no guidance (see module comment).
 */
export function localizeWarning(
  warning: WarningItem,
  locale: WarningLocale,
): LocalizedWarning {
  const statusText = warning.status
    ? (STATUS_WORD[warning.status]?.[locale] ?? warning.status)
    : undefined;
  const parsed = parseKindName(warning.kindName);

  if (locale === "ja") {
    const level = parsed?.level ?? "unknown";
    return {
      locale,
      original: warning,
      kindName: warning.kindName,
      phenomenonJa: parsed?.phenomenonJa,
      level,
      severity: WARNING_LEVEL_SEVERITY[level],
      areaName: warning.areaName,
      statusText,
      translated: true,
      headline: `${warning.areaName}: ${warning.kindName}${
        statusText ? ` (${statusText})` : ""
      }`,
      guidance: parsed
        ? GUIDANCE_LABEL.ja +
          LEVEL_GUIDANCE[parsed.level].ja +
          PHENOMENA[parsed.phenomenonJa].guidance.ja
        : undefined,
    };
  }

  if (!parsed) {
    const marker = UNTRANSLATED_MARKER[locale];
    return {
      locale,
      original: warning,
      kindName: warning.kindName,
      level: "unknown",
      severity: WARNING_LEVEL_SEVERITY.unknown,
      areaName: warning.areaName,
      statusText,
      translated: false,
      untranslatedMarker: marker,
      headline: `${warning.areaName}: ${warning.kindName} ${marker}`,
    };
  }

  const entry = PHENOMENA[parsed.phenomenonJa];
  const kindName =
    locale === "easy"
      ? (parsed.easyName ??
        `${entry.easy}の${LEVEL_WORD[parsed.level].easy}（${warning.kindName}）`)
      : (parsed.enName ??
        `${capitalize(entry.en)} ${LEVEL_WORD[parsed.level].en} (${warning.kindName})`);
  const headline =
    locale === "easy"
      ? `${warning.areaName}に「${kindName}」が出ています。${
          statusText ? `${statusText}。` : ""
        }`
      : `${kindName} in ${warning.areaName}${
          statusText ? ` (${statusText})` : ""
        }.`;
  return {
    locale,
    original: warning,
    kindName,
    phenomenonJa: parsed.phenomenonJa,
    level: parsed.level,
    severity: WARNING_LEVEL_SEVERITY[parsed.level],
    areaName: warning.areaName,
    statusText,
    translated: true,
    headline,
    guidance:
      GUIDANCE_LABEL[locale] +
      LEVEL_GUIDANCE[parsed.level][locale] +
      (locale === "en" ? " " : "") +
      entry.guidance[locale],
  };
}

/**
 * Localize a list of warnings, ordered by severity descending
 * （特別警報 first, untranslated/unknown last). The sort is stable:
 * entries of equal severity keep their input order, so the source
 * ordering within a level is preserved.
 */
export function formatWarnings(
  warnings: WarningItem[],
  locale: WarningLocale,
): LocalizedWarning[] {
  return warnings
    .map((w) => localizeWarning(w, locale))
    .sort((a, b) => b.severity - a.severity);
}

/** Result of selectWarningsForLimit: kept and omitted items, both in source order. */
export interface WarningLimitSelection {
  items: WarningItem[];
  omitted: WarningItem[];
  /** Omitted count per warning level (all four levels always present). */
  omittedLevelCounts: Record<WarningLevel, number>;
}

/**
 * Retention rank for limit truncation. Unknown level ranks ABOVE
 * advisory (fail-closed, mirroring get_tsunami's unknown-above-
 * advisory order): a kind whose level cannot be read might be
 * severe, so it must not be dropped while known advisories stay.
 * This is a retention rank only; WARNING_LEVEL_SEVERITY (display
 * severity, unknown last) is unchanged.
 */
const WARNING_LIMIT_RANK: Record<WarningLevel, number> = {
  "special-warning": 3,
  warning: 2,
  unknown: 1,
  advisory: 0,
};

/**
 * Choose which warnings survive a display/response limit so that
 * truncation never drops a special warning, warning, or
 * unknown-level item while keeping a known advisory (source-order
 * slicing did exactly that when severe items sat late in the
 * bulletin). Level is read by warningLevelForKind (suffix-based),
 * so an untranslated 未知現象特別警報 is retained as a special
 * warning even though localization cannot translate it. Kept and
 * omitted items both keep source order; equal ranks keep source
 * order. The input array is not mutated.
 */
export function selectWarningsForLimit(
  warnings: WarningItem[],
  limit: number,
): WarningLimitSelection {
  if (!Array.isArray(warnings)) {
    throw new TypeError(
      `warnings must be an array, got ${warnings === null ? "null" : typeof warnings}`,
    );
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer, got ${limit}`);
  }
  const ranked = warnings.map((warning, index) => ({
    index,
    level: warningLevelForKind(warning.kindName),
  }));
  const keep = new Set(
    [...ranked]
      .sort(
        (a, b) =>
          WARNING_LIMIT_RANK[b.level] - WARNING_LIMIT_RANK[a.level] ||
          a.index - b.index,
      )
      .slice(0, limit)
      .map((r) => r.index),
  );
  const items: WarningItem[] = [];
  const omitted: WarningItem[] = [];
  const omittedLevelCounts: Record<WarningLevel, number> = {
    "special-warning": 0,
    warning: 0,
    unknown: 0,
    advisory: 0,
  };
  warnings.forEach((warning, index) => {
    if (keep.has(index)) {
      items.push(warning);
    } else {
      omitted.push(warning);
      omittedLevelCounts[ranked[index].level] += 1;
    }
  });
  return { items, omitted, omittedLevelCounts };
}
