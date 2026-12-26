/**
 * MatchmakingService.processQueue end to end, with the real RatingService and the real random helpers.
 *
 * tests/matchmaking.test.ts mocks RatingService, shuffled and randomElement; here only the database (in-memory
 * fakes), the PlayerService singleton and Math.random are replaced, so player selection, every matchmaking
 * algorithm, the real win prediction and map selection are pinned together.
 *
 * Math.random is pinned to a constant per test, which fixes all random helpers at once:
 *  - HIGH (just below 1): shuffled() keeps the order, randomElement() takes the last element, fair teams are not
 *    swapped.
 *  - 0: shuffled() rotates left by one ([a,b,c,d] -> [b,c,d,a]), randomElement() takes the first element, fair
 *    teams are swapped.
 */
jest.mock('../src/models', () => require('./helpers/rating_fakes').fakeModels);
jest.mock('../src/models/MatchResult', () => ({
  MatchResult: require('./helpers/rating_fakes').fakeModels.MatchResult,
}));
jest.mock('../src/services/players', () => ({
  PlayerService: {
    getInstance: jest.fn(),
  },
}));

import { ordinal } from 'openskill';
import { MatchmakingAlgorithm, MatchmakingService } from '../src/services/matchmaking';
import { PlayerService } from '../src/services/players';
import { RatingService } from '../src/services/rating';
import { IMatch, IQueue, MatchState } from '../src/types';
import { fakeDb, fakeModels, makeMatchResult, seededRandom } from './helpers/rating_fakes';

const GAMEMODE = 'ctf';
const QUEUE = 'ctf-2v2';
const NOW = new Date('2026-06-01T12:00:00.000Z');
const HIGH = 0.999;

const FAIR_ALGORITHMS = [
  MatchmakingAlgorithm.FAIR_TEAMS,
  MatchmakingAlgorithm.FAIR_TOP_2,
  MatchmakingAlgorithm.FAIR_TOP_3,
  MatchmakingAlgorithm.FAIR_TOP_4,
];

function makeQueue(overrides: Partial<IQueue> = {}): IQueue {
  return {
    id: QUEUE,
    gamemodeId: GAMEMODE,
    displayName: 'CTF 2v2',
    mapPool: ['ctf_a', 'ctf_b', 'ctf_c'],
    playerCount: 4,
    matchmakingAlgorithm: MatchmakingAlgorithm.RANDOM_TEAMS,
    players: [],
    ...overrides,
  };
}

/** Give a player a stored rating dated NOW, so that no decay applies when it is read at NOW. */
function seedRating(player: string, mu: number, sigma: number = 3, gamemode: string = GAMEMODE): void {
  const value = { mu, sigma };
  fakeDb.insertRatings([
    {
      player,
      gamemode,
      matchId: `seed-${gamemode}-${player}`,
      date: NOW,
      before: value,
      after: value,
      ordinalBefore: ordinal(value),
      ordinalAfter: ordinal(value),
      ordinalDiff: 0,
    },
  ]);
}

/** Store a completed match of this queue (or another one) for map-history tests. */
function playedMap(players: [string, string], map: string, minutesAgo: number, queueId: string = QUEUE): void {
  fakeDb.addMatchResult({
    ...makeMatchResult({
      matchId: `played-${fakeDb.matchResults.length + 1}`,
      gamemodeId: GAMEMODE,
      completedAt: new Date(NOW.getTime() - minutesAgo * 60 * 1000),
      winningTeam: 1,
      team1: [players[0]],
      team2: [players[1]],
    }),
    queueId,
    map,
  });
}

function sorted(values: string[]): string[] {
  return [...values].sort();
}

/** The two teams as an order-independent pair of sorted member lists. */
function split(match: IMatch): string[][] {
  return [sorted(match.teams.team1), sorted(match.teams.team2)].sort((a, b) => a.join().localeCompare(b.join()));
}

