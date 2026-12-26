import { DraftPlayer, draftTeams } from '../../src/tournament/draft';
import { createRng, shuffledWith } from '../../src/tournament/rng';

const agents = (ordinals: Array<number | null>): DraftPlayer[] =>
  ordinals.map((ordinal, index) => ({ id: `p${index + 1}`, ordinal }));

describe('createRng', () => {
  it('is deterministic per seed and stays in [0, 1)', () => {
    const a = createRng(42);
    const b = createRng(42);
    const values = Array.from({ length: 100 }, () => a());
    expect(values).toEqual(Array.from({ length: 100 }, () => b()));
    expect(values.every((v) => v >= 0 && v < 1)).toBe(true);
    expect(createRng(43)()).not.toBe(values[0]);
    expect(shuffledWith([1, 2, 3, 4, 5], createRng(1)).sort()).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('draftTeams', () => {
  it('balances all drafted teams, not just two', () => {
    // 10+3, 9+4, 8+5, 7+6: four teams of 13.
    const result = draftTeams({
      premadeTeams: [],
      freeAgents: agents([10, 9, 8, 7, 6, 5, 4, 3]),
      teamSize: 2,
      method: 'fair',
      rng: createRng(1),
    });
    expect(result.teams.map((team) => team.rating)).toEqual([13, 13, 13, 13]);
    expect(result.draftSpread).toBe(0);
    expect(result.leftover).toEqual([]);
  });

  it('improves on the greedy start by swapping', () => {
    // Greedy gives [8, 5, 4] = 17, [7, 6, 5] = 18... the optimum for these is 18 / 17.
    const result = draftTeams({
      premadeTeams: [],
      freeAgents: agents([8, 7, 6, 5, 5, 4]),
      teamSize: 3,
      method: 'fair',
      rng: createRng(3),
    });
    expect(result.draftSpread).toBe(1);
    // 10, 1, 1 | 4, 4, 4 is the only split of these into 12 / 12.
    const hard = draftTeams({
      premadeTeams: [],
      freeAgents: agents([10, 4, 4, 4, 1, 1]),
      teamSize: 3,
      method: 'fair',
      rng: createRng(3),
    });
    expect(hard.draftSpread).toBe(0);
  });

  it('leaves the last free agents over when they do not fill a team', () => {
    const result = draftTeams({
      premadeTeams: [],
      freeAgents: agents([1, 2, 3, 4, 5, 6, 7, 8]),
      teamSize: 3,
      method: 'fair',
      rng: createRng(5),
    });
    expect(result.teams).toHaveLength(2);
    expect(result.leftover).toEqual(['p7', 'p8']);
    expect(result.teams.flatMap((team) => team.players).sort()).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  });

  it('keeps premade teams, uses the default rating for newcomers and seeds by combined rating', () => {
    const result = draftTeams({
      premadeTeams: [
        {
          id: 'pros',
          name: 'Pros',
          players: [
            { id: 'x', ordinal: 20 },
            { id: 'y', ordinal: 15 },
          ],
        },
        { id: 'new', players: [{ id: 'n1' }, { id: 'n2', ordinal: null }] },
      ],
      freeAgents: agents([9, 1, 8, 2]),
      teamSize: 2,
      method: 'fair',
      rng: createRng(7),
      defaultOrdinal: -5,
    });
    expect(result.teams.map((team) => [team.seed, team.id, team.rating])).toEqual([
      [1, 'pros', 35],
      [2, expect.stringMatching(/^draft-/), 10],
      [3, expect.stringMatching(/^draft-/), 10],
      [4, 'new', -10],
    ]);
    expect(result.teams[0]).toMatchObject({ name: 'Pros', players: ['x', 'y'], premade: true });
    expect(result.teams[3].name).toBe('new');
  });

  it('is deterministic for a seed, and the random draft depends on it', () => {
    const input = (seed: number, method: 'fair' | 'random') => ({
      premadeTeams: [],
      freeAgents: agents([5, 3, 8, 1, 9, 2, 7, 4, 6, 0, 3, 3]),
      teamSize: 3,
      method,
      rng: createRng(seed),
    });
    expect(draftTeams(input(11, 'fair'))).toEqual(draftTeams(input(11, 'fair')));
    expect(draftTeams(input(11, 'random'))).toEqual(draftTeams(input(11, 'random')));
    const lineups = new Set(
      [1, 2, 3, 4, 5].map((seed) => JSON.stringify(draftTeams(input(seed, 'random')).teams.map((t) => t.players))),
    );
    expect(lineups.size).toBeGreaterThan(1);
  });

  it('is never less balanced than a random draft and puts every player in exactly one team', () => {
    const rng = createRng(99);
    for (let run = 0; run < 200; run++) {
      const teamSize = 1 + Math.floor(rng() * 4);
      const teamCount = 2 + Math.floor(rng() * 7);
      const freeAgents = agents(Array.from({ length: teamCount * teamSize }, () => Math.round(rng() * 40 - 10)));
      const fair = draftTeams({ premadeTeams: [], freeAgents, teamSize, method: 'fair', rng: createRng(run) });
      const random = draftTeams({ premadeTeams: [], freeAgents, teamSize, method: 'random', rng: createRng(run) });
      expect(fair.draftSpread).toBeLessThanOrEqual(random.draftSpread);
      for (const result of [fair, random]) {
        expect(result.teams.every((team) => team.players.length === teamSize)).toBe(true);
        expect(result.teams.flatMap((team) => team.players).sort()).toEqual(freeAgents.map((p) => p.id).sort());
        expect(result.teams.map((team) => team.seed)).toEqual(result.teams.map((_, index) => index + 1));
        const ratings = result.teams.map((team) => team.rating);
        expect([...ratings].sort((a, b) => b - a)).toEqual(ratings);
      }
    }
  });
});
