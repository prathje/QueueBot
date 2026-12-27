/**
 * Every clock time that appears in an image, with its time zone: "20:00 CET". A Discord timestamp adapts to its
 * reader, a picture does not, and it gets forwarded; without the zone it would be wrong for half of its readers.
 *
 * The service layer gives timestamps and a zone to buildTimeLabels() and passes the result on; it formats nothing
 * by hand. Pure: no clock is read, `now` comes from the caller. There are no relative words ("today"), because
 * they are wrong as soon as the picture is looked at a day later. The language is fixed, so every server produces
 * the same text.
 */
import type { Schedule } from '../schedule';
import type { RegistrationImageData } from './registration';
import type { ImageLabels } from './types';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A date further away than this gets its year. Closer than that the weekday and the month are clear enough. */
const YEAR_SHOWN_FROM = 180 * DAY;
const FALLBACK_ZONE = 'UTC';

/**
 * Which abbreviations Intl knows depends on the locale: "CET" and "BST" are only in en-GB, "EST" in en-US, "AEDT"
 * in en-AU, and so on; the others answer "GMT+1". The first locale with a name wins.
 */
const NAMING_LOCALES = ['en-GB', 'en-US', 'en-AU', 'en-NZ', 'en-ZA'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface ZoneFormatters {
  wall: Intl.DateTimeFormat;
  names: Intl.DateTimeFormat[];
}

const cache = new Map<string, ZoneFormatters>();

function createFormatters(timeZone: string): ZoneFormatters {
  return {
    wall: new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    }),
    names: NAMING_LOCALES.map((locale) => new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'short' })),
  };
}

/** The formatters of a zone; those of UTC for a name that is not a time zone. */
function formattersOf(timeZone: string): ZoneFormatters {
  // Without a name Intl would silently take the zone of the server.
  const wanted = typeof timeZone === 'string' && timeZone !== '' ? timeZone : FALLBACK_ZONE;
  let formatters = cache.get(wanted);
  if (!formatters) {
    try {
      formatters = createFormatters(wanted);
    } catch {
      formatters = createFormatters(FALLBACK_ZONE);
    }
    cache.set(wanted, formatters);
  }
  return formatters;
}

interface WallClock {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function wallClock(timestampMs: number, timeZone: string): WallClock {
  const parts: Record<string, number> = {};
  for (const part of formattersOf(timeZone).wall.formatToParts(timestampMs)) parts[part.type] = Number(part.value);
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour % 24,
    minute: parts.minute,
  };
}

/** Whether Intl can format it: finite, and in the range of a Date. */
const isTimestamp = (value: number | undefined): value is number =>
  typeof value === 'number' && !Number.isNaN(new Date(value).getTime());

/**
 * The zone as it is written behind a time at that moment: "CET" in winter and "CEST" in summer for Europe/Berlin.
 * A zone without a common abbreviation gets its offset: "UTC+3", "UTC+5:30". A name that is not a time zone is
 * read as UTC. '' for a timestamp that is none.
 */
