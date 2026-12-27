/**
 * The council election of a tournament. Pure: no Discord, no store, no clock.
 *
 * Signed-up players stand, and every signed-up player has one vote. It is counted when check-in closes, among those
 * who are really there: candidates and voters have to have checked in. An account that is only signed up to vote is
 * therefore worth nothing unless somebody sits there and plays with it. A candidate needs at least one vote of
 * somebody else; where votes are equal, who stood first is ahead.
 *
 * What the winners get (access to the council channel) is seats.ts.
 */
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
  /** Set at the start. `winners` empty: nobody was elected, the council stays as it is. */
  result?: { at: number; winners: Array<{ playerId: string; votes: number }>; candidates: number };
  /** Winners who left the server: their seat does not wait for them. */
  left?: string[];
}

export const MAX_CANDIDATES = 25;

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

export type ElectionRefusal = 'notEnrolled' | 'closed' | 'barred' | 'standsAlready' | 'standsNot' | 'tooMany' | 'stale';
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
  if (candidatesOf(meta).length >= MAX_CANDIDATES) return refuse('tooMany');
  const candidates = { ...election.candidates, [playerId]: { at, seq: election.nextSeq } };
  return { ok: true, meta: { ...meta, election: { ...election, candidates, nextSeq: election.nextSeq + 1 } } };
}

/** The votes for them are gone: who stands again starts at the end, without votes. */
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
): Array<{ playerId: string; votes: number; others: number }> {
  const votes = Object.entries(electionOf(meta).votes).filter(([voter]) => counts(voter));
  return candidatesOf(meta)
    .filter(counts)
    .map((playerId) => {
      const own = votes.filter(([, candidate]) => candidate === playerId);
      return { playerId, votes: own.length, others: own.filter(([voter]) => voter !== playerId).length };
    })
    .sort((a, b) => b.votes - a.votes); // stable: who stood first
}

export function countElection(meta: ServiceMeta, seats: number, gone: ReadonlySet<string>, at: number): Election {
  const present = (playerId: string): boolean =>
    signedUp(meta, playerId) && meta.enrolments[playerId].checkedInAt != null && !gone.has(playerId);
  const winners = standings(meta, present)
    .filter((candidate) => candidate.others > 0)
    .slice(0, seats)
    .map(({ playerId, votes }) => ({ playerId, votes }));
  return { ...electionOf(meta), result: { at, winners, candidates: candidatesOf(meta).length } };
}

/** Null: it is closed (or open) already, or over. */
export function setClosed(meta: ServiceMeta, closed: boolean): ServiceMeta | null {
  const { closed: before, ...election } = electionOf(meta);
  if ((before === true) === closed || election.result) return null;
  return { ...meta, election: closed ? { ...election, closed: true } : election };
}

/** Null: they do not stand and hold no seat, or are out (or in) already. */
export function setBarred(meta: ServiceMeta, playerId: string, barred: boolean): ServiceMeta | null {
  const election = electionOf(meta);
  const list = election.barred ?? [];
  if (!has(election.candidates, playerId) || list.includes(playerId) === barred) return null;
  const next = barred ? [...list, playerId] : list.filter((other) => other !== playerId);
  return { ...meta, election: { ...election, barred: next } };
}

/**
 * Who has a seat by this election, null when it changes nothing about the council: it is not counted yet, or nobody
 * was elected. A seat ends when its holder is out of the tournament, left the server, or the council took it.
 */
export function seatHolders(meta: ServiceMeta, takesPart: (playerId: string) => boolean): string[] | null {
  const { result, barred, left } = electionOf(meta);
  if (!result || result.winners.length === 0) return null;
  return result.winners
    .map((winner) => winner.playerId)
    .filter((playerId) => takesPart(playerId) && !barred?.includes(playerId) && !left?.includes(playerId));
}
