/**
 * Simulated players, so that one person can try a whole tournament out. Pure: no Discord, no store, no clock.
 *
 * They are ordinary sign-ups under ids that no Discord account can have (utils/test_players.ts), and what they do goes
 * the way of everybody else's: the roster, the votes, the log. This file says what they do; `sim_ports.ts` plays their
 * matches. Whatever they do follows from the stored data and the seed of the tournament, so a restart or an undo leads
 * to the same again, and nothing is waiting anywhere but in the store.
 *
 * They only exist in a tournament that is unrated on every level (`isUnrated`), on a bot that allows them
 * (TOURNAMENT_TEST_PLAYERS). A tournament that has them is played to its end without that switch, too.
 */
import { createRng, mixSeed, randomInt } from '../rng';
import { resolveSettings } from '../settings';
import type { TournamentRecord } from '../storage/types';
import type { GameScore, Rng, Side, TournamentState } from '../types';
import { isTestPlayer, TEST_PLAYER_MARK, testPlayerId } from '../../utils/test_players';
import { candidatesOf, elect, electionOf, stand, voteOf } from './election';
import { activeEnrolments, applyEnrolment, CapacityRules, Enrolment, markNotified, resettle } from './enrolment';
import { mapVoteOf, mapVotesOf, openProposals, proposalsOpen, proposeMap, voteMaps, votingOpen } from './map_vote';
import type { ServiceMeta } from './meta';
import type { SimPlan } from './ports';
import { checkinState } from './check_ins';
import { settingsLevelsOf } from './render';
import type { RunSettings } from './running';
import { acceptInvite, createTeam, invite, settleTeams } from './teams';

/** What is stored with the tournament. Everything but the first three is about sims that were told to misbehave. */
export interface SimsMeta {
  /** So long a game between simulated players takes. */
  gameSeconds: number;
  /** Games between simulated players get a score. */
  scores: boolean;
  /** They vote on the maps and the council. */
  decisions: boolean;
  /**
   * Sim to how many ready-ups it had missed by the log when it was told to miss the next one: the order stands until
   * the log has one more. So it is carried out once, whatever happens to the bot or to that no-show later.
   */
  missReady?: Record<string, number>;
  /** They do not vote for a winner until told otherwise. */
  refuseVote?: string[];
}

export const DEFAULT_SIMS: Readonly<SimsMeta> = Object.freeze({ gameSeconds: 20, scores: false, decisions: true });
export const MAX_SIMS = 64;
export const MAX_SIM_GAME_SECONDS = 600;
/** So many of them propose a map: with the default settings enough for a pool of voted maps. */
const PROPOSERS = 3;
/** Their places in the order of the sign-ups come after those of all real players, who get a place first. */
const FIRST_SEQ = 1_000_000;

const numberOf = (playerId: string): number => Number(playerId.slice('sim-'.length));
const byNumber = (a: string, b: string): number => numberOf(a) - numberOf(b);

/** Every sim that ever signed up. */
export const simsOf = (meta: ServiceMeta): string[] => Object.keys(meta.enrolments).filter(isTestPlayer).sort(byNumber);

export const activeSims = (meta: ServiceMeta): string[] =>
  activeEnrolments(meta)
    .map(({ playerId }) => playerId)
    .filter(isTestPlayer)
    .sort(byNumber);

/** Whether no game of the tournament can count for the ratings: not on any stage, whatever the gamemode says. */
export function isUnrated(record: TournamentRecord): boolean {
  const levels = settingsLevelsOf(record);
  return (['main', 'final'] as const).every((stage) =>
    (['regular', 'final'] as const).every((kind) => !resolveSettings(levels, { stage, kind }).rated),
  );
}

function textSeed(text: string): number {
  return mixSeed(...Array.from(text, (character) => character.codePointAt(0) as number));
}
const rngFor = (seed: number, ...parts: Array<string | number>): Rng =>
  createRng(mixSeed(seed, ...parts.map((part) => (typeof part === 'string' ? textSeed(part) : part))));

// --- before the start ------------------------------------------------------------------------------------------------