export function zoneAbbreviation(timestampMs: number, timeZone: string): string {
  if (!isTimestamp(timestampMs)) return '';
  for (const formatter of formattersOf(timeZone).names) {
    const name = formatter.formatToParts(timestampMs).find((part) => part.type === 'timeZoneName')?.value;
    // Not "GMT+1": that is how Intl says that it has no name.
    if (name && /^[A-Z]{2,5}$/.test(name)) return name;
  }
  const wall = wallClock(timestampMs, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const offset = Math.round((asUtc - Math.floor(timestampMs / MINUTE) * MINUTE) / MINUTE);
  if (offset === 0) return 'UTC';
  const hours = Math.floor(Math.abs(offset) / 60);
  const minutes = Math.abs(offset) % 60;
  return `UTC${offset < 0 ? '-' : '+'}${hours}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}`;
}

const twoDigits = (value: number): string => String(value).padStart(2, '0');

/** "20:00 CET". '' for a timestamp that is none. */
export function formatClock(timestampMs: number, timeZone: string): string {
  if (!isTimestamp(timestampMs)) return '';
  const { hour, minute } = wallClock(timestampMs, timeZone);
  return `${twoDigits(hour)}:${twoDigits(minute)} ${zoneAbbreviation(timestampMs, timeZone)}`;
}

/**
 * "Sat 2 Jan": the day on which the moment falls in that zone. A date more than half a year away from `nowMs` has
 * its year too: "Sat 2 Jan 2027". '' for a timestamp that is none.
 */
export function formatDate(timestampMs: number, timeZone: string, nowMs: number): string {
  if (!isTimestamp(timestampMs)) return '';
  const { year, month, day } = wallClock(timestampMs, timeZone);
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  const withYear = Math.abs(timestampMs - nowMs) > YEAR_SHOWN_FROM ? ` ${year}` : '';
  return `${weekday} ${day} ${MONTHS[month - 1]}${withYear}`;
}

/** "Sat 2 Jan, 20:00 CET": always the date itself (see formatDate), never "today". '' for a timestamp that is none. */
export function formatDateTime(timestampMs: number, timeZone: string, nowMs: number): string {
  if (!isTimestamp(timestampMs)) return '';
  return `${formatDate(timestampMs, timeZone, nowMs)}, ${formatClock(timestampMs, timeZone)}`;
}

const sameDay = (a: number, b: number, timeZone: string): boolean => {
  const [first, second] = [wallClock(a, timeZone), wallClock(b, timeZone)];
  return first.year === second.year && first.month === second.month && first.day === second.day;
};

/** When a round starts. A plain number counts as an estimate while it is ahead, unless it is `startAt`. */
export type StartTime = number | { at: number; estimated: boolean };

export interface TimeLabelInput {
  /** IANA name, e.g. "Europe/Berlin". An unknown one is read as UTC, and the texts say UTC. */
  timeZone: string;
  now: number;
  /** Start of the tournament. */
  startAt?: number;
  checkinOpensAt?: number;
  /** When it closes, if that is not the start. */
  checkinClosesAt?: number;
  /** By round, 1-based. */
  roundStarts?: Record<number, StartTime>;
  finalStart?: StartTime;
  expectedEnd?: number;
  /** For "Updated Sat 2 Jan, 20:31 CET" at the bottom. Default `now`. */
  updatedAt?: number;
  /** Goes behind the "Updated ..." at the bottom, e.g. "teams of 2 are drafted at the start". */
  footerNote?: string;
}

export interface TimeLabels {
  /** For renderTournamentImage() and renderPlanImage(). */
  labels: ImageLabels;
  /** For renderRegistrationImage(): spread it into the data. */
  registration: Pick<RegistrationImageData, 'startText' | 'footer'>;
}

/** All the time texts of the images of one tournament. What is not given (or not a timestamp) is left out. */
export function buildTimeLabels(input: TimeLabelInput): TimeLabels {
  const { timeZone, now, startAt, checkinOpensAt, checkinClosesAt, finalStart, expectedEnd } = input;

  /** For the narrow head of a round: "20:19 CET", and "~20:38 CET" for an estimate. */
  const compact = (start: StartTime | undefined): string => {
    if (start === undefined) return '';
    const { at, estimated } =
      typeof start === 'number' ? { at: start, estimated: start > now && start !== startAt } : start;
    const clock = formatClock(at, timeZone);
    return clock && estimated ? `~${clock}` : clock;
  };

  const labels: ImageLabels = {};
  if (isTimestamp(startAt)) {
    labels.start = `Starts ${formatDateTime(startAt, timeZone, now)}`;
    labels.date = formatDate(startAt, timeZone, now);
  }
  if (isTimestamp(expectedEnd)) {
    // The image names the day of the start: an end after midnight needs its own.
    const otherDay = isTimestamp(startAt) && !sameDay(startAt, expectedEnd, timeZone);
    const text = otherDay ? formatDateTime(expectedEnd, timeZone, now) : formatClock(expectedEnd, timeZone);
    labels.expectedEnd = `about ${text}`;
  }
  const rounds: Record<number, string> = {};
  for (const [round, start] of Object.entries(input.roundStarts ?? {})) {
    const text = compact(start);
    if (text) rounds[Number(round)] = text;
  }
  if (Object.keys(rounds).length > 0) labels.rounds = rounds;
  const final = compact(finalStart);
  if (final) labels.final = final;
  const updated = formatDateTime(input.updatedAt ?? now, timeZone, now);
  const footer = [updated && `Updated ${updated}`, input.footerNote].filter(Boolean).join(' · ');
  if (footer) labels.footer = footer;

  /** The clock alone on the day of the start, else with the date. */
  const near = (at: number | undefined): string => {
    if (!isTimestamp(at)) return '';
    const onTheDay = isTimestamp(startAt) && sameDay(startAt, at, timeZone);
    return onTheDay ? formatClock(at, timeZone) : formatDateTime(at, timeZone, now);
  };
  const [opens, closes] = [near(checkinOpensAt), near(checkinClosesAt)];
  const checkin =
    opens && closes
      ? `check-in ${opens} to ${closes}`
      : opens
        ? `check-in opens ${opens}`
        : closes && `check-in closes ${closes}`;
  const startText = [labels.start, checkin].filter(Boolean).join(' · ');
  return {
    labels,
    registration: { ...(startText ? { startText } : {}), ...(footer ? { footer } : {}) },
  };
}

/** The times of getSchedule() as input of buildTimeLabels(): what is not paired yet is an estimate. */
export function timesFromSchedule(
  schedule: Pick<Schedule, 'entries' | 'estimatedEnd'>,
): Pick<TimeLabelInput, 'roundStarts' | 'finalStart' | 'expectedEnd'> {
  const roundStarts: Record<number, StartTime> = {};
  let finalStart: StartTime | undefined;
  for (const entry of schedule.entries) {
    const start = { at: entry.start, estimated: entry.status === 'upcoming' };
    if (entry.round === null) finalStart = start;
    else roundStarts[entry.round] = start;
  }
  return { roundStarts, ...(finalStart ? { finalStart } : {}), expectedEnd: schedule.estimatedEnd };
}

const CLOCK = /\b\d{1,2}:\d{2}\b/;
/** A clock time together with its zone, as formatClock() writes it. */
const ZONED_CLOCK = /\b\d{2}:\d{2} (?:UTC[+-]\d{1,2}(?::\d{2})?|[A-Z]{2,5})(?![\w:+-])/g;

/** Whether the text has something that looks like a clock time in it. A game score such as "10:12" does, too. */
export const hasClock = (text: string): boolean => CLOCK.test(text);

/** Whether the text has a clock time without a zone behind it: such a text must not get into an image. */
export const hasUnzonedClock = (text: string): boolean => hasClock(text.replace(ZONED_CLOCK, ''));
