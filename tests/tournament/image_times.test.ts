import { getSchedule } from '../../src/tournament';
import {
  buildPlanLayout,
  buildRegistrationLayout,
  buildTimeLabels,
  buildTournamentLayout,
  buildViewModel,
  formatClock,
  formatDateTime,
  hasUnzonedClock,
  timesFromSchedule,
  zoneAbbreviation,
} from '../../src/tournament/image';
import { begun, checkLayout, checkTimes, fakeMeasure, MINUTE, playRound, T0 } from './image_helpers';

const BERLIN = 'Europe/Berlin';
const HOUR = 60 * MINUTE;
/** Sat 2 Jan 2027, 20:00 in Berlin. */
const START = Date.UTC(2027, 0, 2, 19, 0);

describe('time texts', () => {
  it('formats a clock time and a date with the zone', () => {
    expect(formatClock(START, BERLIN)).toBe('20:00 CET');
    expect(formatClock(Date.UTC(2027, 6, 2, 18, 0), BERLIN)).toBe('20:00 CEST');
    expect(formatClock(START, 'America/New_York')).toBe('14:00 EST');
    expect(formatClock(START, 'Europe/London')).toBe('19:00 GMT');
    expect(formatClock(START, 'UTC')).toBe('19:00 UTC');
    expect(formatDateTime(START, BERLIN, START - 3 * HOUR)).toBe('Sat 2 Jan, 20:00 CET');
  });

  it('Europe/Berlin on the day summer time begins (last Sunday of March): 01:59 CET, then 03:00 CEST', () => {
    const change = Date.UTC(2027, 2, 28, 1, 0);
    expect(formatClock(change - MINUTE, BERLIN)).toBe('01:59 CET');
    expect(formatClock(change, BERLIN)).toBe('03:00 CEST');
    expect(formatDateTime(change, BERLIN, change)).toBe('Sun 28 Mar, 03:00 CEST');
  });

  it('Europe/Berlin on the day it ends (last Sunday of October): the hour that comes twice differs by its zone', () => {
    const change = Date.UTC(2027, 9, 31, 1, 0);
    expect(formatClock(change - 30 * MINUTE, BERLIN)).toBe('02:30 CEST');
    expect(formatClock(change + 30 * MINUTE, BERLIN)).toBe('02:30 CET');
    const { labels } = buildTimeLabels({
      timeZone: BERLIN,
      now: change - HOUR,
      roundStarts: { 1: change - 30 * MINUTE, 2: change + 30 * MINUTE },
    });
    expect(labels.rounds).toEqual({ 1: '~02:30 CEST', 2: '~02:30 CET' });
  });

  it('writes the offset for a zone without an abbreviation', () => {
    expect(formatClock(START, 'Europe/Moscow')).toBe('22:00 UTC+3');
    expect(formatClock(START, 'America/Sao_Paulo')).toBe('16:00 UTC-3');
    expect(formatDateTime(START, 'Asia/Kolkata', START)).toBe('Sun 3 Jan, 00:30 UTC+5:30');
    expect(formatClock(START, 'America/St_Johns')).toBe('15:30 UTC-3:30');
    expect(formatClock(START, 'Etc/GMT-1')).toBe('20:00 UTC+1');
    // Zero offset without a name of its own: the Azores in summer.
    expect(zoneAbbreviation(Date.UTC(2027, 6, 2), 'Atlantic/Azores')).toBe('UTC');
  });

  it.each([
    'Europe/Berlin',
    'Europe/London',
    'Europe/Lisbon',
    'Europe/Moscow',
    'America/New_York',
    'America/Sao_Paulo',
    'America/St_Johns',
    'Asia/Tokyo',
    'Asia/Kathmandu',
    'Australia/Sydney',
    'Pacific/Auckland',
    'Pacific/Chatham',
    'Africa/Johannesburg',
    'Etc/GMT+12',
  ])('%s: always a zone the check recognises, in winter and in summer', (zone) => {
    for (const month of [0, 6]) expect(hasUnzonedClock(formatClock(Date.UTC(2027, month, 2), zone))).toBe(false);
  });

  it('reads an unknown zone as UTC, says so, and never throws', () => {
    for (const zone of ['Mars/Olympus', '', 'CET+nonsense', undefined as unknown as string]) {
      expect(formatClock(START, zone)).toBe('19:00 UTC');
      expect(formatDateTime(START, zone, START)).toBe('Sat 2 Jan, 19:00 UTC');
    }
  });

  it('gives no text for something that is not a timestamp', () => {
    for (const at of [Number.NaN, Number.POSITIVE_INFINITY, 9e15]) {
      expect(formatClock(at, BERLIN)).toBe('');
      expect(formatDateTime(at, BERLIN, START)).toBe('');
      const { labels, registration } = buildTimeLabels({
        timeZone: BERLIN,
        now: at,
        startAt: at,
        checkinOpensAt: at,
        roundStarts: { 1: at },
        finalStart: at,
        expectedEnd: at,
      });
      expect(labels).toEqual({});
      expect(registration).toEqual({});
    }
  });

  it('takes the date in the zone, not in UTC: midnight is 00:00 of the new day', () => {
    const midnight = Date.UTC(2027, 0, 2, 23, 0);
    expect(formatDateTime(midnight - MINUTE, BERLIN, START)).toBe('Sat 2 Jan, 23:59 CET');
    expect(formatDateTime(midnight, BERLIN, START)).toBe('Sun 3 Jan, 00:00 CET');
    expect(formatDateTime(midnight, 'America/New_York', START)).toBe('Sat 2 Jan, 18:00 EST');
  });

  it('crosses the end of a year, and adds the year only to a date that is far away', () => {
    const newYear = Date.UTC(2026, 11, 31, 23, 0);
    expect(formatDateTime(newYear - MINUTE, BERLIN, newYear)).toBe('Thu 31 Dec, 23:59 CET');
    expect(formatDateTime(newYear, BERLIN, newYear - HOUR)).toBe('Fri 1 Jan, 00:00 CET');
    expect(formatDateTime(START, BERLIN, Date.UTC(2026, 11, 26))).toBe('Sat 2 Jan, 20:00 CET');
    expect(formatDateTime(START, BERLIN, Date.UTC(2026, 3, 1))).toBe('Sat 2 Jan 2027, 20:00 CET');
    expect(formatDateTime(START, BERLIN, Date.UTC(2028, 3, 1))).toBe('Sat 2 Jan 2027, 20:00 CET');
  });

  it('tells zoned from unzoned clock times', () => {
    for (const text of ['20:00 CET', 'about 21:45 UTC+5:30', '~20:20 CEST', 'Updated 19:12 CET · teams of 2', 'done']) {
      expect(hasUnzonedClock(text)).toBe(false);
    }
    for (const text of ['20:00', 'about 21:45', '20:00 · check-in 19:45 CET', '20:00 uhr', '9:10', '20:00 CET 21:00']) {
      expect(hasUnzonedClock(text)).toBe(true);
    }
  });
});

