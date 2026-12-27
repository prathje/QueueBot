import { shuffledWith } from './rng';
import { DraftMethod, PlayerId, Rng, TeamId, TeamInit } from './types';

export interface DraftPlayer {
  id: PlayerId;
  /** Rating ordinal (mu - 3 sigma). Newcomers without one get `defaultOrdinal`. */
  ordinal?: number | null;
}

export interface DraftInput {
  /** One with fewer players than `teamSize` gets the missing ones from the free agents, who have to be enough for all. */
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
  /** Highest minus lowest combined rating among the teams with drafted players. */
  draftSpread: number;
}

const EPSILON = 1e-9;

interface Rated {
  id: PlayerId;
  value: number;
}

/**
 * Distributes players over teams of `teamSize` so that the combined ratings are as close as possible. `started`: who is
 * in each team already (the players of a premade team that is not complete); they stay there.
 *
 * Greedy start (strongest player first, always into the weakest team that still has room), then players are
 * swapped between two teams for as long as a swap brings those two teams closer together. Every swap lowers the
 * variance of the team strengths, so it ends, and it ends where no single swap can improve any pair of teams. All
 * teams have the same size, so the bias of splitting an odd number of players into two unequal teams does not
 * arise here.
 */
function draftFair(players: Rated[], started: Rated[][], teamSize: number): Rated[][] {
  const sorted = [...players].sort((a, b) => b.value - a.value);
  const teamCount = started.length;
  const teams = started.map((team) => [...team]);
  const sums = started.map((team) => team.reduce((sum, player) => sum + player.value, 0));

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
        for (let p = started[i].length; p < teamSize; p++) {
          for (let q = started[j].length; q < teamSize; q++) {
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
 * Builds the teams of a tournament when check-in closes: complete premade teams stay as they are, free agents are
 * drafted into teams of `teamSize`, and all teams are seeded by their combined rating.
 *
 * - The players of an incomplete premade team stay together, and the draft gives them the players they miss. Such a team
 *   takes part in the draft like any other, only that some of its players are fixed.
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

  const rated = (player: DraftPlayer): Rated => ({ id: player.id, value: valueOf(player) });
  const isComplete = (team: { players: unknown[] }): boolean => team.players.length >= teamSize;
  const short = input.premadeTeams.filter((team) => !isComplete(team));
  const missing = short.reduce((sum, team) => sum + teamSize - team.players.length, 0);
  if (missing > input.freeAgents.length) throw new Error('not enough free agents to complete the premade teams');
  const draftedTeamCount = Math.floor((input.freeAgents.length - missing) / teamSize);
  const pool = input.freeAgents.slice(0, missing + draftedTeamCount * teamSize);
  const leftover = input.freeAgents.slice(pool.length).map((player) => player.id);

  // Shuffling first makes the (stable) sort inside the fair draft break ties at random.
  const shuffledPool = shuffledWith(pool, rng).map(rated);
  const started = [
    ...short.map((team) => team.players.map(rated)),
    ...Array.from({ length: draftedTeamCount }, () => []),
  ];
  const drafted =
    input.method === 'fair'
      ? draftFair(shuffledPool, started, teamSize)
      : started.map((team) => [...team, ...shuffledPool.splice(0, teamSize - team.length)]);
  const completed = new Map(short.map((team, index) => [team.id, drafted[index]]));

  const lineup = (players: Rated[]): Pick<TeamInit, 'players' | 'rating'> => ({
    players: players.map((player) => player.id),
    rating: players.reduce((sum, player) => sum + player.value, 0),
  });
  const unseeded: Array<Omit<TeamInit, 'seed'>> = [
    ...input.premadeTeams.map((team) => ({
      id: team.id,
      name: team.name ?? team.id,
      ...lineup(completed.get(team.id) ?? team.players.map(rated)),
      premade: true,
    })),
    ...drafted.slice(short.length).map((players, index) => ({
      id: `draft-${index + 1}`,
      name: `Team ${index + 1}`,
      ...lineup(players),
      premade: false,
    })),
  ];

  const draftedRatings = unseeded.filter((team) => !team.premade || completed.has(team.id)).map((team) => team.rating);
  const draftSpread = draftedRatings.length > 0 ? Math.max(...draftedRatings) - Math.min(...draftedRatings) : 0;

  const teams = shuffledWith(unseeded, rng)
    .sort((a, b) => b.rating - a.rating)
    .map((team, index) => ({ ...team, seed: index + 1 }));

  return { teams, leftover, draftSpread };
}
