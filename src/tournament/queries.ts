import { encounterOutcome, nextGameNumber, sideOf } from './encounter';
import { planLayout, roundRobinRounds } from './planning';
import { resolveSettings } from './settings';
import { computeStandings, EncounterResult, StandingRow } from './standings';
import {
  EncounterId,
  EncounterState,
  Format,
  LayoutResult,
  Phase,
  PlayerId,
  SettingsLevels,
  SettingsScope,
  Side,
  TeamId,
  TeamState,
  Timestamp,
  TournamentSettings,
  TournamentState,
} from './types';

export function settingsLevels(state: TournamentState): SettingsLevels {
  return { gamemode: state.config.gamemodeSettings, tournament: state.settings };
}

/** The settings as they are now, for new encounters of the given scope (the main stage by default). */
export function currentSettings(state: TournamentState, scope: SettingsScope = {}): TournamentSettings {
  return resolveSettings(settingsLevels(state), scope);
}

export function activeTeams(state: TournamentState): TeamState[] {
  return state.teams.filter((team) => !team.withdrawn);
}

export function formatOf(state: TournamentState): Format {
  return state.layout?.plan.format ?? 'swiss';
}

/**
 * Rounds of the main stage as it stands: the frozen plan plus added minus dropped Swiss rounds, never fewer than
 * the rounds that were already started and never more than a full round robin.
 */
export function totalRounds(state: TournamentState): number {
  if (!state.layout) return 0;
  const { plan } = state.layout;
  const wanted = plan.format === 'swiss' ? plan.rounds + state.roundAdjust : plan.rounds;
  const limited = Math.min(Math.max(wanted, 1), Math.max(plan.rounds, roundRobinRounds(plan.teamCount)));
  return Math.max(limited, state.rounds.length);
}

/** All encounters in playing order: round by round, the final last. */
export function allEncounters(state: TournamentState): EncounterState[] {
  const ids = state.rounds.flatMap((round) => round.encounterIds);
  if (state.final) ids.push(state.final.encounterId);
  return ids.map((id) => state.encounters[id]);
}

/** Encounters that still need a result, in playing order. Includes old encounters reopened by a revert. */
export function openEncounters(state: TournamentState): EncounterState[] {
  return allEncounters(state).filter((encounter) => !encounterOutcome(encounter).decided);
}

export function getPhase(state: TournamentState): Phase {
  if (state.teams.length === 0) return 'registration';
  if (!state.layout) return 'seeded';
  if (state.final) return encounterOutcome(state.encounters[state.final.encounterId]).decided ? 'completed' : 'final';
  // Without two teams left there is nothing to pair and no final to play.
  if (activeTeams(state).length < 2 && openEncounters(state).length === 0) return 'completed';
  return 'rounds';
}

export function isComplete(state: TournamentState): boolean {
  return getPhase(state) === 'completed';
}

/** The layout the current teams and settings would get. Before the freeze this is what will be frozen. */
export function previewLayout(state: TournamentState): LayoutResult {
  return planLayout(activeTeams(state).length, settingsLevels(state));
}

function toResult(encounter: EncounterState): EncounterResult | null {
  const outcome = encounterOutcome(encounter);
  if (!outcome.decided) return null;
  return {
    teamA: encounter.teamA,
    teamB: encounter.teamB,
    winner: outcome.winner,
    drawn: outcome.drawn,
    gamesA: outcome.gamesA,
    gamesB: outcome.gamesB,
    scoreA: outcome.scoreA,
    scoreB: outcome.scoreB,
  };
}

/** The table of the main stage (the final is not part of it), see computeStandings for the rules. */
export function getStandings(state: TournamentState): StandingRow[] {
  const results: EncounterResult[] = [];
  for (const encounter of allEncounters(state)) {
    if (encounter.stage !== 'main') continue;
    const result = toResult(encounter);
    if (result) results.push(result);
  }
  return computeStandings({
    format: formatOf(state),
    teams: state.teams.map((team) => ({ id: team.id, seed: team.seed, withdrawn: team.withdrawn })),
    results,
  });
}

export interface ActiveEncounter {
  encounter: EncounterState;
  /** The game to play (or being played) now. */
  gameNumber: number;
  /** true when that game was started and has no result yet. */
  gameInProgress: boolean;
}

function scheduledStartOf(state: TournamentState, encounter: EncounterState): Timestamp {
  if (encounter.round === null) return state.final?.scheduledStart ?? 0;
  return state.rounds[encounter.round - 1]?.scheduledStart ?? 0;
}

/**
 * The encounters that should be running now.
 *
 * Nothing while paused. Otherwise the open encounters whose round has started (`now` given: whose break is
 * over), in playing order, at most maxParallelEncounters of them and never two with the same team. Encounters
 * that already have a game come first, so lowering the limit does not swap a running encounter for a new one.
 */
export function activeEncounters(state: TournamentState, now?: Timestamp): ActiveEncounter[] {
  if (state.paused) return [];
  const due = openEncounters(state).filter(
    (encounter) => now === undefined || scheduledStartOf(state, encounter) <= now,
  );
  const ordered = [
    ...due.filter((encounter) => encounter.games.length > 0),
    ...due.filter((encounter) => encounter.games.length === 0),
  ];
  const limit = currentSettings(state).maxParallelEncounters ?? Number.POSITIVE_INFINITY;
  const busy = new Set<TeamId>();
  const selected: ActiveEncounter[] = [];
  for (const encounter of ordered) {
    if (selected.length >= limit) break;
    if (busy.has(encounter.teamA) || (encounter.teamB !== null && busy.has(encounter.teamB))) continue;
    busy.add(encounter.teamA);
    if (encounter.teamB !== null) busy.add(encounter.teamB);
    const gameNumber = nextGameNumber(encounter);
    selected.push({ encounter, gameNumber, gameInProgress: encounter.games.length >= gameNumber });
  }
  return selected;
}

