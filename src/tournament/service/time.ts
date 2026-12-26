/**
 * The start time an administrator types, and how times are shown. Pure: no clock is read.
 *
 * Format: `YYYY-MM-DD HH:mm` (24 hours; a `T` instead of the blank is accepted too), read as wall-clock time in an
 * IANA time zone, by default Europe/Berlin. The bot echoes the result as a Discord timestamp, which every reader
 * sees in their own time zone, so a misunderstanding shows right away.
 *
 * Daylight saving time:
 *  - a time that does not exist (the hour that is skipped in spring, e.g. 2026-03-29 02:30 in Berlin) is refused;
 *  - a time that exists twice (the hour that is repeated in autumn, e.g. 2026-10-25 02:30 in Berlin) is taken as
 *    the earlier of the two, and the result says so (`ambiguous`).
 */

export const DEFAULT_TIMEZONE = 'Europe/Berlin';
export const START_FORMAT = 'YYYY-MM-DD HH:mm';

export type ParsedLocalTime =
  | { ok: true; at: number; /** The wall-clock time exists twice; `at` is the earlier one. */ ambiguous: boolean }
  | { ok: false; error: string };

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** The wall-clock time of an instant in a time zone. */
export function wallClockAt(at: number, timeZone: string): WallClock & { second: number } {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(new Date(at))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour % 24,
    minute: parts.minute,
    second: parts.second,
  };
}

/** How far the zone is ahead of UTC at that instant, in milliseconds (Berlin in winter: +3 600 000). */
export function zoneOffsetMs(at: number, timeZone: string): number {
  const wall = wallClockAt(at, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return asUtc - Math.floor(at / 1000) * 1000;
}

const INPUT = /^(\d{4})-(\d{2})-(\d{2})(?:[ T]+)(\d{1,2}):(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Reads `YYYY-MM-DD HH:mm` as wall-clock time in `timeZone`. */
export function parseLocalDateTime(input: string, timeZone: string = DEFAULT_TIMEZONE): ParsedLocalTime {
  if (!isValidTimeZone(timeZone)) return { ok: false, error: `\`${timeZone}\` is not a time zone the bot knows.` };
  const match = INPUT.exec(String(input).trim());
  if (!match) {
    return { ok: false, error: `Please give the time as \`${START_FORMAT}\`, for example \`2026-01-17 19:30\`.` };
  }
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(localAsUtc);
  if (
    hour > 23 ||
    minute > 59 ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return { ok: false, error: `\`${match[0]}\` is not a date and time that exists.` };
  }

  // The offset of the zone a day before and a day after covers both sides of any change in between.
  const offsets = new Set([zoneOffsetMs(localAsUtc - DAY_MS, timeZone), zoneOffsetMs(localAsUtc + DAY_MS, timeZone)]);
  const candidates: number[] = [];
  for (const offset of offsets) {
    const at = localAsUtc - offset;
    const wall = wallClockAt(at, timeZone);
    if (
      wall.year === year &&
      wall.month === month &&
      wall.day === day &&
      wall.hour === hour &&
      wall.minute === minute
    ) {
      candidates.push(at);
    }
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      error: `\`${match[0]}\` does not exist in ${timeZone}: the clocks are put forward over it. Pick another time.`,
    };
  }
  return { ok: true, at: Math.min(...candidates), ambiguous: candidates.length > 1 };
}

export type DiscordTimeStyle = 't' | 'T' | 'd' | 'D' | 'f' | 'F' | 'R';

/** A point in time the way Discord shows it in the reader's own time zone, e.g. `<t:1768674600:F>`. */
export function discordTime(at: number, style: DiscordTimeStyle = 'F'): string {
  return `<t:${Math.floor(at / 1000)}:${style}>`;
}

/** `<long date and time> (<in 3 hours>)`. */
export function discordTimeWithRelative(at: number): string {
  return `${discordTime(at, 'F')} (${discordTime(at, 'R')})`;
}

/** The wall-clock time of an instant as `YYYY-MM-DD HH:mm`, for logs and the debug summary. */
export function formatLocalDateTime(at: number, timeZone: string = DEFAULT_TIMEZONE): string {
  const wall = wallClockAt(at, timeZone);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${wall.year}-${two(wall.month)}-${two(wall.day)} ${two(wall.hour)}:${two(wall.minute)}`;
}