function expectPartition(match: IMatch, players: string[]): void {
  const assigned = [...match.teams.team1, ...match.teams.team2];
  expect(new Set(assigned).size).toBe(assigned.length);
  expect(sorted(assigned)).toEqual(sorted(players));
  expect(sorted(match.players)).toEqual(sorted(players));
}

describe('MatchmakingService.processQueue', () => {
  let service: MatchmakingService;
  let getPlayersInQueue: jest.Mock;
  let random: jest.SpyInstance;

  const queued = (...players: string[]) => getPlayersInQueue.mockReturnValue(players);

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    fakeDb.reset();
    getPlayersInQueue = jest.fn().mockReturnValue([]);
    (PlayerService.getInstance as jest.Mock).mockReturnValue({ getPlayersInQueue });
    random = jest.spyOn(Math, 'random').mockReturnValue(HIGH);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    service = new MatchmakingService(GAMEMODE);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('when a match is created', () => {
    test('returns null and touches nothing while the queue is not full', async () => {
      queued('a', 'b', 'c');

      await expect(service.processQueue(makeQueue({ playerCount: 4 }))).resolves.toBeNull();

      expect(getPlayersInQueue).toHaveBeenCalledWith(QUEUE);
      expect(fakeDb.ops).toEqual([]);
    });

    test('returns null for an empty queue', async () => {
      await expect(service.processQueue(makeQueue({ playerCount: 2 }))).resolves.toBeNull();
    });

    test('reads the players from PlayerService, not from queue.players', async () => {
      queued('a', 'b');

      const match = await service.processQueue(makeQueue({ playerCount: 2, players: ['x', 'y', 'z'] }));

      expect(sorted(match!.players)).toEqual(['a', 'b']);
    });

    test('creates a match from exactly enough players', async () => {
      queued('a', 'b', 'c', 'd');

      const match = await service.processQueue(makeQueue({ playerCount: 4 }));

      expect(match).not.toBeNull();
      expectPartition(match!, ['a', 'b', 'c', 'd']);
    });

    test('the match is a fresh, undecided match of this queue', async () => {
      queued('a', 'b', 'c', 'd');
      const queue = makeQueue({ playerCount: 4 });

      const match = (await service.processQueue(queue))!;

      expect(match).toEqual({
        id: expect.any(String),
        queueId: QUEUE,
        gamemodeId: GAMEMODE,
        players: expect.any(Array),
        teams: { team1: expect.any(Array), team2: expect.any(Array) },
        map: expect.any(String),
        state: MatchState.INITIAL,
        discordChannelId: null,
        discordVoiceChannel1Id: null,
        discordVoiceChannel2Id: null,
        readyPlayers: [],
        votes: { team1: [], team2: [], cancel: [] },
        createdAt: NOW,
        startedAt: null,
        updatedAt: NOW,
      });
      expect(match.id).not.toHaveLength(0);
      expect(queue.mapPool).toContain(match.map);
      expect(match.teams.team1).toHaveLength(2);
      expect(match.teams.team2).toHaveLength(2);
      expectPartition(match, ['a', 'b', 'c', 'd']);
    });

    test('every match gets its own id', async () => {
      queued('a', 'b');
      const queue = makeQueue({ playerCount: 2 });

      const ids = new Set<string>();
      for (let i = 0; i < 20; i++) {
        ids.add((await service.processQueue(queue))!.id);
      }

      expect(ids.size).toBe(20);
    });

    test('is a pure computation: it changes neither the queue nor the list of queued players', async () => {
      const players = ['a', 'b', 'c', 'd', 'e'];
      queued(...players);
      const queue = makeQueue({ playerCount: 4 });
      const before = structuredClone(queue);
      random.mockReturnValue(0);

      await service.processQueue(queue);

      expect(players).toEqual(['a', 'b', 'c', 'd', 'e']);
      expect(queue).toEqual(before);
    });
  });

  describe('player selection with more players than needed', () => {
    const waiting = ['p1', 'p2', 'p3', 'p4', 'p5'];

    test('takes the players at the head of the queue, whatever the random draw', async () => {
      queued(...waiting);
      const queue = makeQueue({ playerCount: 2 });

      // HIGH: the shuffle of the selected players is the identity.
      expect((await service.processQueue(queue))!.players).toEqual(['p1', 'p2']);

      // 0: the shuffle rotates the two selected players; the selection itself does not depend on it.
      random.mockReturnValue(0);
      expect((await service.processQueue(queue))!.players).toEqual(['p2', 'p1']);
    });

    test('never selects a player twice and never more than playerCount', async () => {
      queued(...waiting);
      const next = seededRandom(11);
      random.mockImplementation(() => next());

      for (let i = 0; i < 50; i++) {
        const match = (await service.processQueue(makeQueue({ playerCount: 4 })))!;
        expect(match.players).toHaveLength(4);
        expect(new Set(match.players).size).toBe(4);
        match.players.forEach((player) => expect(waiting).toContain(player));
        expectPartition(match, match.players);
      }
    });

    // First come, first served: the list PlayerService gives is in the order of joining.
    test('the players who have waited longest are always selected, the others never', async () => {
      queued(...waiting);
      const next = seededRandom(5);
      random.mockImplementation(() => next());

      const timesSelected = new Map<string, number>(waiting.map((player) => [player, 0]));
      const runs = 200;
      for (let i = 0; i < runs; i++) {
        const match = (await service.processQueue(makeQueue({ playerCount: 2 })))!;
        match.players.forEach((player) => timesSelected.set(player, timesSelected.get(player)! + 1));
      }

      expect(Object.fromEntries(timesSelected)).toEqual({ p1: runs, p2: runs, p3: 0, p4: 0, p5: 0 });
    });

    test('the order of joining decides who plays, not who plays with whom: the selected players are shuffled', async () => {
      queued(...waiting);
      const next = seededRandom(5);
      random.mockImplementation(() => next());

      const firstTeams = new Set<string>();
      const orders = new Set<string>();
      for (let i = 0; i < 100; i++) {
        const match = (await service.processQueue(makeQueue({ playerCount: 4 })))!;
        expect([...match.players].sort()).toEqual(['p1', 'p2', 'p3', 'p4']);
        orders.add(match.players.join());
        firstTeams.add([...match.teams.team1].sort().join());
      }

      // All six ways to pick p1's side of a 2v2 come up, and many orders of the match's player list.
      expect(firstTeams.size).toBe(6);
      expect(orders.size).toBeGreaterThan(12);
    });

    test('only the selected players have their rating read for fair teams', async () => {
      queued(...waiting);

      const match = (await service.processQueue(
        makeQueue({ playerCount: 4, matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS }),
      ))!;

      expect(match.players).toEqual(['p1', 'p2', 'p3', 'p4']);
      expect(fakeDb.ops.filter((op) => op === 'Rating.findOne')).toHaveLength(4);
      expectPartition(match, ['p1', 'p2', 'p3', 'p4']);
    });
  });

  describe('random teams', () => {
    test('splits a shuffle of the selected players in half', async () => {
      queued('a', 'b', 'c', 'd');
      const queue = makeQueue({ playerCount: 4 });

      expect((await service.processQueue(queue))!.teams).toEqual({ team1: ['a', 'b'], team2: ['c', 'd'] });

      // 0: rotated once when the selected players are shuffled and once more for the teams.
      random.mockReturnValue(0);
      expect((await service.processQueue(queue))!.teams).toEqual({ team1: ['c', 'd'], team2: ['a', 'b'] });
    });

    test('does not read any rating', async () => {
      queued('a', 'b', 'c', 'd');

      await service.processQueue(makeQueue({ playerCount: 4 }));

      expect(fakeDb.ops.filter((op) => op.startsWith('Rating.'))).toEqual([]);
    });

    test.each([
      [1, 1, 0],
      [2, 1, 1],
      [3, 2, 1],
      [5, 3, 2],
      [8, 4, 4],
    ])('%i players are split %i against %i, the extra player going to team 1', async (count, size1, size2) => {
      const players = Array.from({ length: count }, (_, i) => `p${i + 1}`);
      queued(...players);
      const next = seededRandom(count);
      random.mockImplementation(() => next());

      const match = (await service.processQueue(makeQueue({ playerCount: count })))!;

      expect(match.teams.team1).toHaveLength(size1);
      expect(match.teams.team2).toHaveLength(size2);
      expectPartition(match, players);
    });
  });

  describe('unknown algorithm', () => {
    test.each(['', 'does not exist', 'FAIR_TEAMS', 'Fair Teams'])('"%s" falls back to random teams', async (name) => {
      queued('a', 'b', 'c', 'd');
      seedRating('a', 40);

      const match = (await service.processQueue(makeQueue({ playerCount: 4, matchmakingAlgorithm: name })))!;

      expect(match.teams).toEqual({ team1: ['a', 'b'], team2: ['c', 'd'] });
      expect(fakeDb.ops.filter((op) => op.startsWith('Rating.'))).toEqual([]);
    });
  });

  describe('fair teams', () => {
    // Equal sigma, so the win probability depends on the difference of the summed mu only:
    //   a+d = 40 vs b+c = 40  -> even            (fairest)
    //   a+c = 48 vs b+d = 32  -> 16 apart        (second)
    //   a+b = 52 vs c+d = 28  -> 24 apart        (third and last: 4 players have 3 distinct splits)
    const FAIREST = [
      ['a', 'd'],
      ['b', 'c'],
    ];
    const SECOND = [
      ['a', 'c'],
      ['b', 'd'],
    ];
    const THIRD = [
      ['a', 'b'],
      ['c', 'd'],
    ];

    beforeEach(() => {
      queued('a', 'b', 'c', 'd');
      seedRating('a', 30);
      seedRating('b', 22);
      seedRating('c', 18);
      seedRating('d', 10);
    });

    const fairQueue = (algorithm: MatchmakingAlgorithm) =>
      makeQueue({ playerCount: 4, matchmakingAlgorithm: algorithm });

    test('FAIR_TEAMS always takes the split with the smallest difference in win probability', async () => {
      const next = seededRandom(3);
      random.mockImplementation(() => next());

      for (let i = 0; i < 40; i++) {
        const match = (await service.processQueue(fairQueue(MatchmakingAlgorithm.FAIR_TEAMS)))!;
        expect(split(match)).toEqual(FAIREST);
      }
    });

    test('the best-ranked split is what every fair variant picks when the random draw is lowest', async () => {
      random.mockReturnValue(0);

      for (const algorithm of FAIR_ALGORITHMS) {
        expect(split((await service.processQueue(fairQueue(algorithm)))!)).toEqual(FAIREST);
      }
    });

    test.each([
      [MatchmakingAlgorithm.FAIR_TEAMS, FAIREST],
      [MatchmakingAlgorithm.FAIR_TOP_2, SECOND],
      [MatchmakingAlgorithm.FAIR_TOP_3, THIRD],
      // Only three splits exist, so "top 4" is capped at the third.
      [MatchmakingAlgorithm.FAIR_TOP_4, THIRD],
    ])('"%s" reaches down to its n-th fairest split when the random draw is highest', async (algorithm, expected) => {
      random.mockReturnValue(HIGH);

      expect(split((await service.processQueue(fairQueue(algorithm)))!)).toEqual(expected);
    });

    test.each([
      [MatchmakingAlgorithm.FAIR_TOP_2, [FAIREST, SECOND]],
      [MatchmakingAlgorithm.FAIR_TOP_3, [FAIREST, SECOND, THIRD]],
      [MatchmakingAlgorithm.FAIR_TOP_4, [FAIREST, SECOND, THIRD]],
    ])('"%s" draws from exactly its n fairest splits', async (algorithm, allowed) => {
      const next = seededRandom(17);
      random.mockImplementation(() => next());

      const seen = new Set<string>();
      for (let i = 0; i < 120; i++) {
        seen.add(JSON.stringify(split((await service.processQueue(fairQueue(algorithm)))!)));
      }

      expect([...seen].sort()).toEqual(allowed.map((s) => JSON.stringify(s)).sort());
    });

    test('which side becomes team 1 is random', async () => {
      // HIGH: not swapped, the team of the first selected player (a) is team 1.
      random.mockReturnValue(HIGH);
      expect((await service.processQueue(fairQueue(MatchmakingAlgorithm.FAIR_TEAMS)))!.teams).toEqual({
        team1: ['a', 'd'],
        team2: ['b', 'c'],
      });

      // 0: selection order is b,c,d,a; the team of the first selected player (b) is swapped to team 2.
      random.mockReturnValue(0);
      expect((await service.processQueue(fairQueue(MatchmakingAlgorithm.FAIR_TEAMS)))!.teams).toEqual({
        team1: ['d', 'a'],
        team2: ['b', 'c'],
      });
    });

    test('evaluates each distinct split once (first player fixed, so mirrored splits are skipped)', async () => {
      const predictWin = jest.spyOn(RatingService.prototype, 'predictWin');

      await service.processQueue(fairQueue(MatchmakingAlgorithm.FAIR_TEAMS));
      expect(predictWin).toHaveBeenCalledTimes(3); // C(3,1)

      predictWin.mockClear();
      queued('a', 'b', 'c', 'd', 'e', 'f');
      await service.processQueue(makeQueue({ playerCount: 6, matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS }));
      expect(predictWin).toHaveBeenCalledTimes(10); // C(5,2)
    });

    test('ratings are read per gamemode', async () => {
      // In another gamemode the skill order is reversed; it must not influence this one.
      seedRating('a', 10, 3, 'dm');
      seedRating('b', 10, 3, 'dm');
      seedRating('c', 30, 3, 'dm');
      seedRating('d', 30, 3, 'dm');

      const match = (await service.processQueue(fairQueue(MatchmakingAlgorithm.FAIR_TEAMS)))!;

      expect(split(match)).toEqual(FAIREST);
    });

    test('3v3: the chosen split has the smallest possible difference in summed rating', async () => {
      const mu: Record<string, number> = { a: 40, b: 35, c: 25, d: 20, e: 15, f: 10 };
      fakeDb.reset();
      Object.entries(mu).forEach(([player, value]) => seedRating(player, value));
      const players = Object.keys(mu);
      queued(...players);
      const next = seededRandom(23);
      random.mockImplementation(() => next());

      // Brute force over all 3-subsets, independent of the implementation.
      const total = players.reduce((sum, p) => sum + mu[p], 0);
      let best = Infinity;
      for (let i = 0; i < 6; i++) {
        for (let j = i + 1; j < 6; j++) {
          for (let k = j + 1; k < 6; k++) {
            const team = mu[players[i]] + mu[players[j]] + mu[players[k]];
            best = Math.min(best, Math.abs(total - 2 * team));
          }
        }
      }
      expect(best).toBe(5);

      for (let i = 0; i < 10; i++) {
        const match = (await service.processQueue(
          makeQueue({ playerCount: 6, matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS }),
        ))!;
        const sum1 = match.teams.team1.reduce((sum, p) => sum + mu[p], 0);
        expect(match.teams.team1).toHaveLength(3);
        expect(match.teams.team2).toHaveLength(3);
        expect(Math.abs(total - 2 * sum1)).toBe(best);
        expectPartition(match, players);
      }
    });
  });

  describe('fair teams without rating history', () => {
    test.each(FAIR_ALGORITHMS)('"%s" builds valid teams from players who never played', async (algorithm) => {
      queued('a', 'b', 'c', 'd');
      const next = seededRandom(2);
      random.mockImplementation(() => next());

      const match = (await service.processQueue(makeQueue({ playerCount: 4, matchmakingAlgorithm: algorithm })))!;

      expect(fakeDb.ratings).toEqual([]);
      expect(match.teams.team1).toHaveLength(2);
      expect(match.teams.team2).toHaveLength(2);
      expectPartition(match, ['a', 'b', 'c', 'd']);
    });

    test('unrated players count with the default rating next to rated ones', async () => {
      // Default mu is 25. strong (35) and weak (15) around two newcomers: the even split pairs strong with weak.
      queued('strong', 'new1', 'new2', 'weak');
      seedRating('strong', 35, 25 / 3);
      seedRating('weak', 15, 25 / 3);

      const match = (await service.processQueue(
        makeQueue({ playerCount: 4, matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS }),
      ))!;

      expect(split(match)).toEqual([
        ['new1', 'new2'],
        ['strong', 'weak'],
      ]);
    });
  });

  describe('fair teams with tiny or odd player counts', () => {
    test.each(FAIR_ALGORITHMS)('"%s" handles a one-player test queue', async (algorithm) => {
      queued('solo');

      const match = (await service.processQueue(makeQueue({ playerCount: 1, matchmakingAlgorithm: algorithm })))!;

      expect(match.players).toEqual(['solo']);
      expect(match.teams).toEqual({ team1: ['solo'], team2: [] });
    });

    test.each(FAIR_ALGORITHMS)('"%s" makes a 1v1 without looking at ratings', async (algorithm) => {
      queued('a', 'b');
      seedRating('a', 40);

      const match = (await service.processQueue(makeQueue({ playerCount: 2, matchmakingAlgorithm: algorithm })))!;

      expect(match.teams).toEqual({ team1: ['a'], team2: ['b'] });
      expect(fakeDb.ops.filter((op) => op.startsWith('Rating.'))).toEqual([]);
    });

    test.each([
      [3, 2, 1],
      [5, 3, 2],
    ])('%i players are split %i against %i (either side can be the larger one)', async (count, large, small) => {
      const players = Array.from({ length: count }, (_, i) => `p${i + 1}`);
      queued(...players);
      const next = seededRandom(count);
      random.mockImplementation(() => next());

      const sizes = new Set<string>();
      for (let i = 0; i < 30; i++) {
        const match = (await service.processQueue(
          makeQueue({ playerCount: count, matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS }),
        ))!;
        expectPartition(match, players);
        sizes.add(`${match.teams.team1.length}v${match.teams.team2.length}`);
      }

      expect([...sizes].sort()).toEqual([`${small}v${large}`, `${large}v${small}`].sort());
    });

    // For odd player counts every split is evaluated, also those that leave the first selected player on the smaller
    // team: here the even split a (30) vs b+c (16+14).
    it('with 3 players the fairest split is found even if it leaves the first player alone', async () => {
      queued('a', 'b', 'c');
      seedRating('a', 30);
      seedRating('b', 16);
      seedRating('c', 14);

      const match = (await service.processQueue(
        makeQueue({ playerCount: 3, matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS }),
      ))!;

      expect(split(match)).toEqual([['a'], ['b', 'c']]);
    });
  });

  describe('map selection', () => {
    const duel = (overrides: Partial<IQueue> = {}) => makeQueue({ playerCount: 2, ...overrides });

    beforeEach(() => {
      queued('a', 'b');
    });

    test('picks uniformly by index from the pool when nobody has played yet', async () => {
      random.mockReturnValue(0);
      expect((await service.processQueue(duel()))!.map).toBe('ctf_a');

      random.mockReturnValue(0.5);
      expect((await service.processQueue(duel()))!.map).toBe('ctf_b');

      random.mockReturnValue(HIGH);
      expect((await service.processQueue(duel()))!.map).toBe('ctf_c');
    });

    test('every map of the pool can come up and nothing else does', async () => {
      const next = seededRandom(9);
      random.mockImplementation(() => next());

      const maps = new Set<string>();
      for (let i = 0; i < 60; i++) {
        maps.add((await service.processQueue(duel()))!.map!);
      }

      expect([...maps].sort()).toEqual(['ctf_a', 'ctf_b', 'ctf_c']);
    });

    test('a single-map pool always yields that map', async () => {
      random.mockReturnValue(0.5);

      expect((await service.processQueue(duel({ mapPool: ['only'] })))!.map).toBe('only');
    });

    test('skips the map a selected player played last in this queue', async () => {
      playedMap(['a', 'x'], 'ctf_c', 10);

      // HIGH would pick ctf_c from the full pool; from the filtered pool [ctf_a, ctf_b] it picks ctf_b.
      expect((await service.processQueue(duel()))!.map).toBe('ctf_b');
    });

    test('skips the last map of each selected player', async () => {
      playedMap(['a', 'x'], 'ctf_a', 10);
      playedMap(['b', 'y'], 'ctf_b', 20);
      const next = seededRandom(4);
      random.mockImplementation(() => next());

      for (let i = 0; i < 20; i++) {
        expect((await service.processQueue(duel()))!.map).toBe('ctf_c');
      }
    });

    test('only the most recent match of a player counts, older maps are allowed again', async () => {
      playedMap(['a', 'x'], 'ctf_a', 60);
      playedMap(['a', 'x'], 'ctf_c', 10);
      random.mockReturnValue(0);

      expect((await service.processQueue(duel()))!.map).toBe('ctf_a');
    });

    test('matches of other queues are ignored', async () => {
      playedMap(['a', 'b'], 'ctf_c', 10, 'another-queue');

      expect((await service.processQueue(duel()))!.map).toBe('ctf_c');
    });

    test('matches of players who are not in this match are ignored', async () => {
      playedMap(['x', 'y'], 'ctf_c', 10);

      expect((await service.processQueue(duel()))!.map).toBe('ctf_c');
    });

    test('a last map that is no longer in the pool changes nothing', async () => {
      playedMap(['a', 'b'], 'ctf_removed', 10);

      expect((await service.processQueue(duel()))!.map).toBe('ctf_c');
    });

    test('falls back to the full pool when every map was just played', async () => {
      playedMap(['a', 'x'], 'ctf_a', 10);
      playedMap(['b', 'y'], 'ctf_b', 20);

      expect((await service.processQueue(duel({ mapPool: ['ctf_a', 'ctf_b'] })))!.map).toBe('ctf_b');

      random.mockReturnValue(0);
      expect((await service.processQueue(duel({ mapPool: ['ctf_a', 'ctf_b'] })))!.map).toBe('ctf_a');
    });

    // Current behaviour, pinned so that a change is deliberate: a queue without maps cannot produce a match.
    test('rejects when the map pool is empty', async () => {
      await expect(service.processQueue(duel({ mapPool: [] }))).rejects.toThrow();
    });
  });

  describe.each(['ban', 'vote'] as const)('map selection by %s', (mode) => {
    const SEVEN = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const duel = (overrides: Partial<IQueue> = {}) =>
      makeQueue({ playerCount: 2, mapSelection: { mode }, ...overrides });

    beforeEach(() => {
      queued('a', 'b');
    });

    test('the match gets no map but the pool to select from', async () => {
      const match = (await service.processQueue(duel()))!;

      expect(match.map).toBeNull();
      expect(match.mapPool).toEqual(['ctf_a', 'ctf_b', 'ctf_c']);
      expect(match.mapSelection).toBeUndefined();
    });

    test('a single-map pool leaves nothing to select: the match has its map', async () => {
      const match = (await service.processQueue(duel({ mapPool: ['only'] })))!;

      expect(match.map).toBe('only');
      expect(match).not.toHaveProperty('mapPool');
    });

    test('a pool that is larger than poolSize (5 by default) is cut down at random, in pool order', async () => {
      const next = seededRandom(3);
      random.mockImplementation(() => next());
      const seen = new Set<string>();

      for (let i = 0; i < 40; i++) {
        const { mapPool } = (await service.processQueue(duel({ mapPool: SEVEN })))!;
        expect(mapPool).toHaveLength(5);
        expect(mapPool).toEqual(SEVEN.filter((map) => mapPool!.includes(map)));
        mapPool!.forEach((map) => seen.add(map));
      }
      expect([...seen].sort()).toEqual(SEVEN);
    });

    test('uses the configured poolSize', async () => {
      const match = (await service.processQueue(duel({ mapPool: SEVEN, mapSelection: { mode, poolSize: 3 } })))!;

      expect(match.mapPool).toHaveLength(3);
    });

    test('poolSize 1 picks the map right away, like a random selection', async () => {
      const match = (await service.processQueue(duel({ mapPool: SEVEN, mapSelection: { mode, poolSize: 1 } })))!;

      expect(SEVEN).toContain(match.map);
      expect(match).not.toHaveProperty('mapPool');
    });

    test('when the pool is cut, the maps the players played last are the first to go', async () => {
      playedMap(['a', 'x'], 'm2', 10);
      playedMap(['b', 'y'], 'm6', 20);
      const next = seededRandom(5);
      random.mockImplementation(() => next());

      for (let i = 0; i < 20; i++) {
        expect((await service.processQueue(duel({ mapPool: SEVEN })))!.mapPool).toEqual(['m1', 'm3', 'm4', 'm5', 'm7']);
      }
    });

    test('a pool that is not cut keeps the maps that were played last: the players can ban them', async () => {
      playedMap(['a', 'x'], 'ctf_a', 10);

      expect((await service.processQueue(duel()))!.mapPool).toEqual(['ctf_a', 'ctf_b', 'ctf_c']);
    });

    test('the pool is still cut when the last maps cannot be read', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      jest.spyOn(fakeModels.MatchResult, 'aggregate').mockRejectedValueOnce(new Error('database down'));

      expect((await service.processQueue(duel({ mapPool: SEVEN })))!.mapPool).toHaveLength(5);
    });

    test('rejects when the map pool is empty, like a random selection', async () => {
      await expect(service.processQueue(duel({ mapPool: [] }))).rejects.toThrow('empty map pool');
    });

    test('rejects an invalid map selection', async () => {
      await expect(service.processQueue(duel({ mapSelection: { mode, poolSize: 0 } }))).rejects.toThrow(/poolSize/);
    });
  });

  describe('map selection: random mode set explicitly', () => {
    test('picks the map exactly like a queue without a map selection', async () => {
      queued('a', 'b');
      playedMap(['a', 'x'], 'ctf_c', 10);

      const match = (await service.processQueue(makeQueue({ playerCount: 2, mapSelection: { mode: 'random' } })))!;

      expect(match.map).toBe('ctf_b');
      expect(match).not.toHaveProperty('mapPool');
      expect(match).not.toHaveProperty('mapSelection');
    });
  });

  describe('lowerRatedTeam', () => {
    test('names the team that is predicted to lose', async () => {
      seedRating('strong', 35);
      seedRating('weak', 15);

      await expect(service.lowerRatedTeam({ team1: ['strong'], team2: ['weak'] })).resolves.toBe(2);
      await expect(service.lowerRatedTeam({ team1: ['weak'], team2: ['strong'] })).resolves.toBe(1);
    });

    test('goes by the whole team', async () => {
      seedRating('a', 40);
      seedRating('b', 10);
      seedRating('c', 28);
      seedRating('d', 28);

      await expect(service.lowerRatedTeam({ team1: ['a', 'b'], team2: ['c', 'd'] })).resolves.toBe(1);
    });

    test('is null for even teams, for an empty team and when the ratings cannot be read', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(service.lowerRatedTeam({ team1: ['new1'], team2: ['new2'] })).resolves.toBeNull();
      await expect(service.lowerRatedTeam({ team1: ['new1'], team2: [] })).resolves.toBeNull();
      jest.spyOn(RatingService.prototype, 'getPlayerRating').mockRejectedValue(new Error('database down'));
      await expect(service.lowerRatedTeam({ team1: ['new1'], team2: ['new2'] })).resolves.toBeNull();
    });
  });
});
