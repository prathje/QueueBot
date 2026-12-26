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
  /**
   * How many steps the search may take in a field of more than SWISS_EXACT_FIELD teams before the greedy
   * fallback is used. Default DEFAULT_SWISS_NODE_BUDGET; Infinity searches to the end, however long that takes.
   */
  nodeBudget?: number;
}

export interface SwissResult {
  pairings: Pairing[];
  bye: TeamId | null;
  /** Encounters that are rematches. 0 unless no pairing without a rematch exists; always the fewest possible. */
  rematches: number;
  /**
   * true: the pairing is the first one in the order of preference among those with the fewest rematches. false:
   * the search for it ran out of its budget (only possible with more than SWISS_EXACT_FIELD teams) and the
   * pairing is the greedy one: complete, valid and with the fewest rematches possible, but teams may meet an
   * opponent further from their place in the standings than strictly necessary.
   */
  exact: boolean;
}

/**
 * Up to this many teams a round is always paired exactly: the fewest rematches of every subset of the field are
 * worked out once (at most 2^19 subsets, some milliseconds), and the pairing is then read off without any
 * backtracking.
 */
export const SWISS_EXACT_FIELD = 20;

/**
 * Steps the backtracking search may take in a larger field before it gives up. That search is exponential in the
 * worst case (no pairing without a rematch exists and all of them have to be ruled out: unbounded, 26 teams took
 * 1.4 s, 30 teams minutes, and a field of 64 that the council extended past 26 rounds up to 70 s per round). The
 * budget is spent in a fraction of a second.
 */
export const DEFAULT_SWISS_NODE_BUDGET = 20_000;

/**
 * One Swiss round.
 *
 * - Odd count: the bye goes to the lowest ranked team among those with the fewest byes, so nobody sits out twice
 *   before everybody has.
 * - The others are paired from the top: a team meets, within its score group, the team half a group below it (in
 *   round 1 everybody has 0 points, which gives top half v bottom half by seed); if that does not work out, the
 *   nearest other team of its group, then the nearest team of the groups below.
 * - Rematches are avoided: the result is the first pairing in that order of preference that has no rematch. Only
 *   if no pairing without one exists (for any team that may get the bye) one rematch is allowed, then two, and so
 *   on.
 * - Up to SWISS_EXACT_FIELD teams this is always exact. In a larger field it is found by backtracking, which is
 *   bounded (`nodeBudget`). When the budget runs out, the round is paired greedily instead: every team, from the
 *   top, gets its preferred opponent that it has not met, and a maximum matching then finds an opponent for as
 *   many of the others as possible; of the teams that may get the bye, the one that leaves the fewest rematches
 *   gets it. That is polynomial, so it always returns quickly, whatever the size and history of the field, and
 *   it still has the fewest rematches possible; only the order of preference is not followed as strictly. The
 *   result says so (`exact: false`).
 *
 * The teams of a pairing only depend on the input; the RNG only picks the sides.
 */
