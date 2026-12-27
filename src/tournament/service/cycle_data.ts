/**
 * What the Discord layer keeps per gamemode between tournaments, in the store's GamemodeData: the time poll of the
 * weekly tournament. Plain JSON with string ids and epoch milliseconds, versioned like the meta of a tournament.
 */
import type { AccessAction, AccessTodo } from './access_record';
import type { RuleAction } from './eligibility';
import { MetaVersionError } from './meta';
import type { PostRecord } from './seat_record';
import type { Ballots } from './weekly';
import type { TeamSizeMode } from './team_size';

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
  /** ... and when it was decided instead. */
  decidesAt?: number;
  /** `best`: by the bot, because the most popular time had only so many votes. */
  undoneBy?: { by: string; at: number; best?: number };
  /** The posts in the council channel about it and about its undo. */
  post?: PostRecord;
  undoPost?: PostRecord;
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
  /** With an automatic team size: the smaller one, which is enough to play. */
  teamSize: number;
  teamSizeMode?: TeamSizeMode;
  minTeams: number;
  /** What the council had decided about who may vote when it opened, see eligibility.ts. */
  rule?: number | null;
  /** Since when they cannot be counted; about this decision only if it is not from before `decidesAt`. */
  countFailedAt?: number;
  messageId: string | null;
  consoleId: string | null;
  actions: PollAction[];
  /** The tournament that is in the way of the decision, once the players were told. */
  waitingFor?: string;
  outcome?: { startAt: number; name: string; voters: number } | { best: number; late: boolean };
  /** What is left to do once it is over; the poll is done with when all of it is. */
  told?: { players?: boolean; channel?: boolean; message?: boolean };
}

/** What is left of a poll for the posts about the council's decisions. */
export type ClosedPoll = Pick<Poll, 'id' | 'minTeams' | 'teamSize' | 'actions'>;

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
  /** Polls before that were closed early, as long as a post about that is missing. */
  unposted?: ClosedPoll[];
  /** By tournament. */
  followUps?: Record<string, FollowUp>;
  /** What the council decided about who may vote, see eligibility.ts. */
  ruleActions?: RuleAction[];
  /** Who administrators added to the council or removed, and what of it is not on the channel yet: access_record.ts. */
  accessActions?: AccessAction[];
  accessTodo?: AccessTodo;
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

/** Whether something about these actions is not posted yet. */
export const hasPostsLeft = (actions: readonly PollAction[]): boolean =>
  actions.some(
    ({ post, undoneBy, undoPost }) =>
      !post || (undoneBy !== undefined && (!undoPost || (post.id !== null && !post.undone))),
  );

/** Replaces the poll by a new one. */
export function withPoll(data: CycleData, poll: Poll): CycleData {
  const old = data.poll;
  if (!old || old.id === poll.id) return { ...data, poll };
  const { id, minTeams, teamSize, actions } = old;
  return {
    ...data,
    poll,
    past: [...data.past, id].slice(-PAST_POLLS),
    ...(hasPostsLeft(actions)
      ? { unposted: [...(data.unposted ?? []), { id, minTeams, teamSize, actions }].slice(-3) }
      : {}),
  };
}

export const pollIsDone = ({ state, told }: Poll): boolean =>
  state !== 'open' && told?.players === true && told.channel === true && told.message === true;

/** Sets what is left to do about a tournament; null: nothing. */
export function withFollowUp(data: CycleData, tournamentId: string, followUp: FollowUp | null): CycleData {
  const { [tournamentId]: _old, ...others } = data.followUps ?? {};
  const followUps = followUp ? { ...others, [tournamentId]: followUp } : others;
  const { followUps: _all, ...rest } = data;
  return Object.keys(followUps).length > 0 ? { ...rest, followUps } : (rest as CycleData);
}
