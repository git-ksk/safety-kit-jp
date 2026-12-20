function isZonedDateTime(value: string | undefined, allowEndOfDay: boolean): value is string {
  if (value === undefined) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!m || m[0] !== value) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const fraction = m[7];
  const zoneHour = Number(m[8] ?? 0);
  const zoneMinute = Number(m[9] ?? 0);
  const validHour = hour <= 23 || (allowEndOfDay && hour === 24 && minute === 0 && second === 0 &&
    (fraction === undefined || /^0+$/u.test(fraction)));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 &&
    day >= 1 && day <= (days[month - 1] ?? 0) &&
    validHour && minute <= 59 && second <= 59 &&
    zoneHour <= 14 && zoneMinute <= 59 && (zoneHour !== 14 || zoneMinute === 0) &&
    Number.isFinite(Date.parse(value));
}

/** The original strict warning transmission clock still excludes hour 24. */
export function isJmaZonedDateTime(value: string | undefined): value is string {
  return isZonedDateTime(value, false);
}

/** XML production S: SP, HT, LF, and CR. */
function isXmlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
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
  let start = 0;
  let end = value.length;
  // Scan the two boundaries once; do not search from inside the value.
  while (start < end && isXmlSpace(value.charCodeAt(start))) start++;
  while (end > start && isXmlSpace(value.charCodeAt(end - 1))) end--;
  if (start === end || (start === 0 && end === value.length)) return value;
  const trimmed = value.slice(start, end);
  // xs:dateTime permits 24:00:00 (zero fraction only) as next midnight.
  return isZonedDateTime(trimmed, true) ? trimmed : value;
}
