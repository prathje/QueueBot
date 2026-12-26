import {
  DEFAULT_TIMEZONE,
  discordTime,
  discordTimeWithRelative,
  formatLocalDateTime,
  isValidTimeZone,
  parseLocalDateTime,
  wallClockAt,
  zoneOffsetMs,
} from '../../../src/tournament/service/time';

const HOUR = 60 * 60 * 1000;
const at = (iso: string): number => new Date(iso).getTime();

function parsed(input: string, timeZone?: string): number {
  const result = parseLocalDateTime(input, timeZone);
  if (!result.ok) throw new Error(result.error);
  return result.at;
}

describe('parseLocalDateTime', () => {
  it('reads the time as Europe/Berlin wall-clock time by default', () => {
    expect(DEFAULT_TIMEZONE).toBe('Europe/Berlin');
    // Winter: UTC+1.
    expect(parsed('2026-01-17 19:30')).toBe(at('2026-01-17T18:30:00Z'));
    // Summer: UTC+2.
    expect(parsed('2026-07-17 19:30')).toBe(at('2026-07-17T17:30:00Z'));
  });

  it('reads it in the time zone that is given', () => {
    expect(parsed('2026-01-17 19:30', 'UTC')).toBe(at('2026-01-17T19:30:00Z'));
    expect(parsed('2026-01-17 19:30', 'America/New_York')).toBe(at('2026-01-18T00:30:00Z'));
    expect(parsed('2026-07-17 19:30', 'America/New_York')).toBe(at('2026-07-17T23:30:00Z'));
    // A zone with a half-hour offset and no daylight saving time.
    expect(parsed('2026-01-17 19:30', 'Asia/Kolkata')).toBe(at('2026-01-17T14:00:00Z'));
    // East of the date line the local day is ahead of the UTC day.
    expect(parsed('2026-01-17 01:00', 'Pacific/Auckland')).toBe(at('2026-01-16T12:00:00Z'));
  });

  it('accepts a T as separator, surrounding blanks and a one-digit hour', () => {
    expect(parsed('2026-01-17T19:30')).toBe(parsed('2026-01-17 19:30'));
    expect(parsed('  2026-01-17   19:30 ')).toBe(parsed('2026-01-17 19:30'));
    expect(parsed('2026-01-17 9:05')).toBe(parsed('2026-01-17 09:05'));
  });

  it('handles midnight and the last minute of a day', () => {
    expect(parsed('2026-01-17 00:00')).toBe(at('2026-01-16T23:00:00Z'));
    expect(parsed('2026-01-17 23:59')).toBe(at('2026-01-17T22:59:00Z'));
  });

  it('is exact on both sides of the change to summer time (Berlin, 2026-03-29, 02:00 -> 03:00)', () => {
    expect(parsed('2026-03-29 01:59')).toBe(at('2026-03-29T00:59:00Z'));
    expect(parsed('2026-03-29 03:00')).toBe(at('2026-03-29T01:00:00Z'));
    // The two are one minute apart.
    expect(parsed('2026-03-29 03:00') - parsed('2026-03-29 01:59')).toBe(60 * 1000);
    expect(parsed('2026-03-28 19:30')).toBe(at('2026-03-28T18:30:00Z'));
    expect(parsed('2026-03-29 19:30')).toBe(at('2026-03-29T17:30:00Z'));
  });

  it('refuses a time in the hour that is skipped in spring', () => {
    for (const input of ['2026-03-29 02:00', '2026-03-29 02:30', '2026-03-29 02:59']) {
      const result = parseLocalDateTime(input);
      expect(result).toEqual({ ok: false, error: expect.stringContaining('does not exist in Europe/Berlin') });
    }
    // The same wall-clock time exists where the clocks do not change that night.
    expect(parseLocalDateTime('2026-03-29 02:30', 'UTC').ok).toBe(true);
    // The United States change on another day.
    expect(parseLocalDateTime('2026-03-08 02:30', 'America/New_York').ok).toBe(false);
    expect(parseLocalDateTime('2026-03-08 02:30').ok).toBe(true);
  });

  it('takes the earlier of the two times in the hour that is repeated in autumn, and says so', () => {
    // Berlin, 2026-10-25: 03:00 summer time becomes 02:00 winter time.
    expect(parseLocalDateTime('2026-10-25 02:30')).toEqual({
      ok: true,
      at: at('2026-10-25T00:30:00Z'),
      ambiguous: true,
    });
    expect(parseLocalDateTime('2026-10-25 02:00')).toEqual({
      ok: true,
      at: at('2026-10-25T00:00:00Z'),
      ambiguous: true,
    });
    expect(parseLocalDateTime('2026-10-25 01:59')).toEqual({
      ok: true,
      at: at('2026-10-24T23:59:00Z'),
      ambiguous: false,
    });
    expect(parseLocalDateTime('2026-10-25 03:00')).toEqual({
      ok: true,
      at: at('2026-10-25T02:00:00Z'),
      ambiguous: false,
    });
    expect(parseLocalDateTime('2026-10-25 19:30')).toEqual({
      ok: true,
      at: at('2026-10-25T18:30:00Z'),
      ambiguous: false,
    });
  });

  it('is never ambiguous in a zone without daylight saving time', () => {
    for (const input of ['2026-03-29 02:30', '2026-10-25 02:30', '2026-06-01 12:00']) {
      expect(parseLocalDateTime(input, 'UTC')).toMatchObject({ ok: true, ambiguous: false });
    }
  });

  it.each([
    '',
    'tomorrow',
    '19:30',
    '2026-01-17',
    '17.01.2026 19:30',
    '2026-1-17 19:30',
    '2026-01-17 19:30:00',
    '2026-01-17 7pm',
    '2026-01-17 19.30',
    '2026/01/17 19:30',
    '2026-01-17 19:30 UTC',
    '2026-01-17 19:3',
    '<t:1768674600:F>',
  ])('refuses %p and names the format', (input) => {
    expect(parseLocalDateTime(input)).toEqual({ ok: false, error: expect.stringContaining('YYYY-MM-DD HH:mm') });
  });

  it.each([
    '2026-02-30 19:30',
    '2026-13-01 19:30',
    '2026-00-10 19:30',
    '2026-01-32 19:30',
    '2026-01-17 24:00',
    '2026-01-17 19:60',
    '2025-02-29 12:00',
  ])('refuses %p: no such date or time', (input) => {
    expect(parseLocalDateTime(input)).toEqual({
      ok: false,
      error: expect.stringContaining('not a date and time that exists'),
    });
  });

  it('accepts the 29th of February in a leap year', () => {
    expect(parsed('2028-02-29 12:00', 'UTC')).toBe(at('2028-02-29T12:00:00Z'));
  });

  it('refuses a time zone it does not know', () => {
    expect(parseLocalDateTime('2026-01-17 19:30', 'Mars/Olympus')).toEqual({
      ok: false,
      error: expect.stringContaining('not a time zone'),
    });
  });

  it('gives back what formatLocalDateTime shows, for every hour of a year in Berlin that exists once', () => {
    let checked = 0;
    for (let time = at('2026-01-01T00:00:00Z'); time < at('2027-01-01T00:00:00Z'); time += 7 * HOUR) {
      const text = formatLocalDateTime(time);
      const result = parseLocalDateTime(text);
      if (result.ok && !result.ambiguous) {
        expect(result.at).toBe(time);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1200);
  });
});

describe('time zones', () => {
  it('knows IANA names and nothing else', () => {
    expect(isValidTimeZone('Europe/Berlin')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Berlin')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });

  it('computes the offset of a zone at an instant', () => {
    expect(zoneOffsetMs(at('2026-01-17T12:00:00Z'), 'Europe/Berlin')).toBe(HOUR);
    expect(zoneOffsetMs(at('2026-07-17T12:00:00Z'), 'Europe/Berlin')).toBe(2 * HOUR);
    expect(zoneOffsetMs(at('2026-01-17T12:00:00Z'), 'America/New_York')).toBe(-5 * HOUR);
    expect(zoneOffsetMs(at('2026-01-17T12:00:00Z'), 'UTC')).toBe(0);
    // The last instant of winter time and the first of summer time.
    expect(zoneOffsetMs(at('2026-03-29T00:59:59Z'), 'Europe/Berlin')).toBe(HOUR);
    expect(zoneOffsetMs(at('2026-03-29T01:00:00Z'), 'Europe/Berlin')).toBe(2 * HOUR);
  });

  it('shows midnight as hour 0', () => {
    expect(wallClockAt(at('2026-01-16T23:00:00Z'), 'Europe/Berlin')).toMatchObject({ day: 17, hour: 0, minute: 0 });
  });
});

describe('showing times', () => {
  it('formats Discord timestamps in whole seconds', () => {
    expect(discordTime(1768674600000)).toBe('<t:1768674600:F>');
    expect(discordTime(1768674600999, 'R')).toBe('<t:1768674600:R>');
    expect(discordTimeWithRelative(1768674600000)).toBe('<t:1768674600:F> (<t:1768674600:R>)');
  });

  it('formats wall-clock time for the debug summary', () => {
    expect(formatLocalDateTime(at('2026-01-17T18:30:00Z'))).toBe('2026-01-17 19:30');
    expect(formatLocalDateTime(at('2026-01-17T18:30:00Z'), 'UTC')).toBe('2026-01-17 18:30');
    expect(formatLocalDateTime(at('2026-07-04T22:05:00Z'))).toBe('2026-07-05 00:05');
  });
});
