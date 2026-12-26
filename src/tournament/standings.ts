import { Format, Side, TeamId } from './types';

export interface StandingsTeam {
  id: TeamId;
  seed: number;
  withdrawn: boolean;
  /**
   * Round robin only: the team is withdrawn, but it left after it had played its whole schedule, so its results
   * stay as they were played (it is still listed below the active teams).
   */
  resultsStand?: boolean;
}

/** A decided encounter of the main stage. */
export interface EncounterResult {
  teamA: TeamId;
  /** null: a bye for teamA. */
  teamB: TeamId | null;
  /** null: nobody won (both forfeited, or drawn). */
  winner: Side | null;
  /** The encounter ended level: half a point for both. */
  drawn?: boolean;
  /** Games won by each side, as far as games were played. */
  gamesA: number;
  gamesB: number;
  /** Sum of the recorded scores of each side. */
  scoreA: number;
  scoreB: number;
  /**
   * Wins that decide this encounter's best-of (1 in a best-of-1, 2 in a best-of-3): what a win without play is
   * worth in games. Used for a bye and for a result that is replaced because a team left a round robin. 1 when
   * absent.
   */
  winsNeeded?: number;
}

export interface StandingsInput {
  format: Format;
  teams: readonly StandingsTeam[];
  results: readonly EncounterResult[];
}

/** The tiebreakers, in the order they are applied. 'active' only puts withdrawn teams below the others. */
export type Criterion = 'active' | 'points' | 'headToHead' | 'buchholz' | 'gameDiff' | 'scoreDiff' | 'seed';

export interface StandingRow {
  teamId: TeamId;
  rank: number;
  seed: number;
  withdrawn: boolean;
  /** Encounters with a result, byes included. */
  played: number;
  wins: number;
  draws: number;
  losses: number;
  byes: number;
  /** Encounter wins; a bye is a win, a drawn encounter half a win. */
  points: number;
  /**
   * Sum of the points of the opponents met, plus the team's own points for every bye it had. Only used as a
   * tiebreaker in Swiss.
   */
  buchholz: number;
  gamesWon: number;
  gamesLost: number;
  gameDiff: number;
  scoreFor: number;
  scoreAgainst: number;
  scoreDiff: number;
  /**
   * The criteria that split a group of teams this team was part of, with the team's value. Two teams have the
   * same entries up to the criterion that separates them.
   */
  tiebreaks: Array<{ criterion: Criterion; value: number }>;
  /** The criterion that puts this team below the one right above it. Absent for rank 1. */
  decidedBy?: Criterion;
}

export interface RankingExplanation {
  higher: TeamId;
  lower: TeamId;
  criterion: Criterion;
  higherValue: number;
  lowerValue: number;
}

/**
 * The table of the main stage.
 *
 * Order: points (encounter wins, a bye counts as one, a drawn encounter as half), head-to-head among the tied teams, Buchholz (Swiss only),
 * game difference, score difference, seed. Withdrawn teams are listed below all active teams.
 *
 * Head-to-head is only used when it can be fair: every pair of the tied teams must have met. The teams are then
 * ordered by their wins (draws count half) against each other; those that are still level go on to the next tiebreaker.
 *
 * Wins without play count like the narrowest possible win, so that nobody is worse off on the game difference
 * for not having been allowed to play: a bye is 1-0 in a best-of-1, 2-0 in a best-of-3 (`winsNeeded`-0), and the
 * caller reports a forfeit the same way (see getStandings). A double forfeit is a loss for both.
 *
 * Buchholz: a bye counts as an opponent with the team's own points. This is the usual "virtual opponent" rule in
 * its simplest form: the team is neither punished (an opponent worth 0) nor rewarded for having sat out. Real
 * opponents count with their points as they are, also when they have left since.
 *
 * Withdrawals in a round robin: every encounter between an active and a withdrawn team counts as a win without
 * play for the active team (`winsNeeded`-0, no score), whether it was played or not. So all active teams are
 * treated the same, no matter if they met the team before or after it left (those who would have met it later
 * get a bye, which counts the same), and whether they won or lost. The exception is a team that leaves after it
 * has played its whole schedule (`resultsStand`): every active team has met it on the field, so the results
 * stand, and leaving cannot change the order of the others any more. In Swiss the results that were played stand
 * as they are (teams have different opponents there anyway).
 */
