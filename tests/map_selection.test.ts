import {
  BanState,
  DEFAULT_MAP_SELECTION_CONFIG,
  MAX_MAP_SELECTION_POOL,
  Rng,
  VoteState,
  applyBan,
  applyBanTimeout,
  banTurn,
  bansNeeded,
  castMapVote,
  createBanState,
  createVoteState,
  decidedByBans,
  drawMapFromVotes,
  everyoneVoted,
  firstBanTeam,
  normalizeMapPool,
  remainingMaps,
  resolveMapSelectionConfig,
  tallyMapVotes,
  trimMapPool,
} from '../src/services/map_selection';

const AT = new Date('2026-01-10T12:00:00.000Z');

/** A reproducible random source (mulberry32). */
function seeded(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A source that returns the given numbers in turn (and then keeps returning the last one). */
function scripted(...values: number[]): Rng {
  let next = 0;
  return () => values[Math.min(next++, values.length - 1)];
}

const pool = (size: number) => Array.from({ length: size }, (_, i) => `map${i + 1}`);

/** The team in turn bans the first remaining map, until the map is decided. Returns the teams in ban order. */
function banToTheEnd(start: BanState): { state: BanState; order: Array<1 | 2> } {
  let state = start;
  const order: Array<1 | 2> = [];
  for (let turn = banTurn(state); turn !== null; turn = banTurn(state)) {
    const result = applyBan(state, { team: turn, map: remainingMaps(state)[0], by: `player-of-${turn}`, at: AT });
    if (!result.ok) throw new Error(result.error);
    state = result.state;
    order.push(turn);
  }
  return { state, order };
}

function vote(state: VoteState, votes: Array<[string, string]>): VoteState {
  let current = state;
  for (const [player, map] of votes) {
    const result = castMapVote(current, player, map);
    if (!result.ok) throw new Error(result.error);
    current = result.state;
  }
  return current;
}

describe('resolveMapSelectionConfig', () => {
  it('defaults to random selection, 30 s per ban, a 45 s vote, five maps, a random first ban and a weighted draw', () => {
    expect(DEFAULT_MAP_SELECTION_CONFIG).toEqual({
      mode: 'random',
      turnTimeoutMs: 30_000,
      voteWindowMs: 45_000,
      poolSize: 5,
      firstBan: 'random',
      voteResolution: 'weighted',
    });
    expect(resolveMapSelectionConfig()).toEqual(DEFAULT_MAP_SELECTION_CONFIG);
    expect(resolveMapSelectionConfig(null)).toEqual(DEFAULT_MAP_SELECTION_CONFIG);
  });

  it('merges what is given over the defaults; an explicit undefined does not shadow a default', () => {
    expect(resolveMapSelectionConfig({ mode: 'ban', poolSize: 7, turnTimeoutMs: undefined })).toEqual({
      ...DEFAULT_MAP_SELECTION_CONFIG,
      mode: 'ban',
      poolSize: 7,
    });
  });

  it('returns a copy: changing it does not change the defaults', () => {
    const config = resolveMapSelectionConfig();
    config.mode = 'vote';

    expect(DEFAULT_MAP_SELECTION_CONFIG.mode).toBe('random');
    expect(Object.isFrozen(DEFAULT_MAP_SELECTION_CONFIG)).toBe(true);
  });

  it.each([
    [{ mode: 'pick' }, /mode must be one of random, ban, vote/],
    [{ firstBan: 'red' }, /firstBan must be one of/],
    [{ voteResolution: 'majority' }, /voteResolution must be one of/],
    [{ turnTimeoutMs: 0 }, /turnTimeoutMs must be between 1 and/],
    [{ turnTimeoutMs: Number.NaN }, /turnTimeoutMs/],
    [{ turnTimeoutMs: '30' }, /turnTimeoutMs/],
    [{ voteWindowMs: 2 ** 31 }, /voteWindowMs must be between 1 and/],
    [{ voteWindowMs: -5 }, /voteWindowMs/],
    [{ poolSize: 0 }, /poolSize must be a whole number between 1 and 20/],
    [{ poolSize: 2.5 }, /poolSize/],
    [{ poolSize: MAX_MAP_SELECTION_POOL + 1 }, /poolSize/],
    [{ pool: ['a'] }, /unknown option pool/],
    ['ban', /must be an object/],
    [['ban'], /must be an object/],
  ])('rejects %j', (overrides, message) => {
    expect(() => resolveMapSelectionConfig(overrides as any)).toThrow(message);
  });

  it('accepts the largest pool that fits on one message: 20 maps', () => {
    expect(MAX_MAP_SELECTION_POOL).toBe(20);
    expect(resolveMapSelectionConfig({ poolSize: 20 }).poolSize).toBe(20);
  });
});

describe('normalizeMapPool', () => {
  it('drops repeats and empty names and keeps the order', () => {
    expect(normalizeMapPool(['b', 'a', 'b', '', 'c', 'a'])).toEqual(['b', 'a', 'c']);
  });
});

describe('trimMapPool', () => {
  it('leaves a pool that is small enough alone, in its order', () => {
    expect(trimMapPool(pool(5), 5, [], seeded(1))).toEqual(pool(5));
    expect(trimMapPool(pool(3), 5, ['map1', 'map2', 'map3'], seeded(1))).toEqual(pool(3));
  });

  it('does not use the random source when nothing has to be cut', () => {
    const rng = jest.fn(() => 0.5);

    trimMapPool(pool(5), 5, [], rng);

    expect(rng).not.toHaveBeenCalled();
  });

  it('cuts a larger pool down to the size, keeping the order of the original pool', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const trimmed = trimMapPool(pool(9), 5, [], seeded(seed));

      expect(trimmed).toHaveLength(5);
      expect(new Set(trimmed).size).toBe(5);
      expect(trimmed).toEqual(pool(9).filter((map) => trimmed.includes(map)));
    }
  });

  it('picks at random: over many seeds every map is kept sometimes and left out sometimes', () => {
    const kept = new Map<string, number>();
    for (let seed = 1; seed <= 400; seed++) {
      for (const map of trimMapPool(pool(8), 4, [], seeded(seed))) kept.set(map, (kept.get(map) ?? 0) + 1);
    }

    // Each map is kept half of the time: 200 of 400, give or take.
    for (const map of pool(8)) {
      expect(kept.get(map)).toBeGreaterThan(150);
      expect(kept.get(map)).toBeLessThan(250);
    }
  });

  it('keeps the maps that were not played recently when there are enough of them', () => {
    const recent = ['map1', 'map2', 'map3'];
    for (let seed = 1; seed <= 50; seed++) {
      const trimmed = trimMapPool(pool(8), 5, recent, seeded(seed));

      expect(trimmed).toEqual(['map4', 'map5', 'map6', 'map7', 'map8']);
    }
  });

  it('fills up with recently played maps only when the others do not suffice', () => {
    const recent = ['map1', 'map2', 'map3', 'map4', 'map5'];
    for (let seed = 1; seed <= 50; seed++) {
      const trimmed = trimMapPool(pool(7), 4, recent, seeded(seed));

      expect(trimmed).toHaveLength(4);
      expect(trimmed).toEqual(expect.arrayContaining(['map6', 'map7']));
    }
  });

  it('still returns a full pool when every map was played recently', () => {
    expect(trimMapPool(pool(6), 3, pool(6), seeded(3))).toHaveLength(3);
  });

  it('never keeps more than 20 maps, whatever size is asked for', () => {
    expect(trimMapPool(pool(30), 25, [], seeded(1))).toHaveLength(20);
    expect(trimMapPool(pool(30), Number.POSITIVE_INFINITY, [], seeded(1))).toHaveLength(20);
  });

  it('keeps at least one map', () => {
    expect(trimMapPool(pool(4), 0, [], seeded(1))).toHaveLength(1);
    expect(trimMapPool(pool(4), 1, [], seeded(1))).toHaveLength(1);
  });

  it('counts a repeated map once', () => {
    expect(trimMapPool(['a', 'a', 'b', 'b', 'c'], 3, [], seeded(1))).toEqual(['a', 'b', 'c']);
  });

  it('returns an empty pool for an empty pool', () => {
    expect(trimMapPool([], 5, [], seeded(1))).toEqual([]);
  });
});

