/**
 * Read paths of RatingService that tests/rating-replay.test.ts does not pin: the leaderboard, win counts, tier
 * list entries, rating history, the current rating of a player and win prediction.
 */
jest.mock('../src/models', () => require('./helpers/rating_fakes').fakeModels);

import { ordinal, predictWin, rate, rating } from 'openskill';
import { applyRatingDecay, RatingService } from '../src/services/rating';
import { IMatchResult, RatingValue } from '../src/types';
import { fakeDb, makeMatchResult } from './helpers/rating_fakes';

const GAMEMODE = 'ctf';
const NOW = new Date('2026-06-01T12:00:00.000Z');
const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const DEFAULT: RatingValue = { mu: rating().mu, sigma: rating().sigma };

const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * MS_PER_HOUR);
const daysAgo = (days: number) => new Date(NOW.getTime() - days * MS_PER_DAY);

let nextMatch = 1;

/** Store a result and rate it, the way a finished match does. */
async function play(
  team1: string[],
  team2: string[],
  winningTeam: 1 | 2,
  completedAt: Date,
  gamemodeId: string = GAMEMODE,
): Promise<IMatchResult> {
  const result = makeMatchResult({
    matchId: `match-${String(nextMatch++).padStart(3, '0')}`,
    gamemodeId,
    completedAt,
    winningTeam,
    team1,
    team2,
  });
  fakeDb.addMatchResult(result);
  await new RatingService(gamemodeId).processMatchResult(result);
  return result;
}

/** The newest stored rating row of a player (by date, then by insertion). */
function latestRow(player: string, gamemode: string = GAMEMODE) {
  const rows = fakeDb.ratings
    .filter((row) => row.player === player && row.gamemode === gamemode)
    .sort((a, b) => a.date.getTime() - b.date.getTime() || a._id - b._id);
  return rows[rows.length - 1];
}