/** Signs `count` more of them up. `premade`: in teams of their own, but for those a single real player needs. */
export function addSims(
  meta: ServiceMeta,
  { count, premade, teamSize, options }: { count: number; premade: boolean; teamSize: number; options: SimsMeta },
  rules: CapacityRules,
  at: number,
): { meta: ServiceMeta; added: string[] } {
  const first = Math.max(0, ...simsOf(meta).map(numberOf)) + 1;
  const added = Array.from({ length: count }, (_, index) => testPlayerId(first + index));
  let next: ServiceMeta = { ...meta, sims: { ...meta.sims, ...options } };
  for (const playerId of added) {
    const { roster } = applyEnrolment(next, { type: 'enrol', playerId, at }, rules);
    const enrolment = { ...roster.enrolments[playerId], seq: FIRST_SEQ + numberOf(playerId) };
    next = { ...next, enrolments: { ...roster.enrolments, [playerId]: enrolment } };
  }
  next = resettle(next, rules, at);
  if (premade && teamSize > 1) {
    // A real player who signs up alone needs somebody to play with.
    const together = added.length - (teamSize - 1);
    for (let index = 0; index + teamSize <= together; index += teamSize) {
      const [captain, ...mates] = added.slice(index, index + teamSize);
      const made = createTeam(next, captain, `${TEST_PLAYER_MARK} Sim Team ${numberOf(captain)}`, at);
      if (!made.ok) continue;
      next = made.meta;
      for (const mate of mates) {
        const asked = invite(next, captain, mate, teamSize, at);
        const joined = asked.ok ? acceptInvite(asked.meta, mate, made.team.id, rules, at) : asked;
        if (joined.ok) next = joined.meta;
      }
    }
  }
  return { meta: next, added };
}

/**
 * Takes sims out before the start. `trace`: false also takes back what they proposed and voted for, and who votes for
 * them; true leaves it, as with a player who withdraws.
 */
export function withdrawSims(
  meta: ServiceMeta,
  playerIds: readonly string[],
  trace: boolean,
  rules: CapacityRules,
  at: number,
): ServiceMeta {
  let next = meta;
  for (const playerId of playerIds) {
    const { roster } = applyEnrolment(next, { type: 'withdraw', playerId, at }, rules);
    next = { ...next, enrolments: roster.enrolments, nextSeq: roster.nextSeq };
  }
  // Their places in teams are free before anybody counts teams again.
  next = settleTeams(next);
  if (trace) return next;
  const gone = new Set(playerIds);
  const without = <T>(record: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(record).filter(([playerId]) => !gone.has(playerId)));
  if (next.mapVote) {
    const { proposals, votes } = next.mapVote;
    const left = new Set(activeSims(next));
    // A map others voted for stays, and so does one the council took out. The proposal of a sim that went earlier may
    // have stayed for the votes that go now.
    const kept = proposals.filter(
      ({ by, map, removed }) =>
        !(gone.has(by) || (isTestPlayer(by) && !left.has(by))) ||
        removed ||
        Object.entries(votes).some(([voter, maps]) => !gone.has(voter) && maps.includes(map)),
    );
    next = { ...next, mapVote: { proposals: kept, votes: without(votes) } };
  }
  if (next.election) {
    const votes = Object.entries(without(next.election.votes)).filter(([, candidate]) => !gone.has(candidate));
    next = {
      ...next,
      election: {
        ...next.election,
        candidates: without(next.election.candidates),
        votes: Object.fromEntries(votes),
      },
    };
  }
  return next;
}

export interface PlayAlong {
  seed: number;
  settings: RunSettings;
  knownMaps: readonly string[];
  rules: CapacityRules;
  at: number;
}

/**
 * What the sims do before the start, applied to every change of the data: they check in as soon as they can, the
 * first of them propose a map each while they can, all vote on the maps once they are checked in, one stands for the council, and they vote for the real
 * candidates.
 */
export function playAlong(meta: ServiceMeta, { seed, settings, knownMaps, rules, at }: PlayAlong): ServiceMeta {
  if (!meta.sims || (meta.phase !== 'registration' && meta.phase !== 'checkin')) return meta;
  const sims = activeSims(meta);
  if (sims.length === 0) return meta;

  let next = meta;
  const { enrolments } = meta;
  // Not those whose check-in the council took back.
  const absent = (playerId: string): boolean => checkinState(enrolments[playerId]) === 0;
  if (meta.phase === 'checkin' && sims.some(absent)) {
    const checkedIn = sims
      .filter(absent)
      .map((id): [string, Enrolment] => [id, { ...enrolments[id], checkedInAt: at }]);
    next = { ...next, enrolments: { ...enrolments, ...Object.fromEntries(checkedIn) } };
  }
  if (meta.sims.decisions && settings.mapVoting) next = voteOnMaps(next, sims, seed, knownMaps, at);
  if (meta.sims.decisions && settings.councilElection) next = voteOnCouncil(next, sims, seed, at);
  // Nobody has to tell them on which list they are.
  const settled = resettle(next, rules, at);
  return { ...settled, enrolments: markNotified(settled, sims).enrolments };
}

