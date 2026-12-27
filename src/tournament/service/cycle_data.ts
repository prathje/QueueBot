/**
 * What the Discord layer keeps per gamemode between tournaments, in the store's GamemodeData: the time poll of the
 * weekly tournament. Plain JSON with string ids and epoch milliseconds, versioned like the meta of a tournament.
 */
import { MetaVersionError } from './meta';
import type { Ballots } from './weekly';

export const CYCLE_VERSION = 1;
/** So many polls that are over are remembered, so that their old messages are answered properly. */
const PAST_POLLS = 30;

/** Something the council did to a poll. Taking it back sets `undoneBy`. */
export interface PollAction {
  id: string;
  type: 'closed';
  at: number;
  by: string;
  /** When the poll was to close and to be decided. */
  before: { closesAt: number; decidesAt: number };
  undoneBy?: { by: string; at: number };
}

/**
 * open: players vote, or it is closed and not decided yet. decided: its tournament exists. skipped: too few votes.
 * off: the weekly was switched off meanwhile.
 */
export type PollState = 'open' | 'decided' | 'skipped' | 'off';

export interface Poll extends Ballots {
  /** In the custom ids of its buttons. */
  id: string;
  /**
   * The id its tournament gets. Fixed from the start: whether the poll has led to a tournament is answered by the
   * store alone, however often the bot dies in between.
   */
  tournamentId: string;
  state: PollState;
  openedAt: number;
  closesAt: number;
  decidesAt: number;
  timezone: string;
  /** Epoch milliseconds, earliest first. */
  slots: number[];
  teamSize: number;
  minTeams: number;
  messageId: string | null;
  consoleId: string | null;
  actions: PollAction[];
  /** The tournament that is in the way of the decision, once the players were told. */
  waitingFor?: string;
  outcome?: { startAt: number; name: string; voters: number } | { best: number; late: boolean };
  /** What is left to do once it is over; the poll is done with when all of it is. */
  told?: { players?: boolean; channel?: boolean; message?: boolean };
}

/**
 * What is left to do after a decision about a tournament that is over (and stays over). No tick looks at such a
 * tournament, so this is stored before the decision is, and goes when all of it is done.
 */
export interface FollowUp {
  /** The length of the log before the decision. Still that long: the decision never got there, and nothing is due. */
  events: number;
  /** Where the corrected ranking was posted (or given up). */
  told?: { weekly?: boolean; results?: boolean };
}

export interface CycleData {
  v: typeof CYCLE_VERSION;
  poll: Poll | null;
  /** Ids of the polls before. */
  past: string[];
  /** By tournament. */
  followUps?: Record<string, FollowUp>;
  /** Whatever else is stored (by other parts of the layer) stays. */
  [key: string]: unknown;
}

export const emptyCycle = (): CycleData => ({ v: CYCLE_VERSION, poll: null, past: [] });

/** Throws a MetaVersionError for data of a newer bot: hands off. */
export function parseCycle(data: Record<string, unknown> | null): CycleData {
  if (data === null) return emptyCycle();
  if (data.v !== CYCLE_VERSION) throw new MetaVersionError(data.v);
  return data as unknown as CycleData;
}

export const withPoll = (data: CycleData, poll: Poll): CycleData => ({
  ...data,
  poll,
  past: data.poll && data.poll.id !== poll.id ? [...data.past, data.poll.id].slice(-PAST_POLLS) : data.past,
});

export const pollIsDone = ({ state, told }: Poll): boolean =>
  state !== 'open' && told?.players === true && told.channel === true && told.message === true;

/** Sets what is left to do about a tournament; null: nothing. */
export function withFollowUp(data: CycleData, tournamentId: string, followUp: FollowUp | null): CycleData {
  const { [tournamentId]: _old, ...others } = data.followUps ?? {};
  const followUps = followUp ? { ...others, [tournamentId]: followUp } : others;
  const { followUps: _all, ...rest } = data;
  return Object.keys(followUps).length > 0 ? { ...rest, followUps } : (rest as CycleData);
}