describe('firstBanTeam', () => {
  it('takes the configured team', () => {
    const rng = jest.fn(() => 0.9);

    expect(firstBanTeam('team1', rng)).toBe(1);
    expect(firstBanTeam('team2', rng)).toBe(2);
    expect(rng).not.toHaveBeenCalled();
  });

  it('takes the lower rated team when the caller knows it', () => {
    expect(firstBanTeam('lowerRated', scripted(0), 2)).toBe(2);
    expect(firstBanTeam('lowerRated', scripted(0.9), 1)).toBe(1);
  });

  it('falls back to a random team when the lower rated team is not known', () => {
    expect(firstBanTeam('lowerRated', scripted(0.1))).toBe(1);
    expect(firstBanTeam('lowerRated', scripted(0.9), null)).toBe(2);
    expect(firstBanTeam('lowerRated', scripted(0.9), 3 as any)).toBe(2);
  });

  it('picks either team with the same probability for "random"', () => {
    const rng = seeded(7);
    let team1 = 0;
    for (let i = 0; i < 2000; i++) if (firstBanTeam('random', rng) === 1) team1++;

    expect(team1).toBeGreaterThan(900);
    expect(team1).toBeLessThan(1100);
    // The lower rated team is of no interest to the other settings.
    expect(firstBanTeam('random', scripted(0.1), 2)).toBe(1);
  });
});