function voteOnMaps(
  meta: ServiceMeta,
  sims: readonly string[],
  seed: number,
  knownMaps: readonly string[],
  at: number,
): ServiceMeta {
  let next = meta;
  for (const playerId of proposalsOpen(meta, at) ? sims.slice(0, PROPOSERS) : []) {
    const { proposals } = mapVoteOf(next);
    const free = knownMaps.filter((map) => !proposals.some((proposal) => proposal.map === map));
    if (free.length === 0 || proposals.some(({ by }) => by === playerId)) continue;
    const proposed = proposeMap(
      next,
      playerId,
      free[randomInt(rngFor(seed, 'map', playerId), free.length)],
      knownMaps,
      at,
    );
    if (proposed.ok) next = proposed.meta;
  }
  if (!votingOpen(next, at)) return next;
  const open = openProposals(next);
  for (const playerId of sims) {
    // Whether somebody likes a map does not depend on what else is proposed.
    const wanted = open
      .filter(({ map, by }) => by === playerId || rngFor(seed, 'vote', playerId, map)() < 0.6)
      .map(({ map }) => map);
    const votes = mapVotesOf(next, playerId);
    if (wanted.length === votes.length && wanted.every((map) => votes.includes(map))) continue;
    const voted = voteMaps(next, playerId, wanted, at);
    if (voted.ok) next = voted.meta;
  }
  return next;
}

function voteOnCouncil(meta: ServiceMeta, sims: readonly string[], seed: number, at: number): ServiceMeta {
  let next = meta;
  const { candidates } = electionOf(next);
  if (!Object.keys(candidates).some(isTestPlayer)) {
    const stood = stand(next, sims[0], at);
    if (stood.ok) next = stood.meta;
  }
  const standing = candidatesOf(next);
  const real = standing.filter((playerId) => !isTestPlayer(playerId));
  for (const playerId of sims) {
    // Never for one of them: a simulated player gets no seat (see countElection).
    const wanted = standing.includes(playerId)
      ? playerId
      : real.length > 0
        ? real[randomInt(rngFor(seed, 'council', playerId), real.length)]
        : null;
    if (wanted === voteOf(next, playerId)) continue;
    const voted = elect(next, playerId, wanted);
    if (voted.ok) next = voted.meta;
  }
  return next;
}

// --- while it is played ----------------------------------------------------------------------------------------------

const missedSoFar = (state: TournamentState, playerId: string): number =>
  // Also the ones that were taken back: an order that was carried out is not carried out again.
  state.events.filter(
    (event) => event.type === 'noShowRecorded' && event.kind === 'missedReadyUp' && event.playerId === playerId,
  ).length;

/** Tells a sim to miss its next ready-up. */
export function orderMiss(sims: SimsMeta, state: TournamentState, playerId: string): SimsMeta {
  return { ...sims, missReady: { ...sims.missReady, [playerId]: missedSoFar(state, playerId) } };
}

export const missesNext = (sims: SimsMeta, state: TournamentState, playerId: string): boolean =>
  sims.missReady?.[playerId] !== undefined && sims.missReady[playerId] === missedSoFar(state, playerId);

export const refusesVote = (meta: ServiceMeta, playerId: string): boolean =>
  meta.sims?.refuseVote?.includes(playerId) ?? false;

/** How the sims among these players play a game; undefined: there are none. */
export function simPlanOf(
  meta: ServiceMeta,
  state: TournamentState,
  seed: number,
  game: { encounterId: string; gameNumber: number; players: readonly string[] },
): SimPlan | undefined {
  const sims = game.players.filter(isTestPlayer);
  if (sims.length === 0) return undefined;
  const settings = meta.sims ?? DEFAULT_SIMS;
  return {
    notReady: sims.filter((playerId) => missesNext(settings, state, playerId)),
    notVoting: sims.filter((playerId) => refusesVote(meta, playerId)),
    winner: rngFor(seed, 'winner', game.encounterId, game.gameNumber)() < 0.5 ? 1 : 2,
    gameMs: settings.gameSeconds * 1000,
  };
}

/** A score for a game between sims. */
export function simScore(seed: number, encounterId: string, gameNumber: number, winner: Side): GameScore {
  const rng = rngFor(seed, 'score', encounterId, gameNumber);
  const high = 3 + randomInt(rng, 8);
  const low = randomInt(rng, high);
  return winner === 'A' ? { a: high, b: low } : { a: low, b: high };
}
