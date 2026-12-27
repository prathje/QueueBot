/**
 * Who has a seat in the council by the newest election, and what the council decided about it. Kept in the data of the
 * gamemode, because a seat lasts longer than its tournament: until the next election that elects somebody. Pure.
 *
 * The seats are never written down as such. They follow from the result (everybody with enough votes, the best first)
 * and from who was taken out, so a decision can be taken back at any time and in any order. The access that goes with
 * a seat is seats.ts.
 */
import type { CycleData } from './cycle_data';
import { electionOf, rankingOf, seatedBy } from './election';
import type { ServiceMeta } from './meta';
import type { TournamentState } from '../types';

/**
 * What became of the access of somebody who was elected.
 * pending: about to be written (or the bot died doing it). given: the bot's overwrite is there. ending: about to be
 * taken back by the bot. removed: taken back by the bot. taken: somebody else removed it, which is final for this
 * election. theirs: they have (or are denied) access by an administrator's hand, which the bot leaves alone for good.
 */
export interface Access {
  state: 'pending' | 'given' | 'ending' | 'removed' | 'taken' | 'theirs';
  at: number;
}

export interface Seats {
  /** The tournament whose election this is, and when its votes were counted. An older one never replaces a newer one. */
  tournamentId: string;
  at: number;
  /** Everybody with enough votes, the best first; the first `places` who are not out have a seat. */
  ranking: string[];
  places: number;
  /** Taken out before the start (a decision in the meta of the tournament). */
  out: string[];
  /** Withdrew from the tournament (or were removed from it) before it was over. Not who was in a team that is out. */
  absent: string[];
  /** Left the server: the seat does not wait for them. */
  left: string[];
  /** The overwrites are on this channel; a new council channel starts without them. */
  channelId: string;
  given: Record<string, Access>;
  /**
   * The seats before this election. They count again when the council takes everybody out of this one (by undoing what
   * let them back in): an election that seats nobody changes nothing. Its `given` only has what is final.
   */
  previous?: Seats;
}

/** A decision of the council about a seat, once the votes are counted. Undoing it is one, too. */
export interface SeatAction {
  /** `s1`, `s2`, ...: counted per gamemode, never used twice. */
  id: string;
  type: 'out' | 'undo';
  at: number;
  by: string;
  tournamentId: string;
  playerId: string;
  reason?: string;
  publicNote?: string;
  /** undo: the action it takes back. */
  target?: string;
  undoneBy?: string;
  /** The post about it, see CouncilMeta.posts. */
  post?: PostRecord;
}
export interface PostRecord {
  id: string | null;
  undone?: boolean;
}

/** What an election says at this moment, read from its tournament. */
export type ElectionView = Pick<Seats, 'tournamentId' | 'at' | 'ranking' | 'places' | 'out' | 'absent'>;

/** null: the votes are not counted (or there was no election). */
export function electionViewOf(tournamentId: string, meta: ServiceMeta, state: TournamentState): ElectionView | null {
  const { result, barred } = electionOf(meta);
  if (!result) return null;
  const { ranking, places } = rankingOf(result);
  // Also the players of a team that is out: it takes one of them to leave, and the others did not.
  const present = new Set([...state.teams.flatMap((team) => team.players), ...state.standby]);
  const absent = ranking.filter((playerId) => !present.has(playerId));
  return { tournamentId, at: result.at, ranking, places, out: barred ?? [], absent };
}

/** Decisions about earlier elections that are kept. Those about the seats that count (or could again) all are. */
const KEPT_ACTIONS = 40;
/** So many elections back are remembered. */
const KEPT_ELECTIONS = 3;
const ID = /^s(\d+)$/;

/** The seats as they are stored: those of the newest election that ever seated somebody. */
function storedSeats(data: CycleData): Seats | null {
  const seats = data.seats as Partial<Seats> | undefined;
  if (!seats || typeof seats !== 'object' || !seats.tournamentId || !seats.given) return null;
  // Written before the election itself was kept here: it is read from its tournament again.
  const rest = { at: 0, ranking: [], places: 0, out: [], absent: [], left: [], channelId: '' };
  return { ...rest, ...seats } as Seats;
}