describe('ban turns', () => {
  it('starts with the first team and nothing banned', () => {
    const state = createBanState(pool(5), 2);

    expect(banTurn(state)).toBe(2);
    expect(remainingMaps(state)).toEqual(pool(5));
    expect(decidedByBans(state)).toBeNull();
    expect(state.bans).toEqual([]);
  });

  // [maps, first team, the teams in ban order]
  it.each<[number, 1 | 2, Array<1 | 2>]>([
    [2, 1, [1]],
    [3, 1, [1, 2]],
    [3, 2, [2, 1]],
    [4, 1, [1, 2, 1]],
    [5, 1, [1, 2, 1, 2]],
    [5, 2, [2, 1, 2, 1]],
    [6, 2, [2, 1, 2, 1, 2]],
    [7, 1, [1, 2, 1, 2, 1, 2]],
    [20, 1, Array.from({ length: 19 }, (_, i) => (i % 2 === 0 ? 1 : 2))],
  ])('with %i maps and team %i first, the teams alternate until one map is left', (maps, first, expected) => {
    const { state, order } = banToTheEnd(createBanState(pool(maps), first));

    expect(order).toEqual(expected);
    expect(order).toHaveLength(bansNeeded(maps));
    expect(remainingMaps(state)).toHaveLength(1);
    expect(decidedByBans(state)).toBe(`map${maps}`);
    expect(banTurn(state)).toBeNull();
  });

  it('gives the first team one more ban with an even number of maps, and the same number with an odd one', () => {
    const count = (order: Array<1 | 2>, team: 1 | 2) => order.filter((entry) => entry === team).length;
    const even = banToTheEnd(createBanState(pool(6), 2)).order;
    const odd = banToTheEnd(createBanState(pool(7), 2)).order;

    expect([count(even, 2), count(even, 1)]).toEqual([3, 2]);
    expect([count(odd, 2), count(odd, 1)]).toEqual([3, 3]);
  });

  it('records who banned what for which team, in order, and leaves the previous state untouched', () => {
    const start = createBanState(pool(3), 1);

    const first = applyBan(start, { team: 1, map: 'map2', by: 'alice', at: AT });
    if (!first.ok) throw new Error(first.error);

    expect(first.ban).toEqual({ map: 'map2', team: 1, by: 'alice', at: AT, auto: false });
    expect(first.state.bans).toEqual([first.ban]);
    expect(remainingMaps(first.state)).toEqual(['map1', 'map3']);
    expect(banTurn(first.state)).toBe(2);
    expect(start.bans).toEqual([]);
    expect(remainingMaps(start)).toEqual(pool(3));
  });

  it('refuses a ban by the team whose turn it is not', () => {
    const state = createBanState(pool(3), 1);

    expect(applyBan(state, { team: 2, map: 'map1', by: 'carol', at: AT })).toEqual({
      ok: false,
      error: 'not_your_turn',
    });
  });

  it('refuses the same team banning twice in a row', () => {
    const first = applyBan(createBanState(pool(5), 1), { team: 1, map: 'map1', by: 'alice', at: AT });
    if (!first.ok) throw new Error(first.error);

    expect(applyBan(first.state, { team: 1, map: 'map2', by: 'bob', at: AT })).toEqual({
      ok: false,
      error: 'not_your_turn',
    });
  });

  it('refuses a map that is already banned and a map that is not in the pool', () => {
    const first = applyBan(createBanState(pool(5), 1), { team: 1, map: 'map1', by: 'alice', at: AT });
    if (!first.ok) throw new Error(first.error);

    expect(applyBan(first.state, { team: 2, map: 'map1', by: 'carol', at: AT })).toEqual({
      ok: false,
      error: 'map_unavailable',
    });
    expect(applyBan(first.state, { team: 2, map: 'elsewhere', by: 'carol', at: AT })).toEqual({
      ok: false,
      error: 'map_unavailable',
    });
  });

  it('refuses every ban once one map is left: the last map cannot be banned', () => {
    const { state } = banToTheEnd(createBanState(pool(3), 1));

    for (const team of [1, 2] as const) {
      expect(applyBan(state, { team, map: 'map3', by: 'anyone', at: AT })).toEqual({ ok: false, error: 'decided' });
    }
    expect(decidedByBans(state)).toBe('map3');
  });

  it('a pool of one map is decided from the start: there is no turn and nothing to ban', () => {
    const state = createBanState(['only'], 1);

    expect(decidedByBans(state)).toBe('only');
    expect(banTurn(state)).toBeNull();
    expect(bansNeeded(1)).toBe(0);
    expect(applyBan(state, { team: 1, map: 'only', by: 'alice', at: AT })).toEqual({ ok: false, error: 'decided' });
    expect(applyBanTimeout(state, seeded(1), AT)).toBeNull();
  });

  it('needs at least one map', () => {
    expect(() => createBanState([], 1)).toThrow('Map selection needs at least one map');
    expect(() => createVoteState([''])).toThrow('Map selection needs at least one map');
  });

  it('counts a repeated map of the pool once', () => {
    expect(createBanState(['a', 'b', 'a'], 1).pool).toEqual(['a', 'b']);
  });
});