export function pairSwissRound(input: SwissInput): SwissResult {
  const { ranked, rng } = input;
  const played = new Set(input.played.map(([a, b]) => pairKey(a, b)));
  const met = (i: number, j: number): boolean => played.has(pairKey(ranked[i].id, ranked[j].id));
  let nodesLeft = input.nodeBudget ?? DEFAULT_SWISS_NODE_BUDGET;
  let exhausted = false;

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
    if (exhausted) return null;
    if (nodesLeft <= 0) {
      exhausted = true;
      return null;
    }
    nodesLeft--;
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
      if (exhausted) return null;
    }
    dead.add(key);
    return null;
  };

  const rematchesOf = (pairs: Array<[number, number]>): number => pairs.filter(([i, j]) => met(i, j)).length;

  /**
   * Polynomial, and still with the fewest rematches possible: everybody, from the top, first gets the preferred
   * opponent that is free and not met yet. Those left over are then matched by augmenting paths (Edmonds' blossom
   * algorithm on the graph of teams that have not met), which re-pairs some of the others but never unpairs
   * anybody, until as many teams as possible have an opponent they have not met. Only the teams that are still
   * left meet somebody again.
   */
  const greedy = (teams: number[]): Array<[number, number]> => {
    const n = teams.length;
    const free = (a: number, b: number): boolean => !met(teams[a], teams[b]);
    const match: number[] = new Array(n).fill(-1);
    let open = teams;
    while (open.length > 1) {
      const [top, ...rest] = open;
      const opponent = preferences(top, rest).find((candidate) => !met(top, candidate));
      if (opponent === undefined) {
        open = rest;
        continue;
      }
      match[teams.indexOf(top)] = teams.indexOf(opponent);
      match[teams.indexOf(opponent)] = teams.indexOf(top);
      open = rest.filter((i) => i !== opponent);
    }

    const parent: number[] = new Array(n).fill(-1);
    const base: number[] = new Array(n).fill(0);
    const lowestCommonBase = (a: number, b: number): number => {
      const seen: boolean[] = new Array(n).fill(false);
      for (let v = a; ; v = parent[match[v]]) {
        v = base[v];
        seen[v] = true;
        if (match[v] === -1) break;
      }
      for (let v = b; ; v = parent[match[v]]) {
        v = base[v];
        if (seen[v]) return v;
      }
    };
    /** An augmenting path from `root`: returns its other end, with the path in `parent`; -1 if there is none. */
    const findPath = (root: number): number => {
      const used: boolean[] = new Array(n).fill(false);
      parent.fill(-1);
      for (let i = 0; i < n; i++) base[i] = i;
      const queue = [root];
      used[root] = true;
      for (let head = 0; head < queue.length; head++) {
        const v = queue[head];
        for (let to = 0; to < n; to++) {
          if (to === v || !free(v, to) || base[v] === base[to] || match[v] === to) continue;
          if (to === root || (match[to] !== -1 && parent[match[to]] !== -1)) {
            // An odd cycle: contract it.
            const current = lowestCommonBase(v, to);
            const blossom: boolean[] = new Array(n).fill(false);
            const mark = (from: number, child: number): void => {
              let w = from;
              let next = child;
              while (base[w] !== current) {
                blossom[base[w]] = true;
                blossom[base[match[w]]] = true;
                parent[w] = next;
                next = match[w];
                w = parent[match[w]];
              }
            };
            mark(v, to);
            mark(to, v);
            for (let i = 0; i < n; i++) {
              if (!blossom[base[i]]) continue;
              base[i] = current;
              if (!used[i]) {
                used[i] = true;
                queue.push(i);
              }
            }
          } else if (parent[to] === -1) {
            parent[to] = v;
            if (match[to] === -1) return to;
            used[match[to]] = true;
            queue.push(match[to]);
          }
        }
      }
      return -1;
    };
    for (let root = 0; root < n; root++) {
      if (match[root] !== -1) continue;
      let v = findPath(root);
      while (v !== -1) {
        const previous = parent[v];
        const next = match[previous];
        match[v] = previous;
        match[previous] = v;
        v = next;
      }
    }

    const pairs: Array<[number, number]> = [];
    const leftover: number[] = [];
    for (let i = 0; i < n; i++) {
      if (match[i] === -1) leftover.push(teams[i]);
      else if (match[i] > i) pairs.push([teams[i], teams[match[i]]]);
    }
    // Whoever is left has met everybody else who is left.
    let rest = leftover;
    while (rest.length > 1) {
      const [top, ...others] = rest;
      const opponent = preferences(top, others)[0];
      pairs.push([top, opponent]);
      rest = others.filter((i) => i !== opponent);
    }
    return pairs.sort((x, y) => x[0] - y[0]);
  };

  const all = ranked.map((_, index) => index);
  const withoutBye = (bye: number | null): number[] => all.filter((i) => i !== bye);
  const finish = (pairs: Array<[number, number]>, bye: number | null, exact: boolean): SwissResult => {
    const pairings: Pairing[] = pairs.map(([i, j]) =>
      rng() < 0.5 ? { teamA: ranked[i].id, teamB: ranked[j].id } : { teamA: ranked[j].id, teamB: ranked[i].id },
    );
    if (bye !== null) pairings.push({ teamA: ranked[bye].id, teamB: null });
    return { pairings, bye: bye === null ? null : ranked[bye].id, rematches: rematchesOf(pairs), exact };
  };

  if (ranked.length <= SWISS_EXACT_FIELD) {
    // Fewest rematches of any complete pairing of a subset of the field (a bit mask of indices), memoised.
    const memo = new Int8Array(1 << ranked.length).fill(-1);
    const fewest = (mask: number): number => {
      if (mask === 0) return 0;
      const known = memo[mask];
      if (known >= 0) return known;
      let i = 0;
      while (!(mask & (1 << i))) i++;
      let best = Infinity;
      for (let j = i + 1; j < ranked.length && best > 0; j++) {
        if (!(mask & (1 << j))) continue;
        best = Math.min(best, (met(i, j) ? 1 : 0) + fewest(mask & ~(1 << i) & ~(1 << j)));
      }
      memo[mask] = best;
      return best;
    };
    const maskOf = (teams: number[]): number => teams.reduce((mask, i) => mask | (1 << i), 0);
    let chosen: { bye: number | null; rematches: number } | null = null;
    for (const bye of byeCandidates) {
      const rematches = fewest(maskOf(withoutBye(bye)));
      if (!chosen || rematches < chosen.rematches) chosen = { bye, rematches };
      if (rematches === 0) break;
    }
    // From the top, the most preferred opponent with which the rest can still be paired within the minimum.
    const pairs: Array<[number, number]> = [];
    let remaining = withoutBye(chosen!.bye);
    let allowed = chosen!.rematches;
    while (remaining.length > 1) {
      const [top, ...rest] = remaining;
      for (const opponent of preferences(top, rest)) {
        const left = rest.filter((i) => i !== opponent);
        const cost = met(top, opponent) ? 1 : 0;
        if (cost + fewest(maskOf(left)) > allowed) continue;
        pairs.push([top, opponent]);
        remaining = left;
        allowed -= cost;
        break;
      }
    }
    return finish(pairs, chosen!.bye, true);
  }

  for (let budget = 0; budget <= Math.floor(ranked.length / 2) && !exhausted; budget++) {
    for (const bye of byeCandidates) {
      const pairs = search(withoutBye(bye), budget, new Set<string>());
      if (pairs) return finish(pairs, bye, true);
      if (exhausted) break;
    }
  }

  // The search ran out of its budget.
  let best: { pairs: Array<[number, number]>; bye: number | null; rematches: number } | null = null;
  for (const bye of byeCandidates) {
    const pairs = greedy(withoutBye(bye));
    const rematches = rematchesOf(pairs);
    if (!best || rematches < best.rematches) best = { pairs, bye, rematches };
    if (rematches === 0) break;
  }
  return finish(best!.pairs, best!.bye, false);
}