/** This election and the ones before it, the newest first. */
const electionsOf = (seats: Seats | null | undefined): Seats[] =>
  seats ? [seats, ...electionsOf(seats.previous)] : [];

/** The seats that count, see Seats.previous. To change them: `withSeats`. */
export function seatsOf(data: CycleData): Seats | null {
  const stored = storedSeats(data);
  if (!stored) return null;
  const elections = electionsOf(stored);
  const counts = elections.find(({ ranking, places, out }) => seatedBy(ranking, places, new Set(out)).length > 0);
  if (!counts || counts === stored) return stored;
  const { channelId } = stored;
  const left = [...new Set([...counts.left, ...stored.left])];
  return { ...counts, left, channelId, given: { ...counts.given, ...stored.given } };
}

/** Where the bot's access is and who left belongs to all elections, and is stored with the newest. */
export function withSeats(
  data: CycleData,
  change: (stored: Pick<Seats, 'given' | 'left' | 'channelId'>) => Partial<Pick<Seats, 'given' | 'left' | 'channelId'>>,
): CycleData {
  const stored = storedSeats(data);
  return stored ? { ...data, seats: { ...stored, ...change(stored) } } : data;
}

/** What nobody but an administrator can change about somebody's access, until they are elected again. */
export const isFinal = ({ state }: Access): boolean => state === 'taken' || state === 'theirs';

export const seatActionsOf = (data: CycleData): SeatAction[] => (data.seatActions as SeatAction[] | undefined) ?? [];

/** Who was taken out by a decision that stands. */
const takenOut = (data: CycleData, tournamentId: string): string[] =>
  seatActionsOf(data)
    .filter((action) => action.type === 'out' && !action.undoneBy && action.tournamentId === tournamentId)
    .map((action) => action.playerId);

/** Who was elected and not taken out, whether they are still there or not. */
const elected = (data: CycleData, seats: Seats): string[] =>
  seatedBy(seats.ranking, seats.places, new Set([...seats.out, ...takenOut(data, seats.tournamentId)]));

export function holdersOf(data: CycleData): string[] {
  const seats = seatsOf(data);
  if (!seats) return [];
  return elected(data, seats).filter((playerId) => !seats.absent.includes(playerId) && !seats.left.includes(playerId));
}

/** Whether the seats of this election are those that count (or would be, if somebody got one). */
export const isCurrentElection = (data: CycleData, tournamentId: string, countedAt: number): boolean => {
  const seats = seatsOf(data);
  return !seats || seats.tournamentId === tournamentId || seats.at < countedAt;
};

/**
 * The data with what an election says now; null when that changes nothing. An election that gives nobody a seat, or is
 * older than the one that counts, changes nothing about the council. A new one forgives what was taken away for the
 * last one, and takes over the bot's overwrites that are still there (`stands`); all the others are not the bot's.
 */
export function withElection(
  data: CycleData,
  view: ElectionView,
  channelId: string,
  stands: (playerId: string) => boolean,
): CycleData | null {
  const stored = storedSeats(data);
  const elections = electionsOf(stored);
  if (elections.some(({ tournamentId }) => tournamentId === view.tournamentId)) {
    const update = (seats: Seats): Seats => ({
      ...seats,
      ...(seats.tournamentId === view.tournamentId ? view : {}),
      ...(seats.previous ? { previous: update(seats.previous) } : {}),
    });
    const next = update(elections[0]);
    return JSON.stringify(next) === JSON.stringify(stored) ? null : { ...data, seats: next };
  }
  if (stored && stored.at >= view.at) return null;
  const fresh: Seats = { ...view, left: [], channelId, given: {} };
  if (elected(data, fresh).length === 0) return null;
  if (stored) {
    const access = Object.entries(stored.given);
    if (stored.channelId === channelId) {
      fresh.given = Object.fromEntries(
        access.filter(([playerId, { state }]) => ['pending', 'given', 'ending'].includes(state) && stands(playerId)),
      );
    }
    const before = { ...stored, given: Object.fromEntries(access.filter(([, entry]) => isFinal(entry))) };
    // The oldest one is let go.
    fresh.previous = electionsOf(before)
      .slice(0, KEPT_ELECTIONS)
      .reduceRight<Seats | undefined>(
        (previous, { previous: _old, ...seats }) => ({ ...seats, ...(previous ? { previous } : {}) }),
        undefined,
      );
  }
  return { ...data, seats: fresh };
}

