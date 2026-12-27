/**
 * The weekly cycle of a gamemode: its settings, the time poll and what a poll leads to. Pure: no Discord, no store,
 * no clock (times are passed in). weekly_cycle.ts does the rest.
 *
 * A poll offers a handful of start times. Everybody in the server can pick as many as they like and change them until
 * the poll closes. Then the time most players picked wins (the earliest of several), provided enough of them picked it
 * to fill the smallest tournament; otherwise the week is skipped.
 */
import type { GamemodeConfig, WeeklyConfig, WeeklyMoment, Weekday } from '../../types';
import { configuredMinimum, isMinimum, MAX_MIN_MATCHES } from './eligibility';
import { applyEnrolment, CapacityRules, markNotified, Roster } from './enrolment';
import {
  DEFAULT_CHECKIN_MINUTES,
  DEFAULT_START_GRACE_MINUTES,
  MAX_CHECKIN_MINUTES,
  MAX_NAME_LENGTH,
  MAX_START_GRACE_MINUTES,
} from './limits';
import { canBeAuto, sizesOf } from './team_size';
import { DEFAULT_TIMEZONE, isValidTimeZone, parseLocalDateTime, wallClockAt } from './time';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEKDAYS: readonly Weekday[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Discord's limit for the options of one menu. */
export const MAX_SLOTS = 25;
/** A poll is open for at least this long: one that would close sooner closes a week later. */
export const MIN_POLL_MS = 12 * HOUR_MS;
const CLOCK_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_POLL_CLOSE: WeeklyMoment = { weekday: 'monday', time: '20:00' };
export const DEFAULT_SLOTS: readonly WeeklyMoment[] = (['friday', 'saturday', 'sunday'] as const).flatMap((weekday) =>
  ['19:00', '20:00', '21:00'].map((time) => ({ weekday, time })),
);
export const DEFAULT_WEEKLY_NAME = '{mode} Weekly #{number}';

export interface WeeklySettings {
  timezone: string;
  pollClose: WeeklyMoment;
  slots: WeeklyMoment[];
  /** Between the close of the poll and the decision. */
  lockDelayMs: number;
  /** So many full teams must have picked a time for it to take place. */
  minTeams: number;
  /** So long the decision waits for that count when it fails. */
  countPatienceMs: number;
  autoEnrolVoters: boolean;
  checkinMinutes: number;
  graceMinutes: number;
  nameTemplate: string;
}

export type WeeklySetup =
  | { state: 'off' }
  | { state: 'broken'; issues: string[] }
  | { state: 'on'; settings: WeeklySettings };

/** The `weekly` block of a gamemode with its defaults; 'broken' (with the reasons) when it makes no sense. */
export function weeklySetupOf(gamemode: GamemodeConfig): WeeklySetup {
  const config: WeeklyConfig | undefined = gamemode.tournament?.weekly;
  if (!config?.enabled) return { state: 'off' };
  const settings: WeeklySettings = {
    timezone: config.timezone ?? gamemode.tournament?.timezone ?? DEFAULT_TIMEZONE,
    pollClose: config.pollClose ?? DEFAULT_POLL_CLOSE,
    slots: [...(config.slots ?? DEFAULT_SLOTS)],
    lockDelayMs: (config.lockDelayMinutes ?? 0) * 60_000,
    minTeams: config.minTeams ?? 4,
    countPatienceMs: (config.matchCountPatienceMinutes ?? 60) * 60_000,
    autoEnrolVoters: config.autoEnrolVoters ?? gamemode.tournament?.settings?.base?.autoEnrollVoters ?? true,
    checkinMinutes: config.checkInMinutes ?? gamemode.tournament?.checkinMinutes ?? DEFAULT_CHECKIN_MINUTES,
    graceMinutes: config.startGraceMinutes ?? gamemode.tournament?.startGraceMinutes ?? DEFAULT_START_GRACE_MINUTES,
    nameTemplate: config.nameTemplate ?? DEFAULT_WEEKLY_NAME,
  };
  const issues: string[] = [];
  const whole = (value: number, from: number, to: number): boolean =>
    Number.isInteger(value) && value >= from && value <= to;
  const isMoment = ({ weekday, time }: WeeklyMoment): boolean => WEEKDAYS.includes(weekday) && CLOCK_TIME.test(time);
  if (!isValidTimeZone(settings.timezone)) issues.push(`'${settings.timezone}' is not a time zone`);
  if (!isMoment(settings.pollClose)) issues.push('pollClose needs a weekday and a time like 20:00');
  if (settings.slots.length < 1 || settings.slots.length > MAX_SLOTS)
    issues.push(`slots: 1 to ${MAX_SLOTS} are needed`);
  if (!settings.slots.every(isMoment)) issues.push('every slot needs a weekday and a time like 20:00');
  if (new Set(settings.slots.map(({ weekday, time }) => `${weekday} ${time}`)).size !== settings.slots.length) {
    issues.push('slots: the same time twice');
  }
  if (!whole(settings.lockDelayMs / 60_000, 0, 24 * 60)) issues.push('lockDelayMinutes must be from 0 to 1440');
  if (!whole(settings.minTeams, 2, 64)) issues.push('minTeams must be from 2 to 64');
  if (!isMinimum(configuredMinimum(gamemode))) {
    issues.push(`minRatedMatches (or minRatedMatchesToVote) must be from 0 to ${MAX_MIN_MATCHES}`);
  }
  if (!whole(settings.countPatienceMs / 60_000, 0, 24 * 60)) {
    issues.push('matchCountPatienceMinutes must be from 0 to 1440');
  }
  if (!whole(settings.checkinMinutes, 0, MAX_CHECKIN_MINUTES)) issues.push('checkInMinutes is out of range');
  if (!whole(settings.graceMinutes, 0, MAX_START_GRACE_MINUTES)) {
    issues.push(`startGraceMinutes must be from 0 to ${MAX_START_GRACE_MINUTES}`);
  }
  if (settings.checkinMinutes + settings.graceMinutes === 0) {
    issues.push('checkInMinutes and startGraceMinutes are both 0: nobody could check in');
  }
  if ((config.teamSizeMode ?? gamemode.tournament?.teamSizeMode) === 'auto' && !canBeAuto(sizesOf(gamemode))) {
    issues.push('teamSizeMode auto needs a queue for teams of two and one for teams of three');
  }
  if (!settings.nameTemplate.includes('{number}')) issues.push('nameTemplate has to contain {number}');
  if (weeklyName(settings.nameTemplate, 'x'.repeat(20), 9999).length > MAX_NAME_LENGTH) {
    issues.push('nameTemplate is too long');
  }
  return issues.length > 0 ? { state: 'broken', issues } : { state: 'on', settings };
}

/** Replaces the placeholders by hand: a name with `$&` in it is only a name. */
export const weeklyName = (template: string, mode: string, number: number): string =>
  template.split('{mode}').join(mode).split('{number}').join(String(number));

/** The first moment after `after` on which it is that weekday and time in the zone. */
export function nextMoment(moment: WeeklyMoment, after: number, timezone: string): number {
  const wall = wallClockAt(after, timezone);
  const [hour, minute] = moment.time.split(':').map(Number);
  for (let ahead = 0; ahead <= 14; ahead++) {
    const day = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + ahead));
    if (WEEKDAYS[day.getUTCDay()] !== moment.weekday) continue;
    const date = day.toISOString().slice(0, 10);
    const two = (value: number): string => String(value).padStart(2, '0');
    // The hour that is skipped in spring does not exist: then it is an hour later, which can be the next day.
    const exact = parseLocalDateTime(`${date} ${two(hour)}:${two(minute)}`, timezone);
    const tomorrow = new Date(day.getTime() + DAY_MS).toISOString().slice(0, 10);
    const later = hour === 23 ? `${tomorrow} 00:${two(minute)}` : `${date} ${two(hour + 1)}:${two(minute)}`;
    const at = exact.ok ? exact : parseLocalDateTime(later, timezone);
    if (at.ok && at.at > after) return at.at;
  }
  throw new Error(`no ${moment.weekday} ${moment.time} in ${timezone}`);
}

