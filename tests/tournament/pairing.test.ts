import { pairKey, Pairing, pairSwissRound, roundRobinSchedule, SwissEntry } from '../../src/tournament/pairing';
import { createRng } from '../../src/tournament/rng';

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `T${i + 1}`);
const show = (pairings: Pairing[]): string[] => pairings.map((p) => `${p.teamA}-${p.teamB ?? 'bye'}`);
/** Pairings without sides, each pair sorted, for comparisons that do not depend on the RNG. */
const unordered = (pairings: Pairing[]): string[] =>
  pairings.map((p) => (p.teamB === null ? `${p.teamA}-bye` : [p.teamA, p.teamB].sort().join('-')));
const entries = (points: number[], byes: number[] = []): SwissEntry[] =>
  points.map((p, i) => ({ id: `T${i + 1}`, points: p, byes: byes[i] ?? 0 }));

/** Fewest rematches over all complete pairings of the given teams, by brute force. */
function fewestRematches(teams: string[], played: Set<string>): number {
  if (teams.length === 0) return 0;
  const [first, ...rest] = teams;
  let best = Infinity;
  for (const other of rest) {
    const cost = played.has(pairKey(first, other)) ? 1 : 0;
    best = Math.min(
      best,
      cost +
        fewestRematches(
          rest.filter((t) => t !== other),
          played,
        ),
    );
  }
  return best;
}

describe('roundRobinSchedule', () => {
  it('pairs 4 teams by seed with the circle method', () => {
    expect(roundRobinSchedule(ids(4)).map(show)).toEqual([
      ['T1-T4', 'T2-T3'],
      ['T3-T1', 'T4-T2'],
      ['T1-T2', 'T3-T4'],
    ]);
  });

  it('gives the bye to the lowest seed first, then up the seeding', () => {
    const schedule = roundRobinSchedule(ids(5));
    expect(schedule).toHaveLength(5);
    expect(schedule.map((round) => round.find((p) => p.teamB === null)!.teamA)).toEqual(['T5', 'T4', 'T3', 'T2', 'T1']);
    expect(show(schedule[0])).toEqual(['T1-T4', 'T2-T3', 'T5-bye']);
  });

  it('lets everybody meet everybody exactly once, nobody twice in a round', () => {
    for (let n = 2; n <= 17; n++) {
      const schedule = roundRobinSchedule(ids(n));
      expect(schedule).toHaveLength(n % 2 === 0 ? n - 1 : n);
      const met = new Map<string, number>();
      for (const round of schedule) {
        const seen = round.flatMap((p) => (p.teamB === null ? [p.teamA] : [p.teamA, p.teamB]));
        expect([...seen].sort()).toEqual(ids(n).sort());
        for (const p of round) {
          if (p.teamB !== null) met.set(pairKey(p.teamA, p.teamB), (met.get(pairKey(p.teamA, p.teamB)) ?? 0) + 1);
        }
      }
      expect(met.size).toBe((n * (n - 1)) / 2);
      expect([...met.values()].every((count) => count === 1)).toBe(true);
    }
  });
});

