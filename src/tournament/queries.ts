import { encounterOutcome, nextGameNumber, sideOf, winsNeeded } from './encounter';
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

/** The final is paired and nothing has happened in it yet: it had no match, no game was played, nobody forfeited. */
export function finalUntouched(state: TournamentState): boolean {
  const final = state.final ? state.encounters[state.final.encounterId] : undefined;
  return (
    final !== undefined && state.final?.startedAt === undefined && final.games.length === 0 && final.forfeit === null
  );
}

/**
 * Rounds of the main stage as it stands: the frozen plan plus added minus dropped Swiss rounds, never fewer than
 * the rounds that were already started and never more than a full round robin. Once the final has started no
 * round can follow: the rounds that were played are all there is.
 */
export function totalRounds(state: TournamentState): number {
  if (!state.layout) return 0;
  if (state.final && !finalUntouched(state)) return state.rounds.length;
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

/**
 * The main stage is not finished: one of its encounters has no result (possibly an old one that a revert or an
 * override opened again), or a round is still to be paired.
 */
export function mainStageOpen(state: TournamentState): boolean {
  if (!state.layout) return false;
  if (state.rounds.length < totalRounds(state)) return true;
  return allEncounters(state).some((encounter) => encounter.stage === 'main' && !encounterOutcome(encounter).decided);
}

/**
 * Where the tournament is.
 *
 * The main stage always comes first: when one of its encounters is open again after the final was paired, or
 * even played, the phase is 'rounds' again until that encounter has a result. A final that has not started is
 * then taken back by advance() and paired again afterwards; a final that has started stands (see getWarnings).
 * 'completed' therefore always means: nothing is open, and there is a final ranking.
 *
 * 'cancelled' wins over everything else for as long as the cancellation is not reverted.
 */
export function getPhase(state: TournamentState): Phase {
  if (state.cancelled) return 'cancelled';
  if (state.teams.length === 0) return 'registration';
  if (!state.layout) return 'seeded';
  if (state.final) {
    if (mainStageOpen(state)) return 'rounds';
    return encounterOutcome(state.encounters[state.final.encounterId]).decided ? 'completed' : 'final';
  }
  // Without two teams left there is nothing to pair and no final to play.
  if (activeTeams(state).length < 2 && openEncounters(state).length === 0) return 'completed';
  return 'rounds';
}

export function isComplete(state: TournamentState): boolean {
  return getPhase(state) === 'completed';
}

/** Cancelled by the council: over without a ranking, nothing is played, every command but a revert is refused. */
export function isCancelled(state: TournamentState): boolean {
  return state.cancelled !== null;
}

/** The layout the current teams and settings would get. Before the freeze this is what will be frozen. */
export function previewLayout(state: TournamentState): LayoutResult {
  return planLayout(activeTeams(state).length, settingsLevels(state));
}

/**
 * An encounter as the standings count it.
 *
 * Decided by games: as played. A bye: see computeStandings. A forfeit: the winner is credited with the wins that
 * decide the best-of (2 in a best-of-3), the team that forfeits keeps the games it had won, at most one less than
 * that; scores that were recorded stay. So a forfeit win is never worth less than the narrowest win on the
 * field. A double forfeit counts no games and no scores for anybody.
 */
function toResult(encounter: EncounterState): EncounterResult | null {
  const outcome = encounterOutcome(encounter);
  if (!outcome.decided) return null;
  const needed = winsNeeded(encounter.settings.bestOf);
  const result: EncounterResult = {
    teamA: encounter.teamA,
    teamB: encounter.teamB,
    winner: outcome.winner,
    drawn: outcome.drawn,
    gamesA: outcome.gamesA,
    gamesB: outcome.gamesB,
    scoreA: outcome.scoreA,
    scoreB: outcome.scoreB,
    winsNeeded: needed,
  };
  if (outcome.by !== 'forfeit') return result;
  if (outcome.winner === null) return { ...result, gamesA: 0, gamesB: 0, scoreA: 0, scoreB: 0 };
  return {
    ...result,
    gamesA: outcome.winner === 'A' ? needed : Math.min(outcome.gamesA, needed - 1),
    gamesB: outcome.winner === 'B' ? needed : Math.min(outcome.gamesB, needed - 1),
  };
}

/**
 * Round robin: a withdrawn team played its whole schedule if every round is paired, it has a place in each of
 * them (an encounter or its bye) and none of its encounters was forfeited by its leaving. Its results stand then.
 */
function playedWholeSchedule(state: TournamentState, teamId: TeamId): boolean {
  if (!state.layout || state.layout.plan.format !== 'roundRobin') return false;
  if (state.rounds.length < state.layout.plan.rounds) return false;
  return state.rounds.every((round) =>
    round.encounterIds.some((id) => {
      const encounter = state.encounters[id];
      const side = sideOf(encounter, teamId);
      if (!side) return false;
      const forfeit = encounter.forfeit;
      return !(forfeit && forfeit.cause === 'withdrawal' && (forfeit.by === side || forfeit.by === 'both'));
    }),
  );
}

function standingsOf(state: TournamentState, treatAsActive: readonly TeamId[] = []): StandingRow[] {
  const results: EncounterResult[] = [];
  for (const encounter of allEncounters(state)) {
    if (encounter.stage !== 'main') continue;
    const result = toResult(encounter);
    if (result) results.push(result);
  }
  return computeStandings({
    format: formatOf(state),
    teams: state.teams.map((team) => {
      const withdrawn = team.withdrawn && !treatAsActive.includes(team.id);
      return {
        id: team.id,
        seed: team.seed,
        withdrawn,
        ...(withdrawn && playedWholeSchedule(state, team.id) ? { resultsStand: true } : {}),
      };
    }),
    results,
  });
}

/** The table of the main stage (the final is not part of it), see computeStandings for the rules. */
export function getStandings(state: TournamentState): StandingRow[] {
  return standingsOf(state);
}

/** The two teams the final is for as things stand: the best two of the standings that are still in. */
export function expectedFinalists(state: TournamentState): [TeamId, TeamId] | null {
  const [first, second] = getStandings(state).filter((row) => !row.withdrawn);
  return first && second ? [first.teamId, second.teamId] : null;
}

const sameTeams = (a: readonly TeamId[], b: readonly TeamId[]): boolean =>
  a.length === b.length && a.every((id) => b.includes(id));

/**
 * What the results of the main stage are apart from the scores: who won what, who forfeited, who is out. Two states with
 * the same print can only differ in the standings because of scores.
 */
export function resultsPrint(state: TournamentState): string {
  return JSON.stringify([
    allEncounters(state)
      .filter((encounter) => encounter.stage === 'main')
      .map(({ id, games, forfeit }) => [id, games.map(({ result }) => result?.winner), forfeit?.by, forfeit?.cause]),
    state.teams.map(({ id, withdrawn }) => [id, withdrawn]),
  ]);
}

/**
 * The teams of the final as they would be before and after a change that is only about scores; null when it is about more,
 * when the same two stay on top, or while the main stage is open (the standings are not settled then).
 */
export function finalistsByScore(
  before: TournamentState,
  after: TournamentState,
): { was: [TeamId, TeamId]; is: [TeamId, TeamId] } | null {
  if (!after.layout || mainStageOpen(after) || resultsPrint(before) !== resultsPrint(after)) return null;
  const [was, is] = [expectedFinalists(before), expectedFinalists(after)];
  return was && is && !sameTeams(was, is) ? { was, is } : null;
}

export interface TournamentWarning {
  kind: 'finalNotTopTwo';
  /** The teams of the final that was (or is being) played. */
  finalists: [TeamId, TeamId];
  /** The top two of the standings as they are now. */
  topTwo: [TeamId, TeamId];
  /** The council has acknowledged exactly this situation (acknowledgeWarning). */
  acknowledged: boolean;
}

/**
 * Things the council has to look at. Empty when all is well.
 *
 * 'finalNotTopTwo': the final is paired, and what changed in the main stage afterwards (a revert, an override, a
 * forfeit, a score) means its teams are no longer the top two of the standings. A final that was
 * played is never unplayed, so it stands and so does the ranking that follows from it; the warning stays until
 * the council acknowledges it or corrects the main stage again. It is not raised while the main stage is open
 * (the standings are not settled then), nor while a final that has not started waits for the end of a pause: advance()
 * may pair that one again. (When it does not, because only a score changed, the warning is there.) A finalist that
 * left during the final still counts as a finalist here.
 */
export function getWarnings(state: TournamentState): TournamentWarning[] {
  if (!state.final || (finalUntouched(state) && state.paused) || mainStageOpen(state)) return [];
  const final = state.encounters[state.final.encounterId];
  if (final.teamB === null) return [];
  const finalists: [TeamId, TeamId] = [final.teamA, final.teamB];
  const [first, second] = standingsOf(state, finalists).filter((row) => !row.withdrawn);
  if (!first || !second) return [];
  const topTwo: [TeamId, TeamId] = [first.teamId, second.teamId];
  if (sameTeams(finalists, topTwo)) return [];
  const acknowledged = state.acknowledgements.some(
    (entry) =>
      entry.warning === 'finalNotTopTwo' && sameTeams(entry.finalists, finalists) && sameTeams(entry.topTwo, topTwo),
  );
  return [{ kind: 'finalNotTopTwo', finalists, topTwo, acknowledged }];
}

export interface ActiveEncounter {
  encounter: EncounterState;
  /** The game to play (or being played) now. */
  gameNumber: number;
  /** true when that game was started and has no result yet. */
  gameInProgress: boolean;
}

/** The start of the round of an encounter, after the break. */
export function scheduledStartOf(state: TournamentState, encounter: EncounterState): Timestamp {
  if (encounter.round === null) return state.final?.scheduledStart ?? 0;
  return state.rounds[encounter.round - 1]?.scheduledStart ?? 0;
}

/**
 * Whether a place in this team is open. Such a team starts no game: nobody but the council fills the place, and until
 * then its encounter waits.
 */
export function isShort(state: TournamentState, teamId: TeamId | null): boolean {
  const team = state.teams.find((candidate) => candidate.id === teamId);
  if (!team?.shortSince || team.withdrawn) return false;
  return team.players.length < currentSettings(state).teamSize;
}

const hasShortTeam = (state: TournamentState, encounter: EncounterState): boolean =>
  isShort(state, encounter.teamA) || isShort(state, encounter.teamB);

/** The open encounters whose round has started (`now` given: whose break is over), in playing order. */
function dueEncounters(state: TournamentState, now?: Timestamp): EncounterState[] {
  // A final that has not started waits while the main stage is open again: it may have to be paired anew.
  const finalOnHold = finalUntouched(state) && mainStageOpen(state);
  return openEncounters(state).filter(
    (encounter) =>
      (now === undefined || scheduledStartOf(state, encounter) <= now) && !(finalOnHold && encounter.stage === 'final'),
  );
}

/** The players of the encounters that are to be played now or before `until`. None while paused. */
export function playersDue(state: TournamentState, until: Timestamp): Set<PlayerId> {
  if (state.paused || state.cancelled) return new Set();
  const teams = new Set(dueEncounters(state, until).flatMap(({ teamA, teamB }) => [teamA, teamB]));
  return new Set(state.teams.flatMap((team) => (teams.has(team.id) && !team.withdrawn ? team.players : [])));
}

/** The encounters that are due and wait because a place in one of their teams is open. None while paused. */
export function encountersWaitingForPlayers(state: TournamentState, now?: Timestamp): EncounterState[] {
  if (state.paused || state.cancelled) return [];
  return dueEncounters(state, now).filter((encounter) => hasShortTeam(state, encounter));
}

/**
 * The encounters that should be running now.
 *
 * Nothing while paused or cancelled. Otherwise the open encounters whose round has started (`now` given: whose break is
 * over), in playing order, at most maxParallelEncounters of them and never two with the same team. Encounters
 * that already have a game come first, so lowering the limit does not swap a running encounter for a new one. One with
 * a team that is short of a player is not among them (see isShort), and takes no server from the others.
 *
 * `running`: the encounters the caller has a match for already. They come first, and neither the limit nor a player who
 * left ends them.
 * `evenIfPaused`: what would be running if the tournament were not paused.
 */
export function activeEncounters(
  state: TournamentState,
  now?: Timestamp,
  options: { running?: ReadonlySet<EncounterId>; evenIfPaused?: boolean } = {},
): ActiveEncounter[] {
  if ((state.paused && !options.evenIfPaused) || state.cancelled) return [];
  const isRunning = (encounter: EncounterState): boolean => options.running?.has(encounter.id) ?? false;
  const due = dueEncounters(state, now).filter((encounter) => isRunning(encounter) || !hasShortTeam(state, encounter));
  const waiting = due.filter((encounter) => !isRunning(encounter));
  const ordered = [
    ...due.filter(isRunning),
    ...waiting.filter((encounter) => encounter.games.length > 0),
    ...waiting.filter((encounter) => encounter.games.length === 0),
  ];
  const limit = currentSettings(state).maxParallelEncounters ?? Number.POSITIVE_INFINITY;
  const busy = new Set<TeamId>();
  const selected: ActiveEncounter[] = [];
  for (const encounter of ordered) {
    if (selected.length >= limit && !isRunning(encounter)) break;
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
  /** The council cancelled the tournament. */
  | { kind: 'cancelled'; teamId: TeamId }
  | { kind: 'paused'; teamId: TeamId }
  | { kind: 'play'; teamId: TeamId; encounterId: EncounterId; opponentId: TeamId; side: Side; gameNumber: number }
  /** The encounter is paired, the round starts after the break. */
  | { kind: 'waitForRoundStart'; teamId: TeamId; encounterId: EncounterId; opponentId: TeamId; startsAt: Timestamp }
  /** The encounter is due but all servers are taken (or the opponent is still playing). */
  | { kind: 'waitForServer'; teamId: TeamId; encounterId: EncounterId; opponentId: TeamId }
  /** The encounter waits for the council: a place in one of the teams is open. */
  | { kind: 'waitForPlayer'; teamId: TeamId; encounterId: EncounterId; opponentId: TeamId; shortTeamId: TeamId }
  | { kind: 'bye'; teamId: TeamId; round: number }
  | { kind: 'waitForNextRound'; teamId: TeamId }
  /** Nothing left to play: not in the final, or the tournament is over. `rank` as far as it is known. */
  | { kind: 'finished'; teamId: TeamId; rank: number };

/** What a player should do next. `running`: as for activeEncounters. */
export function nextActionFor(
  state: TournamentState,
  playerId: PlayerId,
  now?: Timestamp,
  running?: ReadonlySet<EncounterId>,
): PlayerAction {
  const team = state.teams.find((candidate) => candidate.players.includes(playerId));
  if (!team) return state.standby.includes(playerId) ? { kind: 'standby' } : { kind: 'notEnrolled' };
  const teamId = team.id;
  if (team.withdrawn) return { kind: 'withdrawn', teamId };

  const phase = getPhase(state);
  if (phase === 'cancelled') return { kind: 'cancelled', teamId };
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
    const active = activeEncounters(state, now, { running }).find((entry) => entry.encounter.id === open.id);
    if (active) return { kind: 'play', teamId, encounterId: open.id, opponentId, side, gameNumber: active.gameNumber };
    const startsAt = scheduledStartOf(state, open);
    if (now !== undefined && startsAt > now) {
      return { kind: 'waitForRoundStart', teamId, encounterId: open.id, opponentId, startsAt };
    }
    const shortTeamId = [teamId, opponentId].find((id) => isShort(state, id));
    if (shortTeamId) return { kind: 'waitForPlayer', teamId, encounterId: open.id, opponentId, shortTeamId };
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
 * The final ranking once the tournament is complete, null before and for a cancelled tournament: the winner of the final, the loser of the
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
