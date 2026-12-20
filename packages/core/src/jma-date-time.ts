/** JMA XML clock: strict calendar time with explicit zone. */
export function isJmaZonedDateTime(value: string | undefined): value is string {
  if (value === undefined) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!m || m[0] !== value) return false;
  const [year, month, day, hour, minute, second, zoneHour, zoneMinute] =
    m.slice(1).map((part) => Number(part ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 &&
    day >= 1 && day <= (days[month - 1] ?? 0) &&
    hour <= 23 && minute <= 59 && second <= 59 &&
    zoneHour <= 14 && zoneMinute <= 59 && (zoneHour !== 14 || zoneMinute === 0) &&
    Number.isFinite(Date.parse(value));
}

/**
 * xs:dateTime collapses XML whitespace. For the JMA timestamp forms
 * displayed or persisted by the guarded products, remove only edge XML
 * whitespace, and only when the remainder is a valid zoned clock. Keep
 * malformed/padding-only values intact for each caller's existing hold,
 * and never normalize interior whitespace or relaxed Date.parse inputs.
 */
export function normalizeJmaDateTimePadding(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.replace(/^[ \t\n\r]+|[ \t\n\r]+$/gu, "");
  return trimmed !== value && isJmaZonedDateTime(trimmed) ? trimmed : value;
}