export interface PollTimes {
  closesAt: number;
  decidesAt: number;
  /** Earliest first. */
  slots: number[];
}

/** When a poll that opens now closes, and what it offers: the first time after the decision for every slot. */
export function pollTimes(settings: WeeklySettings, now: number): PollTimes {
  const closesAt = nextMoment(settings.pollClose, now + MIN_POLL_MS, settings.timezone);
  const decidesAt = closesAt + settings.lockDelayMs;
  const slots = settings.slots.map((slot) => nextMoment(slot, decidesAt, settings.timezone)).sort((a, b) => a - b);
  return { closesAt, decidesAt, slots };
}

/** What a player picked: for every slot (by its index) the number of the pick, which grows over the whole poll. */
export type Picks = Record<string, number>;

export interface Ballots {
  votes: Record<string, Picks>;
  /** The number of the next pick. */
  nextSeq: number;
}

/**
 * Replaces the picks of one player. A slot that stays picked keeps its number, i.e. the player's place in the order in
 * which its voters are enrolled; one that is dropped and picked again goes to the back. Null when nothing changes.
 */
export function vote(ballots: Ballots, playerId: string, slots: readonly number[]): Ballots | null {
  const before = Object.prototype.hasOwnProperty.call(ballots.votes, playerId) ? ballots.votes[playerId] : {};
  const wanted = [...new Set(slots)].sort((a, b) => a - b);
  if (wanted.length === Object.keys(before).length && wanted.every((slot) => String(slot) in before)) return null;
  let { nextSeq } = ballots;
  const picks: Picks = {};
  for (const slot of wanted) picks[slot] = before[slot] ?? nextSeq++;
  const { [playerId]: _before, ...votes } = ballots.votes;
  return { votes: wanted.length > 0 ? { ...votes, [playerId]: picks } : votes, nextSeq };
}

