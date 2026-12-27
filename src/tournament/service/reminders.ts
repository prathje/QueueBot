/**
 * The DMs that remind players of a tournament: which are due, to whom, and what they say. Pure.
 *
 * What was sent is stored with the moment it was due (`meta.reminded`), so nothing is sent twice, also after a restart.
 * A moment that passed while nobody was looking (the bot was down) is left out rather than sent late. When the start
 * moves, the moments move with it: one that comes again is sent again, because it is about another time.
 */
import type { ReminderConfig } from '../../types';
import { inlineName } from '../format';
import type { Enrolment } from './enrolment';
import { closesAt, ServiceMeta } from './meta';
import { discordTime } from './time';

const MINUTE = 60_000;

/** All in minutes. */
export const DEFAULT_REMINDERS: Readonly<Required<ReminderConfig>> = Object.freeze({
  everybody: [-60, -30, -15],
  notCheckedIn: [-5, 0, 2],
  beforeClose: [1],
});

/** A reminder is sent at most this long after its moment. The tick comes every 30 seconds. */
export const REMINDER_TOLERANCE_MS = 90 * 1000;

export interface Reminder {
  key: string;
  at: number;
  /** Everybody who is signed up, or only who has not checked in. */
  to: 'everybody' | 'notCheckedIn';
  /** The last one before check-in closes. */
  last: boolean;
}

/** Every reminder of this tournament that has a moment, by time. */
export function remindersOf(meta: ServiceMeta, config: ReminderConfig = {}): Reminder[] {
  const { everybody, notCheckedIn, beforeClose } = { ...DEFAULT_REMINDERS, ...config };
  const closes = closesAt(meta);
  const last = Math.min(...beforeClose);
  const all: Reminder[] = [
    ...everybody.map((minutes) => ({
      key: `everybody:${minutes}`,
      at: meta.startAt + minutes * MINUTE,
      to: 'everybody' as const,
      last: false,
    })),
    ...notCheckedIn.map((minutes) => ({
      key: `notCheckedIn:${minutes}`,
      at: meta.startAt + minutes * MINUTE,
      to: 'notCheckedIn' as const,
      last: false,
    })),
    ...beforeClose.map((minutes) => ({
      key: `beforeClose:${minutes}`,
      at: closes - minutes * MINUTE,
      to: 'notCheckedIn' as const,
      last: minutes === last,
    })),
  ];
  return all
    .filter(
      ({ at, to }) =>
        at < closes &&
        // The DM that check-in is open says the same at that moment, and before it nobody can check in.
        Math.abs(at - meta.checkinOpensAt) >= MINUTE &&
        (to === 'everybody' || at > meta.checkinOpensAt),
    )
    .sort((a, b) => a.at - b.at);
}

/**
 * What is to be sent now: the newest reminder that is due, and what has to be stored before that. Null: nothing.
 * `since`: when the tournament was created. Moments from before that, or from before the start was moved, are gone.
 */
export function dueReminder(
  meta: ServiceMeta,
  config: ReminderConfig | undefined,
  since: number,
  now: number,
): { reminder: Reminder; reminded: Record<string, number> } | null {
  if ((meta.phase !== 'registration' && meta.phase !== 'checkin') || now >= closesAt(meta)) return null;
  const known = Math.max(since, meta.timesSetAt ?? 0);
  const due = remindersOf(meta, config).filter(
    ({ key, at, to }) =>
      at <= now &&
      at > known &&
      now - at <= REMINDER_TOLERANCE_MS &&
      meta.reminded?.[key] !== at &&
      (to === 'everybody' || meta.phase === 'checkin'),
  );
  if (due.length === 0) return null;
  return {
    reminder: due[due.length - 1],
    reminded: { ...meta.reminded, ...Object.fromEntries(due.map(({ key, at }) => [key, at])) },
  };
}

/** When the next one is due, for the pace of the tick. */
export const nextReminderAt = (meta: ServiceMeta, config: ReminderConfig | undefined, now: number): number =>
  remindersOf(meta, config).find(({ at }) => at > now)?.at ?? Infinity;

export function reminderDm(name: string, meta: ServiceMeta, reminder: Reminder, enrolment: Enrolment, link: string) {
  const title = `**${inlineName(name, 100)}**`;
  const closes = closesAt(meta);
  const starts = `starts ${discordTime(meta.startAt, 'R')} (${discordTime(meta.startAt, 't')})`;
  if (reminder.to === 'everybody') {
    const waits = enrolment.status === 'waitlisted' ? ' You are on the waitlist so far.' : '';
    const next =
      meta.phase === 'registration'
        ? `Check-in opens ${discordTime(meta.checkinOpensAt, 't')}.`
        : enrolment.checkedInAt != null
          ? 'You are checked in.'
          : `**Check in** before ${discordTime(closes, 't')} to play.`;
    return `⏰ ${title} ${starts}.${waits} ${next}\n${link}`;
  }
  return (
    `${reminder.last ? '🚨 **Last call!**' : '⏰'} ${title} ${reminder.at < meta.startAt ? starts : 'is starting'}, and ` +
    `**you have not checked in**. Check-in closes ${discordTime(closes, 'R')} (${discordTime(closes, 't')}); without it ` +
    `you are out.\n${link}`
  );
}