describe('RatingService read paths', () => {
  let service: RatingService;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    fakeDb.reset();
    nextMatch = 1;
    service = new RatingService(GAMEMODE);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('getLeaderboard', () => {
    test('is empty when nobody has played', async () => {
      await expect(service.getLeaderboard()).resolves.toEqual([]);
    });

    test('lists every player once with rating, ordinal, last change, match count and wins', async () => {
      await play(['a'], ['b'], 1, hoursAgo(2));
      await play(['a'], ['c'], 1, hoursAgo(1));
      await play(['c'], ['b'], 1, NOW);

      const board = await service.getLeaderboard();

      expect(board.map((entry) => entry.player)).toEqual(['a', 'c', 'b']);
      expect(board.map((entry) => entry.matches)).toEqual([2, 2, 2]);
      expect(board.map((entry) => entry.wins)).toEqual([2, 1, 0]);
      for (const entry of board) {
        const latest = latestRow(entry.player);
        const expected = applyRatingDecay(latest.after, latest.date, NOW);
        expect(Object.keys(entry).sort()).toEqual(['matches', 'ordinal', 'ordinalDiff', 'player', 'rating', 'wins']);
        expect(entry.rating).toEqual(expected);
        expect(entry.ordinal).toBeCloseTo(ordinal(expected), 10);
        expect(entry.ordinalDiff).toBe(latest.ordinalDiff);
      }
    });

    test('is sorted by ordinal, best first', async () => {
      const players = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
      // p1 beats everybody, p2 everybody but p1, ...
      let minutes = 300;
      for (let i = 0; i < players.length; i++) {
        for (let j = i + 1; j < players.length; j++) {
          await play([players[i]], [players[j]], 1, new Date(NOW.getTime() - minutes-- * 60 * 1000));
        }
      }

      const board = await service.getLeaderboard();

      expect(board.map((entry) => entry.player)).toEqual(players);
      const ordinals = board.map((entry) => entry.ordinal);
      expect([...ordinals].sort((a, b) => b - a)).toEqual(ordinals);
      expect(board.map((entry) => entry.wins)).toEqual([5, 4, 3, 2, 1, 0]);
      expect(board.map((entry) => entry.matches)).toEqual([5, 5, 5, 5, 5, 5]);
    });

    test('limit keeps only the top entries', async () => {
      await play(['a'], ['b'], 1, hoursAgo(3));
      await play(['a'], ['c'], 1, hoursAgo(2));
      await play(['c'], ['b'], 1, hoursAgo(1));
      const full = await service.getLeaderboard();

      expect(await service.getLeaderboard(2)).toEqual(full.slice(0, 2));
      expect(await service.getLeaderboard(1)).toEqual(full.slice(0, 1));
      expect(await service.getLeaderboard(0)).toEqual([]);
      expect(await service.getLeaderboard(1000)).toEqual(full);
    });

    test('returns at most 50 entries by default', async () => {
      for (let i = 0; i < 30; i++) {
        await play([`w${i}`], [`l${i}`], 1, hoursAgo(1));
      }

      expect(await service.getLeaderboard()).toHaveLength(50);
      expect(await service.getLeaderboard(60)).toHaveLength(60);
    });

    test('only contains the players of its own gamemode, with wins from that gamemode', async () => {
      await play(['a'], ['b'], 1, hoursAgo(2));
      await play(['b'], ['a'], 1, hoursAgo(1), 'dm');
      await play(['x'], ['y'], 1, hoursAgo(1), 'dm');

      const board = await service.getLeaderboard();

      expect(board.map((entry) => [entry.player, entry.matches, entry.wins])).toEqual([
        ['a', 1, 1],
        ['b', 1, 0],
      ]);
      const other = await new RatingService('dm').getLeaderboard();
      expect(other.map((entry) => entry.player).sort()).toEqual(['a', 'b', 'x', 'y']);
    });

    test('uses the newest rating row of a player, not the last one written', async () => {
      await play(['a'], ['b'], 1, hoursAgo(1));
      // A result entered late for an earlier match: written last, but older.
      await play(['b'], ['a'], 1, hoursAgo(5));

      const board = await service.getLeaderboard();

      const a = board.find((entry) => entry.player === 'a')!;
      const newest = fakeDb.ratings.find((row) => row.player === 'a' && row.matchId === 'match-001')!;
      expect(a.rating).toEqual(applyRatingDecay(newest.after, newest.date, NOW));
      expect(a.ordinalDiff).toBe(newest.ordinalDiff);
      expect(a.matches).toBe(2);
    });

    test('decays ratings to the current time, so an inactive player drops below an equal active one', async () => {
      await play(['old-winner'], ['old-loser'], 1, daysAgo(400));
      await play(['new-winner'], ['new-loser'], 1, NOW);
      // Identical stored ratings...
      expect(latestRow('old-winner').after).toEqual(latestRow('new-winner').after);

      const board = await service.getLeaderboard();
      const entry = (player: string) => board.find((e) => e.player === player)!;

      // ...but the idle winner has drifted all the way back to the prior (ordinal 0).
      expect(board[0].player).toBe('new-winner');
      expect(entry('new-winner').ordinal).toBeCloseTo(latestRow('new-winner').ordinalAfter, 10);
      expect(entry('old-winner').ordinal).toBeCloseTo(0, 10);
      expect(entry('old-winner').ordinal).toBeLessThan(entry('new-winner').ordinal);
      // The stored rows are left alone and the reported change is still the one of the last match.
      expect(entry('old-winner').ordinalDiff).toBe(latestRow('old-winner').ordinalDiff);
      // The idle loser recovers toward the prior, so it ends above the fresh loser.
      expect(entry('old-loser').ordinal).toBeGreaterThan(entry('new-loser').ordinal);
    });

    test('reports 0 wins for a rated player without a stored match result', async () => {
      await play(['a'], ['b'], 1, hoursAgo(1));
      fakeDb.matchResults = [];

      const board = await service.getLeaderboard();

      expect(board.map((entry) => [entry.player, entry.matches, entry.wins])).toEqual([
        ['a', 1, 0],
        ['b', 1, 0],
      ]);
    });

    test('counts team matches for every member', async () => {
      await play(['a', 'b'], ['c', 'd'], 2, hoursAgo(1));

      const board = await service.getLeaderboard();

      expect(board.map((entry) => entry.player).sort()).toEqual(['a', 'b', 'c', 'd']);
      expect(
        board
          .slice(0, 2)
          .map((entry) => entry.player)
          .sort(),
      ).toEqual(['c', 'd']);
      board.forEach((entry) => {
        expect(entry.matches).toBe(1);
        expect(entry.wins).toBe(['c', 'd'].includes(entry.player) ? 1 : 0);
      });
    });

    test('does not write anything', async () => {
      await play(['a'], ['b'], 1, daysAgo(30));
      const rowsBefore = structuredClone(fakeDb.ratings);
      fakeDb.ops = [];

      await service.getLeaderboard();

      expect(fakeDb.ratings).toEqual(rowsBefore);
      expect(fakeDb.ops).toEqual(['Rating.aggregate', 'MatchResult.aggregate']);
    });
  });

  describe('getPlayerWinCounts', () => {
    beforeEach(async () => {
      await play(['a', 'b'], ['c', 'd'], 1, hoursAgo(5));
      await play(['a', 'c'], ['b', 'd'], 2, hoursAgo(4));
      await play(['a'], ['e'], 1, hoursAgo(3));
      await play(['d'], ['a'], 1, hoursAgo(2), 'dm');
    });

    test('counts the wins of every player of the gamemode', async () => {
      const wins = await service.getPlayerWinCounts();

      expect(Object.fromEntries(wins)).toEqual({ a: 2, b: 2, d: 1 });
    });

    test('players without a win are absent rather than 0', async () => {
      const wins = await service.getPlayerWinCounts();

      expect(wins.has('c')).toBe(false);
      expect(wins.has('e')).toBe(false);
      expect(wins.has('nobody')).toBe(false);
    });

    test('an empty id list means everybody', async () => {
      expect(await service.getPlayerWinCounts([])).toEqual(await service.getPlayerWinCounts());
    });

    test('with ids, the counts of those players are complete', async () => {
      const wins = await service.getPlayerWinCounts(['a', 'd']);

      expect(wins.get('a')).toBe(2);
      expect(wins.get('d')).toBe(1);
    });

    // The id list narrows the matches that are looked at, not the players that are reported: winners who shared
    // a match with a requested player show up too, with a count limited to those matches.
    test('with ids, other winners of the same matches are reported as well', async () => {
      const wins = await service.getPlayerWinCounts(['e']);

      expect(Object.fromEntries(wins)).toEqual({ a: 1 });
    });

    test('is scoped to the gamemode of the service', async () => {
      const wins = await new RatingService('dm').getPlayerWinCounts();

      expect(Object.fromEntries(wins)).toEqual({ d: 1 });
    });

    test('is empty without matches', async () => {
      expect((await new RatingService('empty').getPlayerWinCounts()).size).toBe(0);
    });
  });

  describe('getTierlistEntries', () => {
    test('is empty without matches', async () => {
      await expect(service.getTierlistEntries()).resolves.toEqual([]);
    });

    test('replays the match results without decay, however far apart they are', async () => {
      await play(['a'], ['b'], 1, daysAgo(300));
      await play(['a'], ['b'], 1, daysAgo(100));
      await play(['b'], ['c'], 2, NOW);

      // The same three results rated back to back with plain OpenSkill.
      let a = rating();
      let b = rating();
      let c = rating();
      [[a], [b]] = rate([[a], [b]], { rank: [1, 2] });
      [[a], [b]] = rate([[a], [b]], { rank: [1, 2] });
      [[b], [c]] = rate([[b], [c]], { rank: [2, 1] });

      const entries = await service.getTierlistEntries();
      const byPlayer = new Map(entries.map((entry) => [entry.player, entry]));

      expect(entries).toHaveLength(3);
      for (const [player, expected, matches, wins] of [
        ['a', a, 2, 2],
        ['b', b, 3, 0],
        ['c', c, 1, 1],
      ] as const) {
        const entry = byPlayer.get(player)!;
        expect(Object.keys(entry).sort()).toEqual(['matches', 'ordinal', 'player', 'sigma', 'wins']);
        expect(entry.ordinal).toBeCloseTo(ordinal(expected), 10);
        expect(entry.sigma).toBeCloseTo(expected.sigma, 10);
        expect(entry.matches).toBe(matches);
        expect(entry.wins).toBe(wins);
      }
      // ... which differs from the stored, decayed rating of the same player.
      expect(byPlayer.get('a')!.ordinal).not.toBeCloseTo(latestRow('a').ordinalAfter, 3);
    });

    test('is sorted by ordinal, best first', async () => {
      await play(['a'], ['b'], 1, hoursAgo(5));
      await play(['a'], ['c'], 1, hoursAgo(4));
      await play(['c'], ['b'], 1, hoursAgo(3));

      const entries = await service.getTierlistEntries();

      expect(entries.map((entry) => entry.player)).toEqual(['a', 'c', 'b']);
      const ordinals = entries.map((entry) => entry.ordinal);
      expect([...ordinals].sort((x, y) => y - x)).toEqual(ordinals);
    });

    test('replays in order of completion, not of insertion', async () => {
      // Stored newest first.
      await play(['b'], ['c'], 1, hoursAgo(1));
      await play(['a'], ['b'], 1, hoursAgo(2));

      let a = rating();
      let b = rating();
      let c = rating();
      [[a], [b]] = rate([[a], [b]], { rank: [1, 2] });
      [[b], [c]] = rate([[b], [c]], { rank: [1, 2] });

      const byPlayer = new Map((await service.getTierlistEntries()).map((entry) => [entry.player, entry]));

      expect(byPlayer.get('a')!.ordinal).toBeCloseTo(ordinal(a), 10);
      expect(byPlayer.get('b')!.ordinal).toBeCloseTo(ordinal(b), 10);
      expect(byPlayer.get('c')!.ordinal).toBeCloseTo(ordinal(c), 10);
    });

    test('is computed from match results alone and only for its gamemode', async () => {
      await play(['a'], ['b'], 1, hoursAgo(2));
      await play(['x'], ['y'], 1, hoursAgo(1), 'dm');
      fakeDb.ratings = [];

      const entries = await service.getTierlistEntries();

      expect(entries.map((entry) => [entry.player, entry.matches, entry.wins])).toEqual([
        ['a', 1, 1],
        ['b', 1, 0],
      ]);
    });

    test('handles team matches', async () => {
      await play(['a', 'b'], ['c', 'd'], 2, hoursAgo(1));

      const entries = await service.getTierlistEntries();

      expect(
        entries
          .slice(0, 2)
          .map((entry) => entry.player)
          .sort(),
      ).toEqual(['c', 'd']);
      expect(
        entries
          .slice(2)
          .map((entry) => entry.player)
          .sort(),
      ).toEqual(['a', 'b']);
      expect(entries.map((entry) => entry.matches)).toEqual([1, 1, 1, 1]);
      expect(entries.map((entry) => entry.wins)).toEqual([1, 1, 0, 0]);
    });
  });

  describe('unrated results (rated: false)', () => {
    /** Stored and processed like any result, but unrated: "b" wins twice, "newcomer" has nothing else. */
    const playUnrated = async () => {
      for (const [i, loser] of ['a', 'newcomer'].entries()) {
        const result = makeMatchResult({
          matchId: `unrated-${i}`,
          completedAt: hoursAgo(1),
          winningTeam: 1,
          team1: ['b'],
          team2: [loser],
        });
        fakeDb.addMatchResult({ ...result, rated: false });
        await service.processMatchResult({ ...result, rated: false });
      }
    };

    test('change neither the tier list, nor the win counts, nor the leaderboard', async () => {
      await play(['a'], ['b'], 1, hoursAgo(3));
      await play(['b'], ['c'], 1, hoursAgo(2));
      const read = async () => ({
        tierlist: await service.getTierlistEntries(),
        wins: Object.fromEntries(await service.getPlayerWinCounts()),
        winsOfB: Object.fromEntries(await service.getPlayerWinCounts(['b'])),
        leaderboard: await service.getLeaderboard(),
      });
      const before = await read();
      expect(before.wins).toEqual({ a: 1, b: 1 });

      await playUnrated();

      expect(fakeDb.matchResults).toHaveLength(4);
      expect(await read()).toEqual(before);
    });

    test('alone give an empty tier list and no wins', async () => {
      await playUnrated();

      expect(await service.getTierlistEntries()).toEqual([]);
      expect((await service.getPlayerWinCounts()).size).toBe(0);
    });
  });

  describe('rating history', () => {
    beforeEach(async () => {
      for (let i = 12; i >= 1; i--) {
        await play(['a'], [`opponent-${i}`], i % 2 === 0 ? 1 : 2, hoursAgo(i));
      }
      await play(['a'], ['b'], 1, hoursAgo(20), 'dm');
    });

    test('getPlayerRatingHistory returns the newest rows first, 10 by default', async () => {
      const history = await service.getPlayerRatingHistory('a');

      expect(history).toHaveLength(10);
      expect(history.map((row) => row.date)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(hoursAgo));
      history.forEach((row) => {
        expect(row.player).toBe('a');
        expect(row.gamemode).toBe(GAMEMODE);
      });
    });

    test('getPlayerRatingHistory honours the limit', async () => {
      expect((await service.getPlayerRatingHistory('a', 3)).map((row) => row.date)).toEqual([1, 2, 3].map(hoursAgo));
      expect(await service.getPlayerRatingHistory('a', 100)).toHaveLength(12);
    });

    test('getPlayerRatingHistoryAscending returns every row, oldest first', async () => {
      const history = await service.getPlayerRatingHistoryAscending('a');

      expect(history.map((row) => row.date)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map(hoursAgo));
    });

    test('each row carries the rating before and after the match and the change', async () => {
      const history = await service.getPlayerRatingHistoryAscending('a');

      expect(history[0].before).toEqual(DEFAULT);
      history.forEach((row, index) => {
        expect(row.ordinalBefore).toBeCloseTo(ordinal(row.before), 10);
        expect(row.ordinalAfter).toBeCloseTo(ordinal(row.after), 10);
        expect(row.ordinalDiff).toBeCloseTo(row.ordinalAfter - row.ordinalBefore, 10);
        // even hours ago were wins
        expect(Math.sign(row.ordinalDiff)).toBe((12 - index) % 2 === 0 ? 1 : -1);
      });
    });

    test('a player without matches has an empty history', async () => {
      await expect(service.getPlayerRatingHistory('nobody')).resolves.toEqual([]);
      await expect(service.getPlayerRatingHistoryAscending('nobody')).resolves.toEqual([]);
    });

    test('history is per gamemode', async () => {
      const other = await new RatingService('dm').getPlayerRatingHistory('a');

      expect(other.map((row) => row.date)).toEqual([hoursAgo(20)]);
    });
  });

  describe('getPlayerRating', () => {
    test('is the OpenSkill default for a player without history', async () => {
      await expect(service.getPlayerRating('nobody')).resolves.toEqual(DEFAULT);
    });

    test('hands out a fresh object each time', async () => {
      const first = await service.getPlayerRating('nobody');
      first.mu = -1;

      await expect(service.getPlayerRating('nobody')).resolves.toEqual(DEFAULT);
    });

    test('is the rating after the last match when read at that moment', async () => {
      await play(['a'], ['b'], 1, NOW);

      await expect(service.getPlayerRating('a')).resolves.toEqual(latestRow('a').after);
      await expect(service.getPlayerRating('a', NOW)).resolves.toEqual(latestRow('a').after);
    });

    test('is decayed from the last match to the requested time (now by default)', async () => {
      await play(['a'], ['b'], 1, daysAgo(10));
      const stored = latestRow('a');

      const current = await service.getPlayerRating('a');
      const later = await service.getPlayerRating('a', new Date(NOW.getTime() + 5 * MS_PER_DAY));

      expect(current).toEqual(applyRatingDecay(stored.after, stored.date, NOW));
      expect(ordinal(current)).toBeLessThan(stored.ordinalAfter);
      expect(ordinal(later)).toBeLessThan(ordinal(current));
    });

    test('a time before the last match gives the undecayed rating after it', async () => {
      await play(['a'], ['b'], 1, hoursAgo(1));

      await expect(service.getPlayerRating('a', daysAgo(3))).resolves.toEqual(latestRow('a').after);
    });

    test('is per gamemode', async () => {
      await play(['a'], ['b'], 1, NOW, 'dm');

      await expect(service.getPlayerRating('a')).resolves.toEqual(DEFAULT);
      expect((await new RatingService('dm').getPlayerRating('a')).mu).toBeGreaterThan(DEFAULT.mu);
    });
  });

  describe('predictWin', () => {
    const strong: RatingValue = { mu: 35, sigma: 3 };
    const average: RatingValue = { mu: 25, sigma: 3 };
    const weak: RatingValue = { mu: 15, sigma: 3 };

    test('gives one probability per team, adding up to 1', async () => {
      const probabilities = await service.predictWin([
        [strong, weak],
        [average, average],
      ]);

      expect(probabilities).toHaveLength(2);
      expect(probabilities[0] + probabilities[1]).toBeCloseTo(1, 6);
    });

    test('equal teams are a coin flip', async () => {
      const [first, second] = await service.predictWin([
        [strong, weak],
        [strong, weak],
      ]);

      expect(first).toBeCloseTo(0.5, 6);
      expect(second).toBeCloseTo(0.5, 6);
    });

    test('teams with the same summed mu and sigma are even, whoever is in them', async () => {
      const [first] = await service.predictWin([
        [strong, weak],
        [average, average],
      ]);

      expect(first).toBeCloseTo(0.5, 6);
    });

    test('the stronger team is favoured, the more so the larger the gap', async () => {
      const [slight] = await service.predictWin([[strong], [average]]);
      const [clear] = await service.predictWin([[strong], [weak]]);

      expect(slight).toBeGreaterThan(0.5);
      expect(clear).toBeGreaterThan(slight);
      expect(clear).toBeLessThan(1);
    });

    test('swapping the teams swaps the probabilities', async () => {
      const forward = await service.predictWin([[strong, average], [weak]]);
      const backward = await service.predictWin([[weak], [strong, average]]);

      expect(backward[0]).toBeCloseTo(forward[1], 10);
      expect(backward[1]).toBeCloseTo(forward[0], 10);
    });

    test('is the plain OpenSkill prediction for mu and sigma', async () => {
      const teams = [
        [strong, average],
        [average, weak],
      ];

      const probabilities = await service.predictWin(teams);

      expect(probabilities).toEqual(predictWin(teams.map((team) => team.map((value) => rating(value)))));
    });

    test('does not touch the database', async () => {
      await service.predictWin([[strong], [weak]]);

      expect(fakeDb.ops).toEqual([]);
    });
  });
});