/** Who picked a slot, in the order of their picks. */
export function votersOf(ballots: Ballots, slot: number): string[] {
  return Object.entries(ballots.votes)
    .filter(([, picks]) => picks[slot] !== undefined)
    .sort(([, a], [, b]) => a[slot] - b[slot])
    .map(([playerId]) => playerId);
}

export const countVoters = (ballots: Ballots): number => Object.keys(ballots.votes).length;

export type PollResult =
  | { result: 'slot'; slot: number; voters: string[] }
  /** `best`: how many the most popular time had. `late`: no time that was offered is still far enough ahead. */
  | { result: 'skip'; best: number; late: boolean };

/**
 * What the votes say. Only times after `earliest` can win: a poll that is decided late (the bot was down, another
 * tournament was in the way) must not pick one that has passed.
 */
export function decidePoll(
  ballots: Ballots,
  slots: readonly number[],
  rules: { needed: number; earliest: number; isHere: (playerId: string) => boolean },
): PollResult {
  let best: { slot: number; voters: string[] } | null = null;
  let late = true;
  slots.forEach((at, slot) => {
    if (at < rules.earliest) return;
    late = false;
    const voters = votersOf(ballots, slot).filter(rules.isHere);
    if (
      !best ||
      voters.length > best.voters.length ||
      (voters.length === best.voters.length && at < slots[best.slot])
    ) {
      best = { slot, voters };
    }
  });
  const found = best as { slot: number; voters: string[] } | null;
  if (found && found.voters.length >= rules.needed) return { result: 'slot', ...found };
  return { result: 'skip', best: found?.voters.length ?? 0, late };
}

/** The roster a weekly starts with: the voters of its time, in the order of their votes. Who gets a
 * place is told separately, who waits by the usual notice. */
export function enrolVoters(voters: readonly string[], rules: CapacityRules, at: number): Roster {
  let roster: Roster = { enrolments: {}, nextSeq: 0 };
  for (const playerId of voters) roster = applyEnrolment(roster, { type: 'enrol', playerId, at }, rules).roster;
  const placed = voters.filter((playerId) => roster.enrolments[playerId].status === 'enrolled');
  return markNotified(roster, placed);
}