describe('pairSwissRound', () => {
  it('pairs the first round top half against bottom half by seed', () => {
    const result = pairSwissRound({ ranked: entries([0, 0, 0, 0, 0, 0, 0, 0]), played: [], rng: createRng(1) });
    expect(unordered(result.pairings)).toEqual(['T1-T5', 'T2-T6', 'T3-T7', 'T4-T8']);
    expect(result).toMatchObject({ bye: null, rematches: 0 });
  });

  it('pairs within score groups', () => {
    // After round 1: T1..T4 won, T5..T8 lost.
    const result = pairSwissRound({
      ranked: entries([1, 1, 1, 1, 0, 0, 0, 0]),
      played: [
        ['T1', 'T5'],
        ['T2', 'T6'],
        ['T3', 'T7'],
        ['T4', 'T8'],
      ],
      rng: createRng(1),
    });
    expect(unordered(result.pairings)).toEqual(['T1-T3', 'T2-T4', 'T5-T7', 'T6-T8']);
  });

  it('gives the bye to the lowest ranked team that has not had one', () => {
    const first = pairSwissRound({ ranked: entries([0, 0, 0, 0, 0]), played: [], rng: createRng(1) });
    expect(first.bye).toBe('T5');
    expect(unordered(first.pairings)).toEqual(['T1-T3', 'T2-T4', 'T5-bye']);

    const second = pairSwissRound({ ranked: entries([1, 1, 1, 0, 0], [0, 0, 1, 0, 0]), played: [], rng: createRng(1) });
    expect(second.bye).toBe('T5');
    const third = pairSwissRound({ ranked: entries([2, 1, 1, 1, 1], [0, 0, 0, 1, 1]), played: [], rng: createRng(1) });
    expect(third.bye).toBe('T3');
    const again = pairSwissRound({ ranked: entries([2, 2, 1], [1, 1, 1]), played: [], rng: createRng(1) });
    expect(again.bye).toBe('T3');
  });

  it('avoids rematches by backtracking', () => {
    const ranked = entries([0, 0, 0, 0]);
    // The preferred T1-T3 is taken: next choice T1-T2.
    expect(unordered(pairSwissRound({ ranked, played: [['T1', 'T3']], rng: createRng(1) }).pairings)).toEqual([
      'T1-T2',
      'T3-T4',
    ]);
    // T1-T2 would leave the rematch T3-T4: back to T1-T4.
    const result = pairSwissRound({
      ranked,
      played: [
        ['T1', 'T3'],
        ['T3', 'T4'],
      ],
      rng: createRng(1),
    });
    expect(unordered(result.pairings)).toEqual(['T1-T4', 'T2-T3']);
    expect(result.rematches).toBe(0);
  });

  it('gives the bye to somebody else rather than force a rematch', () => {
    // T1-T2 met. With the bye for T3 only T1-T2 is left, so the bye moves up.
    const result = pairSwissRound({ ranked: entries([1, 1, 0]), played: [['T1', 'T2']], rng: createRng(1) });
    expect(result.rematches).toBe(0);
    expect(unordered(result.pairings)).toEqual(['T1-T3', 'T2-bye']);
  });

  it('allows rematches only when there is no other pairing', () => {
    const everybodyMet: Array<[string, string]> = [
      ['T1', 'T2'],
      ['T1', 'T3'],
      ['T1', 'T4'],
      ['T2', 'T3'],
      ['T2', 'T4'],
      ['T3', 'T4'],
    ];
    const result = pairSwissRound({ ranked: entries([3, 2, 1, 0]), played: everybodyMet, rng: createRng(1) });
    expect(result.rematches).toBe(2);
    expect(result.pairings).toHaveLength(2);
  });

  it('only uses the RNG for the sides', () => {
    const input = { ranked: entries([2, 1, 1, 1, 1, 0]), played: [['T1', 'T2']] as Array<[string, string]> };
    const a = pairSwissRound({ ...input, rng: createRng(1) });
    const b = pairSwissRound({ ...input, rng: createRng(1) });
    expect(a).toEqual(b);
    const sides = new Set<string>();
    for (let seed = 0; seed < 20; seed++) {
      const result = pairSwissRound({ ...input, rng: createRng(seed) });
      expect(unordered(result.pairings)).toEqual(unordered(a.pairings));
      sides.add(show(result.pairings).join());
    }
    expect(sides.size).toBeGreaterThan(1);
  });

  it('never has more rematches than necessary (brute force, random histories)', () => {
    const rng = createRng(2024);
    for (let run = 0; run < 300; run++) {
      const n = 2 + Math.floor(rng() * 9);
      const teams = ids(n);
      const played: Array<[string, string]> = [];
      const density = rng();
      for (let i = 0; i < n; i++)
        for (let j = i + 1; j < n; j++) if (rng() < density) played.push([teams[i], teams[j]]);
      const points = teams.map(() => Math.floor(rng() * 4)).sort((a, b) => b - a);
      const byes = teams.map(() => (rng() < 0.3 ? 1 : 0));
      const ranked = teams.map((id, i) => ({ id, points: points[i], byes: byes[i] }));
      const result = pairSwissRound({ ranked, played, rng });

      const seen = result.pairings.flatMap((p) => (p.teamB === null ? [p.teamA] : [p.teamA, p.teamB]));
      expect([...seen].sort()).toEqual([...teams].sort());

      const playedSet = new Set(played.map(([a, b]) => pairKey(a, b)));
      let optimum: number;
      if (n % 2 === 0) {
        expect(result.bye).toBeNull();
        optimum = fewestRematches(teams, playedSet);
      } else {
        const fewestByes = Math.min(...byes);
        const allowed = ranked.filter((entry) => entry.byes === fewestByes).map((entry) => entry.id);
        expect(allowed).toContain(result.bye);
        optimum = Math.min(
          ...allowed.map((bye) =>
            fewestRematches(
              teams.filter((t) => t !== bye),
              playedSet,
            ),
          ),
        );
      }
      expect(result.rematches).toBe(optimum);
      expect(result.exact).toBe(true);
    }
  });
});