/** Marks an action as undone (or as standing again); an undo that is undone brings its own target back. */
function toggle(actions: SeatAction[], id: string | undefined, undoneBy: string | undefined): void {
  const index = actions.findIndex((action) => action.id === id);
  if (index < 0) return;
  const { undoneBy: _old, ...rest } = actions[index];
  actions[index] = { ...rest, ...(undoneBy ? { undoneBy } : {}) };
  if (rest.type === 'undo') toggle(actions, rest.target, undoneBy ? undefined : id);
}

export function withSeatAction(data: CycleData, action: Omit<SeatAction, 'id'>): CycleData {
  const actions = [...seatActionsOf(data)];
  const last = Number(ID.exec(actions[actions.length - 1]?.id ?? '')?.[1] ?? 0);
  const id = `s${last + 1}`;
  if (action.type === 'undo') toggle(actions, action.target, id);
  actions.push({ id, ...action });
  // Never one that says who has a seat, nor one whose post is still to come.
  const about = new Set(electionsOf(storedSeats(data)).map(({ tournamentId }) => tournamentId));
  const old = actions.slice(0, -KEPT_ACTIONS).filter((known) => !known.post || about.has(known.tournamentId));
  return { ...data, seatActions: [...old, ...actions.slice(-KEPT_ACTIONS)] };
}

/** An undo about the seats of an election that does not count any more. */
export const REPLACED =
  'There was another election since, and its seats are the ones that count now: undoing this would change nothing. ' +
  'An administrator can give somebody access to this channel, which the bot leaves alone.';

export type SeatUndo =
  | { action: Pick<SeatAction, 'type' | 'target' | 'playerId' | 'tournamentId'>; lines: string[] }
  | { refusal: string };

/** What taking a decision about a seat back means now. */
export function takeSeatBack(data: CycleData, id: string): SeatUndo {
  const target = seatActionsOf(data).find((action) => action.id === id);
  if (!target || target.undoneBy) return { refusal: 'There is nothing to undo here (any more).' };
  const { playerId, tournamentId } = target;
  // Also about the newest election while it seats nobody.
  if (![seatsOf(data)?.tournamentId, storedSeats(data)?.tournamentId].includes(tournamentId)) {
    return { refusal: REPLACED };
  }
  const action = { type: 'undo' as const, target: id, playerId, tournamentId };
  const after = withSeatAction(data, { ...action, at: 0, by: '' });
  return { action, lines: changeLines(data, after, playerId) };
}

/** What a decision changes about the council, for the confirm step. */
export function changeLines(before: CycleData, after: CycleData, playerId: string): string[] {
  const [was, is] = [holdersOf(before), holdersOf(after)];
  const seats = seatsOf(after);
  const given = seats?.given ?? {};
  const lines: string[] = [];
  for (const other of was.filter((holder) => !is.includes(holder))) {
    lines.push(
      `<@${other}> has no seat then: the access the bot gave them is taken back. Access given by an administrator stays.`,
    );
  }
  for (const other of is.filter((holder) => !was.includes(holder))) {
    const state = Object.prototype.hasOwnProperty.call(given, other) ? given[other].state : undefined;
    lines.push(
      state === 'taken'
        ? `<@${other}> has a seat then, but an administrator took their access away: that stays as it is.`
        : `<@${other}> has a seat then${other === playerId ? '' : ' (next in the election)'}, with access to this channel.`,
    );
  }
  if (lines.length === 0) {
    const gone = seats?.left.includes(playerId) || seats?.absent.includes(playerId);
    lines.push(
      gone
        ? `Nothing changes: <@${playerId}> left the server or the tournament, which ended the seat.`
        : 'Nothing changes about who has a seat: another decision stands, or they had none.',
    );
  }
  return lines;
}
