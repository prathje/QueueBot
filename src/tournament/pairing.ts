import { Rng, TeamId } from './types';

/** teamB null: teamA has a bye. */
export interface Pairing {
  teamA: TeamId;
  teamB: TeamId | null;
}

export function pairKey(a: TeamId, b: TeamId): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

/**
 * Full round robin by the circle method. `order` is the teams by seed.
 *
 * The first slot stays fixed, the others rotate by one per round; slot i plays slot n-1-i. In round 1 that is
 * seed 1 v seed n, seed 2 v seed n-1, ... With an odd count the fixed slot is the bye, so the bye goes to the
 * lowest seed first and then up the seeding, one team per round, and every team gets exactly one.
 */
export function roundRobinSchedule(order: readonly TeamId[]): Pairing[][] {
  if (order.length < 2) return [];
  const slots: Array<TeamId | null> = order.length % 2 === 0 ? [...order] : [null, ...order];
  const n = slots.length;
  const fixed = slots[0];
  let rotating = slots.slice(1);
  const rounds: Pairing[][] = [];

  for (let round = 0; round < n - 1; round++) {
    const row = [fixed, ...rotating];
    const pairings: Pairing[] = [];
    for (let i = 0; i < n / 2; i++) {
      const first = row[i];
      const second = row[n - 1 - i];
      if (first === null) pairings.push({ teamA: second as TeamId, teamB: null });
      else if (second === null) pairings.push({ teamA: first, teamB: null });
      // The fixed team would otherwise be team A in every round.
      else if (i === 0 && round % 2 === 1) pairings.push({ teamA: second, teamB: first });
      else pairings.push({ teamA: first, teamB: second });
    }
    // Byes last, so the encounters keep their numbering.
    rounds.push([...pairings.filter((p) => p.teamB !== null), ...pairings.filter((p) => p.teamB === null)]);
    rotating = [rotating[rotating.length - 1], ...rotating.slice(0, -1)];
  }
  return rounds;
}

export interface SwissEntry {
  id: TeamId;
  /** Encounter wins so far. */
  points: number;
  /** Byes the team already had. */
  byes: number;
}

export interface SwissInput {
  /** The teams to pair, best first (the current standings). */
  ranked: readonly SwissEntry[];
  /** Pairs that already met. */
  played: ReadonlyArray<readonly [TeamId, TeamId]>;
  /** Decides the sides (team A / team B) of each encounter. */
  rng: Rng;
}

export interface SwissResult {
  pairings: Pairing[];
  bye: TeamId | null;
  /** Encounters that are rematches. 0 unless no pairing without a rematch exists. */
  rematches: number;
}

/**
 * One Swiss round.
 *
 * - Odd count: the bye goes to the lowest ranked team among those with the fewest byes, so nobody sits out twice
 *   before everybody has.
 * - The others are paired from the top: a team meets, within its score group, the team half a group below it (in
 *   round 1 everybody has 0 points, which gives top half v bottom half by seed); if that does not work out, the
 *   nearest other team of its group, then the nearest team of the groups below.
 * - Rematches are avoided by backtracking. Only if no pairing without one exists (for any team that may get the
 *   bye) one rematch is allowed, then two, and so on.
 *
 * The teams of a pairing only depend on the input; the RNG only picks the sides.
 */
export function pairSwissRound(input: SwissInput): SwissResult {
  const { ranked, rng } = input;
  const played = new Set(input.played.map(([a, b]) => pairKey(a, b)));
  const met = (i: number, j: number): boolean => played.has(pairKey(ranked[i].id, ranked[j].id));

  const byeCandidates: Array<number | null> = [];
  if (ranked.length % 2 === 1) {
    const fewest = Math.min(...ranked.map((entry) => entry.byes));
    for (let i = ranked.length - 1; i >= 0; i--) if (ranked[i].byes === fewest) byeCandidates.push(i);
  } else {
    byeCandidates.push(null);
  }

  const preferences = (top: number, rest: number[]): number[] => {
    const group = rest.filter((i) => ranked[i].points === ranked[top].points);
    const below = rest.filter((i) => ranked[i].points !== ranked[top].points);
    const ideal = Math.floor((group.length + 1) / 2) - 1;
    const byDistance = group
      .map((team, position) => ({ team, distance: Math.abs(position - ideal), position }))
      .sort((a, b) => a.distance - b.distance || a.position - b.position)
      .map((entry) => entry.team);
    return [...byDistance, ...below];
  };

  const search = (remaining: number[], budget: number, dead: Set<string>): Array<[number, number]> | null => {
    if (remaining.length === 0) return [];
    const key = `${remaining.join(',')}|${budget}`;
    if (dead.has(key)) return null;
    const [top, ...rest] = remaining;
    for (const opponent of preferences(top, rest)) {
      const cost = met(top, opponent) ? 1 : 0;
      if (cost > budget) continue;
      const tail = search(
        rest.filter((i) => i !== opponent),
        budget - cost,
        dead,
      );
      if (tail) return [[top, opponent], ...tail];
    }
    dead.add(key);
    return null;
  };

  const all = ranked.map((_, index) => index);
  for (let budget = 0; budget <= Math.floor(ranked.length / 2); budget++) {
    for (const bye of byeCandidates) {
      const dead = new Set<string>();
      const pairs = search(
        all.filter((i) => i !== bye),
        budget,
        dead,
      );
      if (!pairs) continue;
      const pairings: Pairing[] = pairs.map(([i, j]) =>
        rng() < 0.5 ? { teamA: ranked[i].id, teamB: ranked[j].id } : { teamA: ranked[j].id, teamB: ranked[i].id },
      );
      if (bye !== null) pairings.push({ teamA: ranked[bye].id, teamB: null });
      return {
        pairings,
        bye: bye === null ? null : ranked[bye].id,
        rematches: pairs.filter(([i, j]) => met(i, j)).length,
      };
    }
  }
  // Not reachable: with a budget of one rematch per encounter every pairing is allowed.
  return { pairings: [], bye: null, rematches: 0 };
}
