/**
 * The council election of a tournament. Pure: no Discord, no store, no clock.
 *
 * Signed-up players stand, and every signed-up player has one vote. It is counted when check-in closes, among those
 * who really play: candidates and voters have to have checked in and got a place in a team. An account that is only
 * signed up to vote, or checks in at the end of the waitlist, is therefore worth nothing unless somebody sits there
 * and plays with it. A candidate needs a minimum of votes (`councilMinVotes`, their own is one of them); where votes are
 * equal, who stood first is ahead. When fewer candidates than seats have enough, the other seats stay empty; when nobody
 * has, nothing changes about the council.
 *
 * The result keeps everybody who got enough votes, also who was taken out by the council, and who has a seat follows
 * from it each time it is asked (`seatedBy`). So a decision about a candidate has the same effect, and can be taken
 * back with the same effect, whether it is made before the votes are counted or long after.
 *
 * What the elected get (access to the council channel) is seats.ts.
 */
import { isTestPlayer } from '../../utils/test_players';
import { isActive } from './enrolment';
import type { ServiceMeta } from './meta';

export interface Election {
  /** Player id to when they stood; `seq` is the order. */
  candidates: Record<string, { at: number; seq: number }>;
  /** Voter to candidate. */
  votes: Record<string, string>;
  nextSeq: number;
  /** Closed early by the council. */
  closed?: true;
  /** Taken out by the council: not elected, and without a seat if they were. */
  barred?: string[];
  /** Set at the start. */
  result?: ElectionResultRecord;
}

export interface ElectionResultRecord {
  at: number;
  /** Who was elected at that moment, for the announcement. Empty: nobody, the council stays as it is. */
  winners: Array<{ playerId: string; votes: number }>;
  candidates: number;
  /** Everybody with enough votes, the best first, barred or not. Absent in a result of an older bot. */
  ranking?: Array<{ playerId: string; votes: number }>;
  seats?: number;
}

const has = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
const signedUp = (meta: ServiceMeta, playerId: string): boolean =>
  has(meta.enrolments, playerId) && isActive(meta.enrolments[playerId]);
export const electionOf = (meta: ServiceMeta): Election => meta.election ?? { candidates: {}, votes: {}, nextSeq: 1 };

/** Who stands and is still signed up, in the order they stood. */
export function candidatesOf(meta: ServiceMeta): string[] {
  const { candidates, barred } = electionOf(meta);
  return Object.keys(candidates)
    .filter((playerId) => signedUp(meta, playerId) && !barred?.includes(playerId))
    .sort((a, b) => candidates[a].seq - candidates[b].seq);
}
export const voteOf = (meta: ServiceMeta, playerId: string): string | null => {
  const { votes } = electionOf(meta);
  return has(votes, playerId) && candidatesOf(meta).includes(votes[playerId]) ? votes[playerId] : null;
};

export type ElectionRefusal = 'notEnrolled' | 'closed' | 'barred' | 'standsAlready' | 'standsNot' | 'stale';
export type ElectionResult = { ok: true; meta: ServiceMeta } | { ok: false; refusal: ElectionRefusal };
const refuse = (refusal: ElectionRefusal): ElectionResult => ({ ok: false, refusal });
const refusalFor = (meta: ServiceMeta, playerId: string): ElectionRefusal | null =>
  electionOf(meta).closed ? 'closed' : signedUp(meta, playerId) ? null : 'notEnrolled';

export function stand(meta: ServiceMeta, playerId: string, at: number): ElectionResult {
  const refusal = refusalFor(meta, playerId);
  if (refusal) return refuse(refusal);
  const election = electionOf(meta);
  if (election.barred?.includes(playerId)) return refuse('barred');
  if (has(election.candidates, playerId)) return refuse('standsAlready');
  const candidates = { ...election.candidates, [playerId]: { at, seq: election.nextSeq } };
  return { ok: true, meta: { ...meta, election: { ...election, candidates, nextSeq: election.nextSeq + 1 } } };
}

/**
 * The votes for them are gone: who stands again starts at the end, without votes. Whether the council took them out is
 * another matter, and stays.
 */
