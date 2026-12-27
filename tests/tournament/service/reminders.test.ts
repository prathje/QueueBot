import type { Enrolment } from '../../../src/tournament/service/enrolment';
import type { ServiceMeta } from '../../../src/tournament/service/meta';
import {
  dueReminder,
  nextReminderAt,
  reminderDm,
  remindersOf,
  REMINDER_TOLERANCE_MS,
} from '../../../src/tournament/service/reminders';
import { moveStart } from '../../../src/tournament/service/start_times';

const MINUTE = 60_000;
const T = 1_800_000_000_000;
const meta = (patch: Partial<ServiceMeta> = {}): ServiceMeta =>
  ({
    phase: 'registration',
    startAt: T,
    checkinOpensAt: T - 15 * MINUTE,
    checkinMinutes: 15,
    graceMinutes: 5,
    announcements: {},
    enrolments: {},
    ...patch,
  }) as ServiceMeta;
const minutes = (of: ServiceMeta, config = {}): number[] => remindersOf(of, config).map(({ at }) => (at - T) / MINUTE);
const LONG_AGO = T - 1000 * MINUTE;

describe('the moments', () => {
  it('are 60 and 30 minutes before, 5 before, the start, 2 after it, and a minute before check-in closes', () => {
    // 15 minutes before, the DM that check-in is open goes out.
    expect(minutes(meta())).toEqual([-60, -30, -5, 0, 2, 4]);
    expect(minutes(meta({ checkinOpensAt: T - 30 * MINUTE }))).toEqual([-60, -15, -5, 0, 2, 4]);
  });
  it('that the tournament does not have are left out', () => {
    expect(minutes(meta({ graceMinutes: 0 }))).toEqual([-60, -30, -5, -1]);
    expect(minutes(meta({ graceMinutes: 1 }))).toEqual([-60, -30, -5, 0, 0]);
    // Nobody is asked to check in before that is possible.
    expect(minutes(meta({ checkinOpensAt: T }))).toEqual([-60, -30, -15, 2, 4]);
  });
  it('come from the config', () => {
    expect(minutes(meta(), { everybody: [-120], notCheckedIn: [], beforeClose: [] })).toEqual([-120]);
    expect(minutes(meta(), { notCheckedIn: [1] })).toEqual([-60, -30, 1, 4]);
  });
});

describe('what is due', () => {
  const at = (of: ServiceMeta, minute: number, seconds = 0, since = LONG_AGO) =>
    dueReminder(of, undefined, since, T + minute * MINUTE + seconds * 1000);
  it('is sent once, within a short time, and only for moments that came after the tournament was made', () => {
    expect(at(meta(), -60, -1)).toBeNull();
    const due = at(meta(), -60, 20)!;
    expect(due.reminder.key).toBe('everybody:-60');
    expect(at(meta({ reminded: due.reminded }), -60, 40)).toBeNull();
    expect(at(meta(), -60, REMINDER_TOLERANCE_MS / 1000 + 1)).toBeNull();
    expect(at(meta(), -60, 20, T - 60 * MINUTE + 1000)).toBeNull();
  });
  it('two at the same moment are one DM', () => {
    const due = at(meta({ phase: 'checkin', graceMinutes: 1 }), 0, 10)!;
    expect(due.reminder.last).toBe(true);
    expect(Object.keys(due.reminded)).toHaveLength(2);
  });
  it('is nothing once check-in has closed or the tournament is over', () => {
    expect(at(meta({ phase: 'checkin' }), 5)).toBeNull();
    expect(at(meta({ phase: 'cancelled' }), -60, 10)).toBeNull();
  });
  it('comes again at the new time when the start is moved, but not for a moment that lies before the move', () => {
    const told = meta({ reminded: at(meta(), -60, 1)!.reminded });
    const now = T - 50 * MINUTE;
    const later = moveStart(
      told,
      { startAt: T + 60 * MINUTE, checkinOpensAt: T + 45 * MINUTE, checkinMinutes: 15 },
      now,
    );
    expect(dueReminder(later, undefined, LONG_AGO, T + 1000)?.reminder.key).toBe('everybody:-60');
    // Moved to 30 minutes and a second from now: that moment is a second ahead. To 29.5 minutes: it is over.
    const soon = moveStart(
      told,
      { startAt: now + 29.5 * MINUTE, checkinOpensAt: now + 14 * MINUTE, checkinMinutes: 15 },
      now,
    );
    expect(dueReminder(soon, undefined, LONG_AGO, now + 1000)).toBeNull();
  });
  it('sets the pace of the tick', () => {
    expect(nextReminderAt(meta(), undefined, T - 59 * MINUTE)).toBe(T - 30 * MINUTE);
    expect(nextReminderAt(meta(), undefined, T + 10 * MINUTE)).toBe(Infinity);
  });
});

it('the texts say what to do and how long is left, and a hostile name does nothing', () => {
  const enrolment = { playerId: '1', status: 'waitlisted' } as Enrolment;
  const [hour, , , , , last] = remindersOf(meta());
  const early = reminderDm('**x** @everyone\nhi', meta(), hour, enrolment, 'https://link');
  expect(early).toContain('waitlist');
  expect(early.split('\n')).toHaveLength(2);
  const final = reminderDm('Cup', meta({ phase: 'checkin' }), last, enrolment, 'https://link');
  expect(final).toContain('Last call');
  expect(final).toContain(`<t:${(T + 5 * MINUTE) / 1000}:R>`);
});
