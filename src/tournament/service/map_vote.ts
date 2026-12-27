/**
 * The map pool of a tournament, chosen by its players before the start. Pure: no Discord, no store, no clock.
 *
 * Every signed-up player may propose one map the gamemode knows, and vote for as many proposals as they like. Who
 * withdraws can do neither any more, but what they did still counts; who is removed by the council does not count.
 * The proposals with the most votes become the pool, the earlier one first where they are equal.
 */
import { isActive } from './enrolment';
import type { ServiceMeta } from './meta';

export interface MapProposal {
  map: string;
  by: string;
  at: number;
  /** Taken out by the council. It keeps its place: the map cannot be proposed again, its player has had their turn. */
  removed?: true;
}

export interface MapVote {
  /** In the order they were made. */
  proposals: MapProposal[];
  /** Player id to the maps they want. */
  votes: Record<string, string[]>;
}

/** So many proposals that count can be made, see `countingProposals`. */
export const MAX_PROPOSALS = 25;

/** Discord's limit for the options of a menu. */
const MENU_SIZE = 25;

const has = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
export const mapVoteOf = (meta: ServiceMeta): MapVote => meta.mapVote ?? { proposals: [], votes: {} };
export const openProposals = (meta: ServiceMeta): MapProposal[] =>
  mapVoteOf(meta).proposals.filter((proposal) => !proposal.removed);
/**
 * The proposals that are worth a place: open, and by somebody who is signed up or with a vote that counts. Whoever
 * proposes a map and withdraws (and takes the vote back) keeps nobody else from proposing one.
 */
export const countingProposals = (meta: ServiceMeta): MapProposal[] =>
  rankMaps(meta).filter((proposal) => proposal.votes > 0 || signedUp(meta, proposal.by));
export const mapVotesOf = (meta: ServiceMeta, playerId: string): string[] => {
  const { votes } = mapVoteOf(meta);
  const open = new Set(openProposals(meta).map((proposal) => proposal.map));
  return (has(votes, playerId) ? votes[playerId] : []).filter((map) => open.has(map));
};

export type MapRefusal = 'notEnrolled' | 'unknownMap' | 'proposedAlready' | 'takenOut' | 'known' | 'tooMany' | 'stale';
export type MapResult = { ok: true; meta: ServiceMeta } | { ok: false; refusal: MapRefusal };
const refuse = (refusal: MapRefusal): MapResult => ({ ok: false, refusal });
const signedUp = (meta: ServiceMeta, playerId: string): boolean =>
  has(meta.enrolments, playerId) && isActive(meta.enrolments[playerId]);

/** The proposal comes with the vote of its player, which they can take back like any other. */
export function proposeMap(
  meta: ServiceMeta,
  playerId: string,
  map: string,
  known: readonly string[],
  at: number,
): MapResult {
  if (!signedUp(meta, playerId)) return refuse('notEnrolled');
  if (!known.includes(map)) return refuse('unknownMap');
  const vote = mapVoteOf(meta);
  if (vote.proposals.some((proposal) => proposal.by === playerId)) return refuse('proposedAlready');
  const same = vote.proposals.find((proposal) => proposal.map === map);
  if (same) return refuse(same.removed ? 'takenOut' : 'known');
  if (countingProposals(meta).length >= MAX_PROPOSALS) return refuse('tooMany');
  const mapVote: MapVote = {
    proposals: [...vote.proposals, { map, by: playerId, at }],
    votes: { ...vote.votes, [playerId]: [...mapVotesOf(meta, playerId), map] },
  };
  return { ok: true, meta: { ...meta, mapVote } };
}

/**
 * Replaces the votes of the player. `offered`: the menu held only these maps; the votes for others stay. (More
 * proposals than one menu takes are possible when the council puts some back.)
 */
export function voteMaps(
  meta: ServiceMeta,
  playerId: string,
  maps: readonly string[],
  offered?: readonly string[],
): MapResult {
  if (!signedUp(meta, playerId)) return refuse('notEnrolled');
  const open = openProposals(meta).map((proposal) => proposal.map);
  if (maps.some((map) => !open.includes(map))) return refuse('stale');
  const vote = mapVoteOf(meta);
  const kept = offered ? mapVotesOf(meta, playerId).filter((map) => !offered.includes(map)) : [];
  return {
    ok: true,
    meta: { ...meta, mapVote: { ...vote, votes: { ...vote.votes, [playerId]: [...new Set([...kept, ...maps])] } } },
  };
}

/** The proposals that are open, the most wanted first. `gone`: players who left the server; they do not count. */
export function rankMaps(
  meta: ServiceMeta,
  gone: ReadonlySet<string> = new Set(),
): Array<MapProposal & { votes: number }> {
  const voters = Object.keys(mapVoteOf(meta).votes).filter(
    (playerId) =>
      !gone.has(playerId) && has(meta.enrolments, playerId) && meta.enrolments[playerId].status !== 'removed',
  );
  const wanted = voters.map((playerId) => new Set(mapVotesOf(meta, playerId)));
  return openProposals(meta)
    .map((proposal) => ({ ...proposal, votes: wanted.filter((maps) => maps.has(proposal.map)).length }))
    .sort((a, b) => b.votes - a.votes); // stable: the earlier proposal first
}

/**
 * The proposals in portions of what one menu takes, by their place among all that were ever made. That place never
 * changes, so a menu that was opened before the council took a map out still means the same maps.
 */
export const mapMenus = (meta: ServiceMeta): Array<{ from: number; maps: string[] }> => {
  const { proposals } = mapVoteOf(meta);
  const menus: Array<{ from: number; maps: string[] }> = [];
  for (let from = 0; from < proposals.length; from += MENU_SIZE) {
    const open = proposals.slice(from, from + MENU_SIZE).filter((proposal) => !proposal.removed);
    menus.push({ from, maps: open.map((proposal) => proposal.map) });
  }
  return menus;
};

/**
 * The pool the players chose, null when the pool of the queue is played: a pool of fewer than `minimum` maps
 * (`minVotedMaps`) is not worth a ban or a vote.
 */
export function chosenMaps(
  meta: ServiceMeta,
  { size, minimum }: { size: number; minimum: number },
  known: readonly string[],
  gone: ReadonlySet<string>,
): string[] | null {
  const ranked = rankMaps(meta, gone).filter((proposal) => proposal.votes > 0 && known.includes(proposal.map));
  return ranked.length < Math.min(size, minimum) ? null : ranked.slice(0, size).map((proposal) => proposal.map);
}

/** Null: there is no such proposal, or it is in that state already. */
export function setMapRemoved(meta: ServiceMeta, map: string, removed: boolean): ServiceMeta | null {
  const vote = mapVoteOf(meta);
  if (!vote.proposals.some((proposal) => proposal.map === map && (proposal.removed === true) !== removed)) return null;
  const proposals = vote.proposals.map((proposal) => {
    if (proposal.map !== map) return proposal;
    const { removed: _removed, ...rest } = proposal;
    return removed ? { ...rest, removed: true as const } : rest;
  });
  return { ...meta, mapVote: { ...vote, proposals } };
}