describe('a ban turn that times out', () => {
  it('bans a random remaining map for the team in turn and passes the turn', () => {
    const state = createBanState(pool(5), 2);

    const result = applyBanTimeout(state, scripted(0.5), AT)!;

    expect(result.ban).toEqual({ map: 'map3', team: 2, by: null, at: AT, auto: true });
    expect(result.state.bans).toEqual([result.ban]);
    expect(remainingMaps(result.state)).toEqual(['map1', 'map2', 'map4', 'map5']);
    expect(banTurn(result.state)).toBe(1);
  });

  it('only ever bans a map that is still there', () => {
    const banned = applyBan(createBanState(pool(4), 1), { team: 1, map: 'map2', by: 'alice', at: AT });
    if (!banned.ok) throw new Error(banned.error);

    for (let seed = 1; seed <= 100; seed++) {
      const result = applyBanTimeout(banned.state, seeded(seed), AT)!;
      expect(['map1', 'map3', 'map4']).toContain(result.ban.map);
      expect(result.ban.team).toBe(2);
    }
  });

  it('picks every remaining map sometimes', () => {
    const state = createBanState(pool(4), 1);
    const rng = seeded(11);
    const picked = new Map<string, number>();
    for (let i = 0; i < 2000; i++) {
      const { map } = applyBanTimeout(state, rng, AT)!.ban;
      picked.set(map, (picked.get(map) ?? 0) + 1);
    }

    for (const map of pool(4)) {
      expect(picked.get(map)).toBeGreaterThan(400);
      expect(picked.get(map)).toBeLessThan(600);
    }
  });

  it('when nobody ever bans, the timeouts alone decide the map after pool size - 1 turns', () => {
    for (const size of [2, 3, 5, 6, 20]) {
      let state = createBanState(pool(size), 1);
      const rng = seeded(size);
      const teams: Array<1 | 2> = [];
      for (let result = applyBanTimeout(state, rng, AT); result; result = applyBanTimeout(state, rng, AT)) {
        state = result.state;
        teams.push(result.ban.team);
      }

      expect(teams).toHaveLength(size - 1);
      expect(teams).toEqual(teams.map((_, i) => (i % 2 === 0 ? 1 : 2)));
      expect(state.bans.every((ban) => ban.auto && ban.by === null)).toBe(true);
      expect(pool(size)).toContain(decidedByBans(state));
    }
  });

  it('mixes with real bans: a timed-out turn counts as that team’s turn', () => {
    let state = createBanState(pool(5), 1);
    state = applyBanTimeout(state, scripted(0), AT)!.state; // team 1 times out: map1
    const second = applyBan(state, { team: 2, map: 'map5', by: 'carol', at: AT });
    if (!second.ok) throw new Error(second.error);
    state = applyBanTimeout(second.state, scripted(0.99), AT)!.state; // team 1 times out again: map4

    expect(state.bans.map((ban) => [ban.team, ban.map, ban.auto])).toEqual([
      [1, 'map1', true],
      [2, 'map5', false],
      [1, 'map4', true],
    ]);
    expect(banTurn(state)).toBe(2);
    expect(remainingMaps(state)).toEqual(['map2', 'map3']);
  });

  it('survives a random source that returns 1 or nonsense', () => {
    const state = createBanState(pool(3), 1);

    expect(applyBanTimeout(state, () => 1, AT)!.ban.map).toBe('map3');
    expect(applyBanTimeout(state, () => Number.NaN, AT)!.ban.map).toBe('map1');
    expect(applyBanTimeout(state, () => -1, AT)!.ban.map).toBe('map1');
  });
});

