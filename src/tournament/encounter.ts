import { EncounterState, Side } from './types';

export interface EncounterOutcome {
  decided: boolean;
  /** null while undecided, for a drawn encounter and for a double forfeit. */
  winner: Side | null;
  /** true when the encounter ended level (only possible with drawn games, see the `allowDraws` setting). */
  drawn: boolean;
  by: 'games' | 'forfeit' | 'bye' | null;
  /** Games won, counted up to the game that decided the encounter. */
  gamesA: number;
  gamesB: number;
  /** Drawn games among the counted ones. Each is half a game for both sides. */
  gamesDrawn: number;
  /** Sum of the recorded scores of the counted games. */
  scoreA: number;
  scoreB: number;
  /** Games with a result, counted or not. */
  reportedGames: number;
}

/** Wins that decide a best-of-N when no game is drawn. */
export function winsNeeded(bestOf: number): number {
  return Math.floor(bestOf / 2) + 1;
}

/**
 * Who won an encounter, derived from what is recorded on it:
 * - a bye is a win for team A;
 * - a forfeit beats everything else: the other team wins (nobody for a double forfeit);
 * - otherwise the first team with more than half of the game points of the best-of-N, where a won game is one
 *   point and a drawn game half a point for each side. If all N games are played and the teams are level, the
 *   encounter is drawn.
 *
 * Games are counted in order until the encounter is decided. A game after that (possible when an earlier game
 * was overridden later, or an override was reverted) stays recorded but does not count.
 */
export function encounterOutcome(encounter: EncounterState): EncounterOutcome {
  const outcome: EncounterOutcome = {
    decided: false,
    winner: null,
    drawn: false,
    by: null,
    gamesA: 0,
    gamesB: 0,
    gamesDrawn: 0,
    scoreA: 0,
    scoreB: 0,
    reportedGames: 0,
  };
  if (encounter.teamB === null) return { ...outcome, decided: true, winner: 'A', by: 'bye' };

  const { bestOf } = encounter.settings;
  let winnerByGames: Side | null = null;
  let drawnByGames = false;
  let counted = 0;
  for (const game of encounter.games) {
    if (!game.result) continue;
    outcome.reportedGames++;
    if (winnerByGames || drawnByGames) continue;
    counted++;
    if (game.result.winner === 'A') outcome.gamesA++;
    else if (game.result.winner === 'B') outcome.gamesB++;
    else outcome.gamesDrawn++;
    if (game.result.score) {
      outcome.scoreA += game.result.score.a;
      outcome.scoreB += game.result.score.b;
    }
    const half = outcome.gamesDrawn / 2;
    if (outcome.gamesA + half > bestOf / 2) winnerByGames = 'A';
    else if (outcome.gamesB + half > bestOf / 2) winnerByGames = 'B';
    else if (counted >= bestOf) drawnByGames = true;
  }

  if (encounter.forfeit) {
    const by = encounter.forfeit.by;
    return { ...outcome, decided: true, winner: by === 'both' ? null : by === 'A' ? 'B' : 'A', by: 'forfeit' };
  }
  if (winnerByGames) return { ...outcome, decided: true, winner: winnerByGames, by: 'games' };
  if (drawnByGames) return { ...outcome, decided: true, drawn: true, by: 'games' };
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