export function standDown(meta: ServiceMeta, playerId: string): ElectionResult {
  const election = electionOf(meta);
  if (election.closed) return refuse('closed');
  if (!has(election.candidates, playerId)) return refuse('standsNot');
  const { [playerId]: _candidate, ...candidates } = election.candidates;
  const votes = Object.fromEntries(Object.entries(election.votes).filter(([, candidate]) => candidate !== playerId));
  return { ok: true, meta: { ...meta, election: { ...election, candidates, votes } } };
}

/** `candidate` null takes the vote back. */
export function elect(meta: ServiceMeta, playerId: string, candidate: string | null): ElectionResult {
  const refusal = refusalFor(meta, playerId);
  if (refusal) return refuse(refusal);
  if (candidate !== null && !candidatesOf(meta).includes(candidate)) return refuse('stale');
  const election = electionOf(meta);
  const { [playerId]: _vote, ...votes } = election.votes;
  if (candidate !== null) votes[playerId] = candidate;
  return { ok: true, meta: { ...meta, election: { ...election, votes } } };
}

/** The candidates with their votes, the leading one first. `counts`: whose votes and candidacies count. */
export function standings(
  meta: ServiceMeta,
  counts: (playerId: string) => boolean = (playerId) => signedUp(meta, playerId),
  candidates: readonly string[] = candidatesOf(meta),
): Array<{ playerId: string; votes: number }> {
  const votes = Object.entries(electionOf(meta).votes).filter(([voter]) => counts(voter));
  return candidates
    .filter(counts)
    .map((playerId) => ({ playerId, votes: votes.filter(([, candidate]) => candidate === playerId).length }))
    .sort((a, b) => b.votes - a.votes); // stable: who stood first
}

/**
 * Counts the votes. `admitted`: the players of the teams that play. Only they elect and are elected: neither who is not
 * there nor who only waits as a substitute.
 */
export function countElection(
  meta: ServiceMeta,
  { seats, minVotes }: { seats: number; minVotes: number },
  admitted: ReadonlySet<string>,
  gone: ReadonlySet<string>,
  at: number,
): Election {
  const election = electionOf(meta);
  const plays = (playerId: string): boolean =>
    signedUp(meta, playerId) && admitted.has(playerId) && !gone.has(playerId);
  // The council's decisions left aside: they are applied when it is asked who has a seat.
  const everybody = candidatesOf({ ...meta, election: { ...election, barred: [] } });
  // A simulated player votes, but has no use for a seat.
  const ranking = standings(meta, plays, everybody).filter(
    ({ playerId, votes }) => votes >= minVotes && !isTestPlayer(playerId),
  );
  const elected = seatedBy(idsOf(ranking), seats, new Set(election.barred));
  const winners = ranking.filter(({ playerId }) => elected.includes(playerId));
  return { ...election, result: { at, winners, candidates: candidatesOf(meta).length, ranking, seats } };
}

const idsOf = (list: ReadonlyArray<{ playerId: string }>): string[] => list.map(({ playerId }) => playerId);

/** Who of the ranking has a seat when the council has taken `out` out: the best of the others. */
export const seatedBy = (ranking: readonly string[], seats: number, out: ReadonlySet<string>): string[] =>
  ranking.filter((playerId) => !out.has(playerId)).slice(0, seats);

/** The result as the seats need it, also that of an older bot. */
export const rankingOf = ({
  ranking,
  seats,
  winners,
}: ElectionResultRecord): { ranking: string[]; places: number } => ({
  ranking: idsOf(ranking ?? winners),
  places: seats ?? winners.length,
});

/** Null: it is closed (or open) already, or over. */
export function setClosed(meta: ServiceMeta, closed: boolean): ServiceMeta | null {
  const { closed: before, ...election } = electionOf(meta);
  if ((before === true) === closed || election.result) return null;
  return { ...meta, election: closed ? { ...election, closed: true } : election };
}

/** Null: they are out (or in) already. Goes by the player, whether they stand at the moment or not. */
export function setBarred(meta: ServiceMeta, playerId: string, barred: boolean): ServiceMeta | null {
  const election = electionOf(meta);
  const list = election.barred ?? [];
  if (list.includes(playerId) === barred) return null;
  const next = barred ? [...list, playerId] : list.filter((other) => other !== playerId);
  return { ...meta, election: { ...election, barred: next } };
}