describe('map votes', () => {
  it('records one vote per player and counts them per map, in pool order', () => {
    const state = vote(createVoteState(pool(3)), [
      ['alice', 'map2'],
      ['bob', 'map2'],
      ['carol', 'map3'],
    ]);

    expect(tallyMapVotes(state)).toEqual([
      { map: 'map1', votes: 0 },
      { map: 'map2', votes: 2 },
      { map: 'map3', votes: 1 },
    ]);
  });

  it('lets a player change their vote: only the last one counts', () => {
    const start = createVoteState(pool(3));
    const first = castMapVote(start, 'alice', 'map1');
    if (!first.ok) throw new Error(first.error);
    const second = castMapVote(first.state, 'alice', 'map3');
    if (!second.ok) throw new Error(second.error);

    expect(first).toMatchObject({ changed: true, previous: null });
    expect(second).toMatchObject({ changed: true, previous: 'map1' });
    expect(second.state.votes).toEqual([{ player: 'alice', map: 'map3' }]);
    expect(tallyMapVotes(second.state).map((entry) => entry.votes)).toEqual([0, 0, 1]);
    // The earlier states are untouched.
    expect(start.votes).toEqual([]);
    expect(first.state.votes).toEqual([{ player: 'alice', map: 'map1' }]);
  });

  it('a repeated vote changes nothing', () => {
    const first = vote(createVoteState(pool(3)), [['alice', 'map1']]);

    const again = castMapVote(first, 'alice', 'map1');

    expect(again).toEqual({ ok: true, state: first, changed: false, previous: 'map1' });
  });

  it('however often a player votes, they hold one vote', () => {
    let state = createVoteState(pool(3));
    for (let i = 0; i < 50; i++) state = vote(state, [['alice', pool(3)[i % 3]]]);

    expect(state.votes).toHaveLength(1);
    expect(tallyMapVotes(state).reduce((sum, entry) => sum + entry.votes, 0)).toBe(1);
  });

  it('refuses a vote for a map that is not in the pool', () => {
    const state = createVoteState(pool(3));

    expect(castMapVote(state, 'alice', 'elsewhere')).toEqual({ ok: false, error: 'map_unavailable' });
  });

  it('knows when everyone has voted', () => {
    const players = ['alice', 'bob'];
    const one = vote(createVoteState(pool(2)), [['alice', 'map1']]);
    const outsider = vote(one, [['eve', 'map1']]);
    const both = vote(one, [['bob', 'map2']]);

    expect(everyoneVoted(createVoteState(pool(2)), players)).toBe(false);
    expect(everyoneVoted(one, players)).toBe(false);
    expect(everyoneVoted(outsider, players)).toBe(false);
    expect(everyoneVoted(both, players)).toBe(true);
    expect(everyoneVoted(both, [])).toBe(false);
  });
});