describe('buildTimeLabels', () => {
  it('builds every time text of a tournament', () => {
    const times = buildTimeLabels({
      timeZone: BERLIN,
      now: START + 31 * MINUTE,
      startAt: START,
      checkinOpensAt: START - 15 * MINUTE,
      roundStarts: { 1: START, 2: START + 19 * MINUTE, 3: START + 38 * MINUTE },
      finalStart: { at: START + 76 * MINUTE, estimated: false },
      expectedEnd: START + 105 * MINUTE,
      footerNote: 'teams of 2',
    });
    expect(times).toEqual({
      labels: {
        start: 'Starts Sat 2 Jan, 20:00 CET',
        date: 'Sat 2 Jan',
        rounds: { 1: '20:00 CET', 2: '20:19 CET', 3: '~20:38 CET' },
        final: '21:16 CET',
        expectedEnd: 'about 21:45 CET',
        footer: 'Updated Sat 2 Jan, 20:31 CET · teams of 2',
      },
      registration: {
        startText: 'Starts Sat 2 Jan, 20:00 CET · check-in opens 19:45 CET',
        footer: 'Updated Sat 2 Jan, 20:31 CET · teams of 2',
      },
    });
  });

  it('leaves out what is not given; the planned start of the tournament is no estimate', () => {
    expect(buildTimeLabels({ timeZone: BERLIN, now: START })).toEqual({
      labels: { footer: 'Updated Sat 2 Jan, 20:00 CET' },
      registration: { footer: 'Updated Sat 2 Jan, 20:00 CET' },
    });
    const planned = buildTimeLabels({
      timeZone: BERLIN,
      now: START - 48 * HOUR,
      startAt: START,
      roundStarts: { 1: START },
      checkinOpensAt: START - 24 * HOUR,
      updatedAt: START - 49 * HOUR,
    });
    expect(planned.labels.rounds).toEqual({ 1: '20:00 CET' });
    expect(planned.labels.footer).toBe('Updated Thu 31 Dec, 19:00 CET');
    // On another day than the start the check-in needs its date.
    expect(planned.registration.startText).toBe('Starts Sat 2 Jan, 20:00 CET · check-in opens Fri 1 Jan, 20:00 CET');
  });

  it('an end after midnight has its own date, as the image only names the day of the start', () => {
    const late = START + 3 * HOUR;
    const labels = (expectedEnd: number) =>
      buildTimeLabels({ timeZone: BERLIN, now: late, startAt: late, expectedEnd }).labels;
    expect(labels(late + 30 * MINUTE)).toMatchObject({ date: 'Sat 2 Jan', expectedEnd: 'about 23:30 CET' });
    expect(labels(late + 2 * HOUR).expectedEnd).toBe('about Sun 3 Jan, 01:00 CET');
  });

  it('the image shows the start before the first round and the day of the tournament from then on', () => {
    const state = begun(8);
    const { labels } = buildTimeLabels({ timeZone: BERLIN, now: T0, startAt: T0 });
    const summary = (shown: typeof state): string => buildViewModel(shown, { now: T0, labels }).header.summary;
    expect(summary(state).startsWith(`${labels.date} · Swiss`)).toBe(true);
    const unpaired = buildViewModel({ ...state, rounds: [] }, { now: T0, labels }).header;
    expect(unpaired.start).toBe(labels.start);
    expect(unpaired.summary.startsWith('Swiss')).toBe(true);
    // Forwarded a week later, a cancelled tournament still says when it was.
    const cancelled = { ...state, rounds: [], cancelled: { at: T0, reason: null } } as unknown as typeof state;
    expect(summary(cancelled).startsWith(`${labels.date} · `)).toBe(true);
  });

  it("takes the core's schedule: real times for what is paired, estimates for the rest", () => {
    const state = playRound(begun(8), T0 + 8 * MINUTE);
    const now = T0 + 9 * MINUTE;
    const { labels } = buildTimeLabels({ timeZone: BERLIN, now, ...timesFromSchedule(getSchedule(state, now)!) });
    const estimated = Object.values(labels.rounds!).map((text) => text.startsWith('~'));
    // Round 2 is paired and starts after the break: ahead, but fixed.
    expect(state.rounds[1].scheduledStart).toBeGreaterThan(now);
    expect(estimated).toEqual([false, false, true, true]);
    expect(labels.final).toMatch(/^~/);
    expect(labels.expectedEnd).toMatch(/^about /);
  });
});