export function computeStandings(input: StandingsInput): StandingRow[] {
  const teamById = new Map(input.teams.map((team) => [team.id, team]));
  const rows = new Map<TeamId, StandingRow>();
  for (const team of input.teams) {
    rows.set(team.id, {
      teamId: team.id,
      rank: 0,
      seed: team.seed,
      withdrawn: team.withdrawn,
      played: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      byes: 0,
      points: 0,
      buchholz: 0,
      gamesWon: 0,
      gamesLost: 0,
      gameDiff: 0,
      scoreFor: 0,
      scoreAgainst: 0,
      scoreDiff: 0,
      tiebreaks: [],
    });
  }

  /** Round robin: the teams whose results are replaced because they left with encounters still to play. */
  const voided = new Set(input.teams.filter((team) => team.withdrawn && !team.resultsStand).map((team) => team.id));
  const opponents = new Map<TeamId, TeamId[]>();
  /** Wins of the first team against the second. */
  const beat = new Map<string, number>();
  const metKey = (a: TeamId, b: TeamId): string => `${a}\u0000${b}`;
  const met = new Set<string>();

  for (const result of input.results) {
    const a = rows.get(result.teamA);
    if (!a) continue;
    const needed = Math.max(1, result.winsNeeded ?? 1);
    if (result.teamB === null) {
      a.played++;
      a.wins++;
      a.byes++;
      a.points++;
      a.gamesWon += needed;
      continue;
    }
    const b = rows.get(result.teamB);
    if (!b) continue;

    let winner = result.winner;
    let drawn = result.drawn === true && winner === null;
    let countGames = true;
    const voidA = voided.has(a.teamId);
    if (input.format === 'roundRobin' && voidA !== voided.has(b.teamId)) {
      winner = voidA ? 'B' : 'A';
      drawn = false;
      countGames = false;
    }

    a.played++;
    b.played++;
    if (winner === 'A') {
      a.wins++;
      a.points++;
      b.losses++;
      beat.set(metKey(a.teamId, b.teamId), (beat.get(metKey(a.teamId, b.teamId)) ?? 0) + 1);
    } else if (winner === 'B') {
      b.wins++;
      b.points++;
      a.losses++;
      beat.set(metKey(b.teamId, a.teamId), (beat.get(metKey(b.teamId, a.teamId)) ?? 0) + 1);
    } else if (drawn) {
      for (const [row, other] of [
        [a, b],
        [b, a],
      ]) {
        row.draws++;
        row.points += 0.5;
        beat.set(metKey(row.teamId, other.teamId), (beat.get(metKey(row.teamId, other.teamId)) ?? 0) + 0.5);
      }
    } else {
      a.losses++;
      b.losses++;
    }
    met.add(metKey(a.teamId, b.teamId));
    met.add(metKey(b.teamId, a.teamId));
    opponents.set(a.teamId, [...(opponents.get(a.teamId) ?? []), b.teamId]);
    opponents.set(b.teamId, [...(opponents.get(b.teamId) ?? []), a.teamId]);

    if (!countGames) {
      (winner === 'A' ? a : b).gamesWon += needed;
      (winner === 'A' ? b : a).gamesLost += needed;
    } else {
      a.gamesWon += result.gamesA;
      a.gamesLost += result.gamesB;
      b.gamesWon += result.gamesB;
      b.gamesLost += result.gamesA;
      a.scoreFor += result.scoreA;
      a.scoreAgainst += result.scoreB;
      b.scoreFor += result.scoreB;
      b.scoreAgainst += result.scoreA;
    }
  }

  for (const row of rows.values()) {
    row.gameDiff = row.gamesWon - row.gamesLost;
    row.scoreDiff = row.scoreFor - row.scoreAgainst;
    const met = (opponents.get(row.teamId) ?? []).reduce((sum, id) => sum + (rows.get(id)?.points ?? 0), 0);
    row.buchholz = met + row.byes * row.points;
  }

  const criteria: Criterion[] =
    input.format === 'swiss'
      ? ['active', 'points', 'headToHead', 'buchholz', 'gameDiff', 'scoreDiff', 'seed']
      : ['active', 'points', 'headToHead', 'gameDiff', 'scoreDiff', 'seed'];

  /** Value of a criterion for each team of a group, higher is better; null when it does not apply to the group. */
  const valuesFor = (criterion: Criterion, group: StandingRow[]): Map<TeamId, number> | null => {
    const values = new Map<TeamId, number>();
    switch (criterion) {
      case 'active':
        for (const row of group) values.set(row.teamId, row.withdrawn ? 0 : 1);
        return values;
      case 'headToHead': {
        for (const row of group) {
          let wins = 0;
          for (const other of group) {
            if (other === row) continue;
            if (!met.has(metKey(row.teamId, other.teamId))) return null;
            wins += beat.get(metKey(row.teamId, other.teamId)) ?? 0;
          }
          values.set(row.teamId, wins);
        }
        return values;
      }
      case 'seed':
        for (const row of group) values.set(row.teamId, -row.seed);
        return values;
      default:
        for (const row of group) values.set(row.teamId, row[criterion]);
        return values;
    }
  };

  const resolve = (group: StandingRow[], from: number): StandingRow[] => {
    if (group.length <= 1) return group;
    for (let c = from; c < criteria.length; c++) {
      const criterion = criteria[c];
      const values = valuesFor(criterion, group);
      if (!values) continue;
      const distinct = [...new Set(values.values())].sort((x, y) => y - x);
      if (distinct.length <= 1) continue;
      for (const row of group) {
        const value = values.get(row.teamId)!;
        row.tiebreaks.push({ criterion, value: criterion === 'seed' ? -value : value });
      }
      return distinct.flatMap((value) =>
        resolve(
          group.filter((row) => values.get(row.teamId) === value),
          c + 1,
        ),
      );
    }
    return group;
  };

  const ordered = resolve(
    input.teams.map((team) => rows.get(team.id)!).filter((row) => teamById.has(row.teamId)),
    0,
  );
  ordered.forEach((row, index) => {
    row.rank = index + 1;
    if (index > 0) {
      const reason = explainRanking(ordered, ordered[index - 1].teamId, row.teamId);
      if (reason) row.decidedBy = reason.criterion;
    }
  });
  return ordered;
}

/** Why one team ranks above the other: the first tiebreaker on which they differ. null for unknown teams. */
export function explainRanking(rows: readonly StandingRow[], a: TeamId, b: TeamId): RankingExplanation | null {
  const indexA = rows.findIndex((row) => row.teamId === a);
  const indexB = rows.findIndex((row) => row.teamId === b);
  if (indexA === -1 || indexB === -1 || indexA === indexB) return null;
  const higher = rows[Math.min(indexA, indexB)];
  const lower = rows[Math.max(indexA, indexB)];
  for (let i = 0; i < Math.min(higher.tiebreaks.length, lower.tiebreaks.length); i++) {
    const h = higher.tiebreaks[i];
    const l = lower.tiebreaks[i];
    if (h.criterion !== l.criterion) break;
    if (h.value !== l.value) {
      return {
        higher: higher.teamId,
        lower: lower.teamId,
        criterion: h.criterion,
        higherValue: h.value,
        lowerValue: l.value,
      };
    }
  }
  return null;
}
