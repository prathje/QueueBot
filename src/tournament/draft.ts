import { shuffledWith } from './rng';
import { DraftMethod, PlayerId, Rng, TeamId, TeamInit } from './types';

export interface DraftPlayer {
  id: PlayerId;
  /** Rating ordinal (mu - 3 sigma). Newcomers without one get `defaultOrdinal`. */
  ordinal?: number | null;
}

export interface DraftInput {
  premadeTeams: Array<{ id: TeamId; name?: string; players: DraftPlayer[] }>;
  /** In sign-up order: when they do not fill complete teams, the last ones are left over. */
  freeAgents: DraftPlayer[];
  teamSize: number;
  method: DraftMethod;
  rng: Rng;
  /** Ordinal of a player without rating. 0 is the ordinal of a fresh OpenSkill rating. */
  defaultOrdinal?: number;
}

export interface DraftResult {
  /** Premade and drafted teams, by seed (1 = highest combined rating). */
  teams: TeamInit[];
  /** Free agents that did not fill a complete team: standby substitutes. */
  leftover: PlayerId[];
  /** Highest minus lowest combined rating among the drafted teams. */
  draftSpread: number;
}

const EPSILON = 1e-9;

/**
 * Distributes players over `teamCount` teams of `teamSize` so that the combined ratings are as close as possible.
 *
 * Greedy start (strongest player first, always into the weakest team that still has room), then players are
 * swapped between two teams for as long as a swap brings those two teams closer together. Every swap lowers the
 * variance of the team strengths, so it ends, and it ends where no single swap can improve any pair of teams. All
 * teams have the same size, so the bias of splitting an odd number of players into two unequal teams does not
 * arise here.
 */
function draftFair(players: Array<{ id: PlayerId; value: number }>, teamCount: number, teamSize: number) {
  const sorted = [...players].sort((a, b) => b.value - a.value);
  const teams: Array<Array<{ id: PlayerId; value: number }>> = Array.from({ length: teamCount }, () => []);
  const sums = new Array<number>(teamCount).fill(0);

  for (const player of sorted) {
    let target = -1;
    for (let t = 0; t < teamCount; t++) {
      if (teams[t].length >= teamSize) continue;
      if (
        target === -1 ||
        sums[t] < sums[target] - EPSILON ||
        (Math.abs(sums[t] - sums[target]) <= EPSILON && teams[t].length < teams[target].length)
      ) {
        target = t;
      }
    }
    teams[target].push(player);
    sums[target] += player.value;
  }

  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i < teamCount; i++) {
      for (let j = i + 1; j < teamCount; j++) {
        const gap = Math.abs(sums[i] - sums[j]);
        let best: { p: number; q: number; gap: number } | null = null;
        for (let p = 0; p < teamSize; p++) {
          for (let q = 0; q < teamSize; q++) {
            const delta = teams[i][p].value - teams[j][q].value;
            const newGap = Math.abs(sums[i] - delta - (sums[j] + delta));
            if (newGap < (best ? best.gap : gap) - EPSILON) best = { p, q, gap: newGap };
          }
        }
        if (best) {
          const a = teams[i][best.p];
          const b = teams[j][best.q];
          teams[i][best.p] = b;
          teams[j][best.q] = a;
          sums[i] += b.value - a.value;
          sums[j] += a.value - b.value;
          improved = true;
        }
      }
    }
  }
  return teams;
}

/**
 * Builds the teams of a tournament when check-in closes: premade teams stay as they are, free agents are drafted
 * into teams of `teamSize`, and all teams are seeded by their combined rating.
 *
 * - 'fair' balances the drafted teams against each other (see draftFair), 'random' shuffles.
 * - Free agents that do not fill a complete team are left over; those are the ones who signed up last.
 * - Equal ratings are ordered by the RNG (both in the draft and in the seeding), so newcomers are not seeded by
 *   the order they signed up in. The result only depends on the input and the RNG.
 */
export function draftTeams(input: DraftInput): DraftResult {
  const { teamSize, rng } = input;
  const defaultOrdinal = input.defaultOrdinal ?? 0;
  const valueOf = (player: DraftPlayer): number =>
    typeof player.ordinal === 'number' && Number.isFinite(player.ordinal) ? player.ordinal : defaultOrdinal;

  const draftedTeamCount = Math.floor(input.freeAgents.length / teamSize);
  const pool = input.freeAgents.slice(0, draftedTeamCount * teamSize);
  const leftover = input.freeAgents.slice(pool.length).map((player) => player.id);

  // Shuffling first makes the (stable) sort inside the fair draft break ties at random.
  const shuffledPool = shuffledWith(pool, rng).map((player) => ({ id: player.id, value: valueOf(player) }));
  const drafted =
    input.method === 'fair'
      ? draftFair(shuffledPool, draftedTeamCount, teamSize)
      : Array.from({ length: draftedTeamCount }, (_, t) => shuffledPool.slice(t * teamSize, (t + 1) * teamSize));

  const unseeded: Array<Omit<TeamInit, 'seed'>> = [
    ...input.premadeTeams.map((team) => ({
      id: team.id,
      name: team.name ?? team.id,
      players: team.players.map((player) => player.id),
      rating: team.players.reduce((sum, player) => sum + valueOf(player), 0),
      premade: true,
    })),
    ...drafted.map((players, index) => ({
      id: `draft-${index + 1}`,
      name: `Team ${index + 1}`,
      players: players.map((player) => player.id),
      rating: players.reduce((sum, player) => sum + player.value, 0),
      premade: false,
    })),
  ];

  const draftedRatings = unseeded.filter((team) => !team.premade).map((team) => team.rating);
  const draftSpread = draftedRatings.length > 0 ? Math.max(...draftedRatings) - Math.min(...draftedRatings) : 0;

  const teams = shuffledWith(unseeded, rng)
    .sort((a, b) => b.rating - a.rating)
    .map((team, index) => ({ ...team, seed: index + 1 }));

  return { teams, leftover, draftSpread };
}