export type PlayerAction =
  | { kind: 'notEnrolled' }
  /** Substitute without a team. */
  | { kind: 'standby' }
  /** In a team, the tournament has not started. */
  | { kind: 'waitForStart'; teamId: TeamId }
  | { kind: 'withdrawn'; teamId: TeamId }
  | { kind: 'paused'; teamId: TeamId }
  | { kind: 'play'; teamId: TeamId; encounterId: EncounterId; opponentId: TeamId; side: Side; gameNumber: number }
  /** The encounter is paired, the round starts after the break. */
  | { kind: 'waitForRoundStart'; teamId: TeamId; encounterId: EncounterId; opponentId: TeamId; startsAt: Timestamp }
  /** The encounter is due but all servers are taken (or the opponent is still playing). */
  | { kind: 'waitForServer'; teamId: TeamId; encounterId: EncounterId; opponentId: TeamId }
  | { kind: 'bye'; teamId: TeamId; round: number }
  | { kind: 'waitForNextRound'; teamId: TeamId }
  /** Nothing left to play: not in the final, or the tournament is over. `rank` as far as it is known. */
  | { kind: 'finished'; teamId: TeamId; rank: number };

/** What a player should do next. */
export function nextActionFor(state: TournamentState, playerId: PlayerId, now?: Timestamp): PlayerAction {
  const team = state.teams.find((candidate) => candidate.players.includes(playerId));
  if (!team) return state.standby.includes(playerId) ? { kind: 'standby' } : { kind: 'notEnrolled' };
  const teamId = team.id;
  if (team.withdrawn) return { kind: 'withdrawn', teamId };

  const phase = getPhase(state);
  if (phase === 'registration' || phase === 'seeded') return { kind: 'waitForStart', teamId };
  if (phase === 'completed') {
    const rank = getFinalRanking(state)?.find((entry) => entry.teamId === teamId)?.rank ?? 0;
    return { kind: 'finished', teamId, rank };
  }

  const open = openEncounters(state).find((encounter) => sideOf(encounter, teamId) !== null);
  if (open) {
    if (state.paused) return { kind: 'paused', teamId };
    const side = sideOf(open, teamId) as Side;
    const opponentId = (side === 'A' ? open.teamB : open.teamA) as TeamId;
    const active = activeEncounters(state, now).find((entry) => entry.encounter.id === open.id);
    if (active) return { kind: 'play', teamId, encounterId: open.id, opponentId, side, gameNumber: active.gameNumber };
    const startsAt = scheduledStartOf(state, open);
    if (now !== undefined && startsAt > now) {
      return { kind: 'waitForRoundStart', teamId, encounterId: open.id, opponentId, startsAt };
    }
    return { kind: 'waitForServer', teamId, encounterId: open.id, opponentId };
  }

  if (phase === 'final') {
    const rank = getStandings(state).find((row) => row.teamId === teamId)?.rank ?? 0;
    return { kind: 'finished', teamId, rank };
  }
  const round = state.rounds[state.rounds.length - 1];
  if (round) {
    const encounters = round.encounterIds.map((id) => state.encounters[id]);
    const roundOpen = encounters.some((encounter) => !encounterOutcome(encounter).decided);
    if (roundOpen && encounters.some((encounter) => encounter.teamB === null && encounter.teamA === teamId)) {
      return { kind: 'bye', teamId, round: round.number };
    }
  }
  if (state.paused) return { kind: 'paused', teamId };
  return { kind: 'waitForNextRound', teamId };
}

export interface FinalRankingEntry {
  rank: number;
  teamId: TeamId;
  /** How the rank came about. */
  by: 'finalWinner' | 'finalLoser' | 'standings';
}

/**
 * The final ranking once the tournament is complete, null before: the winner of the final, the loser of the
 * final, then everybody else in the order of the standings. Without a final (fewer than two teams left) or
 * without a winner of it (double forfeit) it is the standings as they are. Every team appears exactly once.
 */
export function getFinalRanking(state: TournamentState): FinalRankingEntry[] | null {
  if (getPhase(state) !== 'completed') return null;
  const standings = getStandings(state).map((row) => row.teamId);
  const final = state.final ? state.encounters[state.final.encounterId] : null;
  const outcome = final ? encounterOutcome(final) : null;
  if (!final || !outcome || outcome.winner === null || final.teamB === null) {
    return standings.map((teamId, index) => ({ rank: index + 1, teamId, by: 'standings' }));
  }
  const winner = outcome.winner === 'A' ? final.teamA : final.teamB;
  const loser = outcome.winner === 'A' ? final.teamB : final.teamA;
  const rest = standings.filter((teamId) => teamId !== winner && teamId !== loser);
  return [
    { rank: 1, teamId: winner, by: 'finalWinner' },
    { rank: 2, teamId: loser, by: 'finalLoser' },
    ...rest.map((teamId, index) => ({ rank: index + 3, teamId, by: 'standings' as const })),
  ];
}
