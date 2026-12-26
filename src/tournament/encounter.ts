import { EncounterState, Side } from './types';

export interface EncounterOutcome {
  decided: boolean;
  /** null while undecided, and for a double forfeit. */
  winner: Side | null;
  by: 'games' | 'forfeit' | 'bye' | null;
  /** Games won, counted up to the game that decided the encounter. */
  gamesA: number;
  gamesB: number;
  /** Sum of the recorded scores of the counted games. */
  scoreA: number;
  scoreB: number;
  /** Games with a result, counted or not. */
  reportedGames: number;
}

export function winsNeeded(bestOf: number): number {
  return Math.floor(bestOf / 2) + 1;
}

/**
 * Who won an encounter, derived from what is recorded on it:
 * - a bye is a win for team A;
 * - a forfeit beats everything else: the other team wins (nobody for a double forfeit);
 * - otherwise the first team to win more than half of the best-of-N.
 *
 * Games are counted in order until one team has the wins it needs. A game after that (possible when an earlier
 * game was overridden later, or an override was reverted) stays recorded but does not count.
 */
export function encounterOutcome(encounter: EncounterState): EncounterOutcome {
  const outcome: EncounterOutcome = {
    decided: false,
    winner: null,
    by: null,
    gamesA: 0,
    gamesB: 0,
    scoreA: 0,
    scoreB: 0,
    reportedGames: 0,
  };
  if (encounter.teamB === null) return { ...outcome, decided: true, winner: 'A', by: 'bye' };

  const needed = winsNeeded(encounter.settings.bestOf);
  let winnerByGames: Side | null = null;
  for (const game of encounter.games) {
    if (!game.result) continue;
    outcome.reportedGames++;
    if (winnerByGames) continue;
    if (game.result.winner === 'A') outcome.gamesA++;
    else outcome.gamesB++;
    if (game.result.score) {
      outcome.scoreA += game.result.score.a;
      outcome.scoreB += game.result.score.b;
    }
    if (outcome.gamesA >= needed) winnerByGames = 'A';
    else if (outcome.gamesB >= needed) winnerByGames = 'B';
  }

  if (encounter.forfeit) {
    const by = encounter.forfeit.by;
    return { ...outcome, decided: true, winner: by === 'both' ? null : by === 'A' ? 'B' : 'A', by: 'forfeit' };
  }
  if (winnerByGames) return { ...outcome, decided: true, winner: winnerByGames, by: 'games' };
  return outcome;
}

/** Number of the next game to be reported (1-based). */
export function nextGameNumber(encounter: EncounterState): number {
  return encounter.games.filter((game) => game.result).length + 1;
}

export function sideOf(encounter: EncounterState, teamId: string): Side | null {
  if (encounter.teamA === teamId) return 'A';
  if (encounter.teamB === teamId) return 'B';
  return null;
}