describe('pairSwissRound in fields where the search is hard', () => {
  /**
   * Two groups; every team has met every team of the other group and nobody of its own. With two odd groups no
   * pairing without a rematch exists, and a search by trial and error has to rule all of them out.
   */
  const twoGroups = (x: number, y: number) => {
    const ranked: SwissEntry[] = Array.from({ length: x + y }, (_, index) => {
      const inX = index < 2 * Math.min(x, y) ? index % 2 === 0 : x > y;
      return { id: `${inX ? 'X' : 'Y'}${index}`, points: 0, byes: 0 };
    });
    const played: Array<[string, string]> = [];
    for (const a of ranked) {
      for (const b of ranked) if (a.id[0] === 'X' && b.id[0] === 'Y') played.push([a.id, b.id]);
    }
    return { ranked, played };
  };
  const expectComplete = (pairings: Pairing[], ranked: SwissEntry[]): void => {
    const seen = pairings.flatMap((p) => (p.teamB === null ? [p.teamA] : [p.teamA, p.teamB]));
    expect([...seen].sort()).toEqual(ranked.map((entry) => entry.id).sort());
  };
  /** Fewest rematches by dynamic programming over subsets: fine up to 22 teams. */
  const optimum = (teams: string[], played: Set<string>): number => {
    const memo = new Int8Array(1 << teams.length).fill(-1);
    const go = (mask: number): number => {
      if (mask === 0) return 0;
      if (memo[mask] >= 0) return memo[mask];
      let i = 0;
      while (!(mask & (1 << i))) i++;
      let best = 127;
      for (let j = i + 1; j < teams.length && best > 0; j++) {
        if (!(mask & (1 << j))) continue;
        const cost = played.has(pairKey(teams[i], teams[j])) ? 1 : 0;
        best = Math.min(best, cost + go(mask & ~(1 << i) & ~(1 << j)));
      }
      memo[mask] = best;
      return best;
    };
    return go((1 << teams.length) - 1);
  };

  it('is exact up to 20 teams even when no pairing without a rematch exists', () => {
    for (const [x, y] of [
      [3, 3],
      [5, 9],
      [7, 9],
      [9, 9],
      [9, 11],
      [3, 17],
    ]) {
      const { ranked, played } = twoGroups(x, y);
      const result = pairSwissRound({ ranked, played, rng: createRng(1) });
      expect(result).toMatchObject({ rematches: 1, exact: true, bye: null });
      expectComplete(result.pairings, ranked);
    }
    // 19 teams: whoever gets the bye, one group stays odd... unless the bye comes out of the odd group.
    const odd = twoGroups(9, 10);
    const result = pairSwissRound({ ranked: odd.ranked, played: odd.played, rng: createRng(1) });
    expect(result).toMatchObject({ rematches: 0, exact: true });
    expect(result.bye![0]).toBe('X');
  });

  it('falls back to a matching when the search runs out of its budget: 62 teams, two odd groups', () => {
    for (const [x, y] of [
      [13, 13],
      [31, 31],
      [29, 35],
    ]) {
      const { ranked, played } = twoGroups(x, y);
      const result = pairSwissRound({ ranked, played, rng: createRng(1) });
      expect(result).toMatchObject({ rematches: 1, exact: false, bye: null });
      expectComplete(result.pairings, ranked);
      expect(pairSwissRound({ ranked, played, rng: createRng(1) })).toEqual(result);
    }
    // 63 teams: 31 candidates for the bye would make it possible without a rematch.
    const odd = twoGroups(31, 32);
    const result = pairSwissRound({ ranked: odd.ranked, played: odd.played, rng: createRng(1) });
    expect(result.rematches).toBe(0);
    expectComplete(result.pairings, odd.ranked);
  });

  it('has the fewest rematches possible in the fallback too (brute force, random histories of 21 and 22 teams)', () => {
    const rng = createRng(77);
    let withRematch = 0;
    for (let run = 0; run < 24; run++) {
      const n = 21 + (run % 2);
      const teams = ids(n);
      const played: Array<[string, string]> = [];
      const density = 0.75 + rng() * 0.25;
      for (let i = 0; i < n; i++)
        for (let j = i + 1; j < n; j++) if (rng() < density) played.push([teams[i], teams[j]]);
      const points = teams.map(() => Math.floor(rng() * 4)).sort((a, b) => b - a);
      // Three teams have not had a bye yet.
      const ranked = teams.map((id, i) => ({ id, points: points[i], byes: i % 7 === 3 ? 0 : 1 }));
      const result = pairSwissRound({ ranked, played, rng, nodeBudget: 0 });
      expect(result.exact).toBe(false);
      expectComplete(result.pairings, ranked);
      const playedSet = new Set(played.map(([a, b]) => pairKey(a, b)));
      const actual = result.pairings.filter((p) => p.teamB !== null && playedSet.has(pairKey(p.teamA, p.teamB))).length;
      expect(result.rematches).toBe(actual);
      const allowed = n % 2 === 0 ? [null] : ranked.filter((entry) => entry.byes === 0).map((entry) => entry.id);
      if (n % 2 === 1) expect(allowed).toContain(result.bye);
      const best = Math.min(
        ...allowed.map((bye) =>
          optimum(
            teams.filter((id) => id !== bye),
            playedSet,
          ),
        ),
      );
      expect(result.rematches).toBe(best);
      if (best > 0) withRematch++;
    }
    expect(withRematch).toBeGreaterThan(5);
  });

  it('pairs a large field in the usual order when there is nothing to avoid, with or without the search', () => {
    const ranked: SwissEntry[] = ids(64).map((id) => ({ id, points: 0, byes: 0 }));
    const searched = pairSwissRound({ ranked, played: [], rng: createRng(3) });
    const greedy = pairSwissRound({ ranked, played: [], rng: createRng(3), nodeBudget: 0 });
    expect(searched.exact).toBe(true);
    expect(greedy.exact).toBe(false);
    expect(unordered(searched.pairings).slice(0, 3)).toEqual(['T1-T33', 'T2-T34', 'T3-T35']);
    expect(unordered(greedy.pairings)).toEqual(unordered(searched.pairings));
    // An unlimited budget finishes where the default one does.
    expect(pairSwissRound({ ranked, played: [], rng: createRng(3), nodeBudget: Infinity })).toEqual(searched);
  });
});