describe('drawing the map from the votes', () => {
  const draws = (state: VoteState, resolution: 'weighted' | 'plurality', count: number, seed: number) => {
    const rng = seeded(seed);
    const drawn = new Map<string, number>(state.pool.map((map) => [map, 0]));
    for (let i = 0; i < count; i++) {
      const map = drawMapFromVotes(state, resolution, rng);
      drawn.set(map, drawn.get(map)! + 1);
    }
    return drawn;
  };

  describe('weighted', () => {
    it('draws each map with a probability proportional to its votes', () => {
      // 3 : 1 : 0 of four votes.
      const state = vote(createVoteState(pool(3)), [
        ['alice', 'map1'],
        ['bob', 'map1'],
        ['carol', 'map1'],
        ['dave', 'map2'],
      ]);

      const drawn = draws(state, 'weighted', 20_000, 42);

      // Expected 15000 and 5000; the standard deviation is about 61.
      expect(drawn.get('map1')).toBeGreaterThan(14_700);
      expect(drawn.get('map1')).toBeLessThan(15_300);
      expect(drawn.get('map2')).toBeGreaterThan(4_700);
      expect(drawn.get('map2')).toBeLessThan(5_300);
    });

    it('never draws a map nobody voted for', () => {
      const state = vote(createVoteState(pool(5)), [
        ['alice', 'map2'],
        ['bob', 'map4'],
      ]);

      const drawn = draws(state, 'weighted', 5_000, 3);

      expect([drawn.get('map1'), drawn.get('map3'), drawn.get('map5')]).toEqual([0, 0, 0]);
      expect(drawn.get('map2')! + drawn.get('map4')!).toBe(5_000);
      expect(drawn.get('map2')).toBeGreaterThan(2_300);
      expect(drawn.get('map2')).toBeLessThan(2_700);
    });

    it('a single vote decides', () => {
      const state = vote(createVoteState(pool(4)), [['alice', 'map3']]);

      expect(draws(state, 'weighted', 200, 5).get('map3')).toBe(200);
    });

    it('maps the random number onto the lots in pool order', () => {
      // Lots: map1, map1, map3, map3, map3 (map2 has none).
      const state = vote(createVoteState(pool(3)), [
        ['a', 'map3'],
        ['b', 'map1'],
        ['c', 'map3'],
        ['d', 'map1'],
        ['e', 'map3'],
      ]);

      expect(drawMapFromVotes(state, 'weighted', scripted(0))).toBe('map1');
      expect(drawMapFromVotes(state, 'weighted', scripted(0.39))).toBe('map1');
      expect(drawMapFromVotes(state, 'weighted', scripted(0.4))).toBe('map3');
      expect(drawMapFromVotes(state, 'weighted', scripted(0.999))).toBe('map3');
      expect(drawMapFromVotes(state, 'weighted', scripted(1))).toBe('map3');
    });
  });

  describe('plurality', () => {
    it('takes the map with the most votes, whatever the random source says', () => {
      const state = vote(createVoteState(pool(3)), [
        ['alice', 'map2'],
        ['bob', 'map2'],
        ['carol', 'map3'],
      ]);

      expect(draws(state, 'plurality', 500, 9).get('map2')).toBe(500);
    });

    it('breaks a tie at random between the tied maps only', () => {
      const state = vote(createVoteState(pool(4)), [
        ['alice', 'map1'],
        ['bob', 'map1'],
        ['carol', 'map3'],
        ['dave', 'map3'],
        ['erin', 'map4'],
      ]);

      const drawn = draws(state, 'plurality', 10_000, 17);

      expect([drawn.get('map2'), drawn.get('map4')]).toEqual([0, 0]);
      expect(drawn.get('map1')).toBeGreaterThan(4_700);
      expect(drawn.get('map1')).toBeLessThan(5_300);
      expect(drawn.get('map1')! + drawn.get('map3')!).toBe(10_000);
    });

    it('breaks a three-way tie evenly', () => {
      const state = vote(createVoteState(pool(3)), [
        ['alice', 'map1'],
        ['bob', 'map2'],
        ['carol', 'map3'],
      ]);

      const drawn = draws(state, 'plurality', 9_000, 23);

      for (const map of pool(3)) {
        expect(drawn.get(map)).toBeGreaterThan(2_750);
        expect(drawn.get(map)).toBeLessThan(3_250);
      }
    });
  });

  describe.each(['weighted', 'plurality'] as const)('without any vote (%s)', (resolution) => {
    it('draws uniformly from the whole pool', () => {
      const drawn = draws(createVoteState(pool(4)), resolution, 8_000, 31);

      for (const map of pool(4)) {
        expect(drawn.get(map)).toBeGreaterThan(1_800);
        expect(drawn.get(map)).toBeLessThan(2_200);
      }
    });

    it('a pool of one map is that map', () => {
      expect(drawMapFromVotes(createVoteState(['only']), resolution, seeded(1))).toBe('only');
    });
  });

  it('is reproducible: the same seed draws the same maps', () => {
    const state = vote(createVoteState(pool(5)), [
      ['alice', 'map1'],
      ['bob', 'map2'],
      ['carol', 'map5'],
    ]);
    const sequence = (seed: number) => {
      const rng = seeded(seed);
      return Array.from({ length: 30 }, () => drawMapFromVotes(state, 'weighted', rng));
    };

    expect(sequence(99)).toEqual(sequence(99));
    expect(sequence(99)).not.toEqual(sequence(100));
  });
});