describe('every clock time in an image has its zone', () => {
  it('the check notices times without a zone, wherever the caller puts them', () => {
    const state = begun(8);
    const broken = [
      { expectedEnd: 'about 21:45' },
      { footer: 'Updated 20:31' },
      { rounds: { 2: '20:20' } },
      { final: '21:16' },
    ];
    for (const labels of [...broken, { summary: 'from 20:00' }, { status: 'BREAK UNTIL 20:15' }]) {
      const [layout] = buildTournamentLayout(state, { now: T0, measure: fakeMeasure, labels });
      expect(() => checkTimes(layout)).toThrow();
    }
    const registration = buildRegistrationLayout(
      { title: 'Cup', startText: 'Starts today at 20:00', enrolled: [] },
      { measure: fakeMeasure },
    );
    expect(() => checkTimes(registration)).toThrow('time without its zone');
  });

  it('a long zone fits uncut into the narrowest round column', () => {
    // 11 rounds and no more than six columns side by side: 176 px each, the minimum.
    const roundStarts = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [index + 1, START + index * HOUR]));
    const { labels } = buildTimeLabels({
      timeZone: 'Asia/Kathmandu',
      now: START - HOUR,
      startAt: START,
      roundStarts,
      finalStart: START + 11 * HOUR,
      expectedEnd: START + 12 * HOUR,
    });
    expect(labels.rounds![2]).toBe('~01:45 UTC+5:45');
    const layouts = buildPlanLayout(
      { title: 'Cup', format: 'swiss', rounds: 11, teamCount: 24, labels },
      { measure: fakeMeasure },
    );
    for (const layout of layouts) expect(() => checkLayout(layout)).not.toThrow();
    expect(layouts.flatMap((layout) => checkTimes(layout))).toEqual(
      expect.arrayContaining([...Object.values(labels.rounds!), labels.final, labels.start, labels.expectedEnd]),
    );
  });
});
