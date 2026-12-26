jest.mock('../src/models', () => require('./helpers/rating_fakes').fakeModels);

import { RatingService } from '../src/services/rating';
import { IMatchResult, IRating } from '../src/types';
import { deferred, fakeDb, generateHistory, makeMatchResult, ratingRows, settle } from './helpers/rating_fakes';
import { rating } from 'openskill';

const GAMEMODE = 'ctf';
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT = { mu: rating().mu, sigma: rating().sigma };

/** Store and rate results one at a time, the way live queue play does. */
async function playLive(service: RatingService, results: IMatchResult[]): Promise<void> {
  for (const result of results) {
    fakeDb.addMatchResult(result);
    await service.processMatchResult(result);
  }
}

/** The rows live play of `results` produces, computed in a scratch database. */
async function liveRows(results: IMatchResult[]): Promise<IRating[]> {
  fakeDb.reset();
  await playLive(new RatingService(GAMEMODE), results);
  const rows = ratingRows();
  fakeDb.reset();
  return rows;
}

function rowsOf(rows: IRating[], matchId: string): IRating[] {
  return rows.filter((row) => row.matchId === matchId);
}

function expectNoDuplicateRows(): void {
  const keys = fakeDb.ratings.map((row) => `${row.matchId}/${row.player}`);
  expect(new Set(keys).size).toBe(keys.length);
}

describe('rating replay', () => {
  let service: RatingService;

  beforeEach(() => {
    fakeDb.reset();
    service = new RatingService(GAMEMODE);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('equivalence with live processing', () => {
    test('replaying N results gives exactly the rows of processing them one by one', async () => {
      const history = generateHistory(120, { seed: 7 });

      await playLive(service, history);
      const live = ratingRows();
      expect(live.length).toBe(history.reduce((sum, result) => sum + result.players.length, 0));

      await service.recomputeRatings();

      expect(ratingRows()).toEqual(live);
      expectNoDuplicateRows();
    });

    test('the generated history exercises decay and equal timestamps between results sharing a player', () => {
      // Guards the test above against a generator change that quietly stops
      // covering the cases that make replay order and decay matter.
      const history = generateHistory(120, { seed: 7 });
      const times = history.map((result) => result.completedAt.getTime());

      expect(times.some((time, i) => i > 0 && time - times[i - 1] > 7 * MS_PER_DAY)).toBe(true);
      expect(
        history.some(
          (result, i) =>
            i > 0 &&
            times[i] === times[i - 1] &&
            result.players.some((player) => history[i - 1].players.includes(player)),
        ),
      ).toBe(true);
    });

    test('resetRatings (startup) produces the same rows and survives a failed index build', async () => {
      const history = generateHistory(40, { seed: 3 });
      await playLive(service, history);
      const live = ratingRows();

      fakeDb.failCreateIndexes = true;
      await expect(service.resetRatings()).resolves.toBeUndefined();

      expect(ratingRows()).toEqual(live);
      expect(fakeDb.ops).toContain('Rating.createIndexes');
    });

    test('the leaderboard read after a replay equals the one after live play', async () => {
      const history = generateHistory(60, { seed: 11 });
      await playLive(service, history);
      const before = await service.getLeaderboard(50);

      await service.recomputeRatings();
      const after = await service.getLeaderboard(50);

      expect(before.length).toBeGreaterThan(0);
      expect(after.map(({ player, matches, wins, ordinalDiff }) => ({ player, matches, wins, ordinalDiff }))).toEqual(
        before.map(({ player, matches, wins, ordinalDiff }) => ({ player, matches, wins, ordinalDiff })),
      );
    });
  });

  describe('determinism', () => {
    test('replaying twice gives identical rows', async () => {
      for (const result of generateHistory(80, { seed: 21 })) fakeDb.addMatchResult(result);

      await service.recomputeRatings();
      const first = ratingRows();
      await service.recomputeRatings();

      expect(first.length).toBeGreaterThan(0);
      expect(ratingRows()).toEqual(first);
    });

    test('the order results are stored in does not matter, only completedAt', async () => {
      const t = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 12, minutes));
      const history = [
        makeMatchResult({ matchId: 'm1', completedAt: t(0), winningTeam: 1, team1: ['a', 'b'], team2: ['c', 'd'] }),
        makeMatchResult({ matchId: 'm2', completedAt: t(20), winningTeam: 2, team1: ['a', 'c'], team2: ['b', 'd'] }),
        makeMatchResult({ matchId: 'm3', completedAt: t(40), winningTeam: 1, team1: ['a', 'd'], team2: ['b', 'c'] }),
      ];
      const chronological = await liveRows(history);

      for (const result of [history[2], history[0], history[1]]) fakeDb.addMatchResult(result);
      await service.recomputeRatings();

      expect(ratingRows()).toEqual(chronological);
    });

    test('results with the same completedAt replay in the order they were stored', async () => {
      const at = new Date('2026-01-01T12:00:00.000Z');
      const first = makeMatchResult({ matchId: 'zzz', completedAt: at, winningTeam: 1, team1: ['a'], team2: ['b'] });
      const second = makeMatchResult({ matchId: 'aaa', completedAt: at, winningTeam: 1, team1: ['a'], team2: ['c'] });
      const later = makeMatchResult({
        matchId: 'later',
        completedAt: new Date(at.getTime() + MS_PER_DAY),
        winningTeam: 2,
        team1: ['a'],
        team2: ['b'],
      });
      const live = await liveRows([first, second, later]);

      for (const result of [first, second, later]) fakeDb.addMatchResult(result);
      await service.recomputeRatings();
      const rows = ratingRows();

      expect(rows).toEqual(live);
      // `second` builds on `first` even though its matchId sorts lower...
      const a = (matchId: string) => rowsOf(rows, matchId).find((row) => row.player === 'a')!;
      expect(a('zzz').before).toEqual(DEFAULT);
      expect(a('aaa').before).toEqual(a('zzz').after);
      // ...and the next match builds on `second`, the last of the tied rows.
      expect(a('later').before.mu).toBeLessThan(a('aaa').after.mu);
      expect(a('later').before.mu).toBeGreaterThan(a('zzz').after.mu);
    });

    test('a replay only rewrites its own gamemode', async () => {
      const other = new RatingService('dm');
      // Match ids are unique across gamemodes, as in the real collection.
      const otherHistory = generateHistory(10, { seed: 5, gamemodeId: 'dm' });
      await playLive(
        other,
        otherHistory.map((result) => ({ ...result, matchId: `dm-${result.matchId}` })),
      );
      const otherRows = ratingRows('dm');
      const otherIds = fakeDb.ratings.map((row) => row._id);

      for (const result of generateHistory(10, { seed: 6 })) fakeDb.addMatchResult(result);
      await service.recomputeRatings();

      expect(ratingRows('dm')).toEqual(otherRows);
      expect(fakeDb.ratings.filter((row) => row.gamemode === 'dm').map((row) => row._id)).toEqual(otherIds);
      expect(ratingRows(GAMEMODE).length).toBeGreaterThan(0);
    });
  });

  describe('edited history', () => {
    test('flipping the winner of an early result changes later ratings, and flipping back restores them', async () => {
      const history = generateHistory(60, { seed: 13 });
      await playLive(service, history);
      const original = ratingRows();

      const edited = fakeDb.matchResults[1];
      const originalWinner = edited.winningTeam;
      edited.winningTeam = originalWinner === 1 ? 2 : 1;
      await service.recomputeRatings();
      const flipped = ratingRows();

      // Same rows exist (same matches, same players), with different numbers.
      expect(flipped.map((row) => [row.matchId, row.player])).toEqual(original.map((row) => [row.matchId, row.player]));
      // Untouched: the result before the edited one.
      expect(rowsOf(flipped, history[0].matchId)).toEqual(rowsOf(original, history[0].matchId));
      // The edited result itself: same starting point, opposite outcome.
      for (const row of rowsOf(flipped, edited.matchId)) {
        const was = rowsOf(original, edited.matchId).find((r) => r.player === row.player)!;
        expect(row.before).toEqual(was.before);
        expect(Math.sign(row.ordinalDiff)).toBe(-Math.sign(was.ordinalDiff));
      }
      // And it propagates: the last result's ratings are different now.
      const lastId = history[history.length - 1].matchId;
      expect(rowsOf(flipped, lastId)).not.toEqual(rowsOf(original, lastId));

      // The edit gives what live play of the edited history would have given.
      const editedHistory = history.map((result, i) =>
        i === 1 ? { ...result, winningTeam: edited.winningTeam } : result,
      );
      const stored = fakeDb.matchResults;
      const expected = await liveRows(editedHistory);
      expect(flipped).toEqual(expected);

      // Deterministic: replaying the same edit again changes nothing further.
      fakeDb.matchResults = stored;
      await service.recomputeRatings();
      expect(ratingRows()).toEqual(flipped);

      edited.winningTeam = originalWinner;
      await service.recomputeRatings();
      expect(ratingRows()).toEqual(original);
    });

    test('deleting a result and replaying equals a history that never had it', async () => {
      const history = generateHistory(50, { seed: 17 });
      const removed = history[4];
      const without = history.filter((result) => result !== removed);
      const expected = await liveRows(without);

      await playLive(service, history);
      const withAll = ratingRows();
      fakeDb.matchResults = fakeDb.matchResults.filter((result) => result.matchId !== removed.matchId);
      await service.recomputeRatings();

      const rows = ratingRows();
      expect(rowsOf(rows, removed.matchId)).toEqual([]);
      expect(rows).toEqual(expected);
      expect(rows).not.toEqual(withAll.filter((row) => row.matchId !== removed.matchId));
    });

    test('a replay that cannot be computed leaves the stored ratings untouched and releases the lock', async () => {
      const history = generateHistory(10, { seed: 19 });
      await playLive(service, history);
      const before = ratingRows();
      const ids = fakeDb.ratings.map((row) => row._id);

      // A player on a team but missing from `players` cannot be rated.
      const broken = makeMatchResult({
        matchId: 'broken',
        completedAt: new Date('2027-01-01T00:00:00.000Z'),
        winningTeam: 1,
        team1: ['player-1'],
        team2: ['player-2'],
      });
      broken.players = ['player-1'];
      fakeDb.addMatchResult(broken);

      await expect(service.recomputeRatings()).rejects.toThrow();

      expect(ratingRows()).toEqual(before);
      expect(fakeDb.ratings.map((row) => row._id)).toEqual(ids);

      // Still usable afterwards.
      fakeDb.matchResults = fakeDb.matchResults.filter((result) => result.matchId !== 'broken');
      await service.recomputeRatings();
      expect(ratingRows()).toEqual(before);
      await expect(service.getPlayerRating('player-1')).resolves.toBeDefined();
    });
  });

  describe('idempotency', () => {
    const result = makeMatchResult({
      matchId: 'once',
      completedAt: new Date('2026-02-01T10:00:00.000Z'),
      winningTeam: 1,
      team1: ['a', 'b'],
      team2: ['c', 'd'],
    });

    test('processing the same match twice leaves one row per player with unchanged values', async () => {
      await playLive(service, [result]);
      const rows = ratingRows();

      await service.processMatchResult(result);

      expect(ratingRows()).toEqual(rows);
      expect(rows.map((row) => row.player)).toEqual(['a', 'b', 'c', 'd']);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('once'));
    });

    test('does not rely on the unique index to stay duplicate-free', async () => {
      fakeDb.enforceUniqueRatingIndex = false;
      fakeDb.addMatchResult(result);

      await Promise.all([
        service.processMatchResult(result),
        service.processMatchResult(result),
        new RatingService(GAMEMODE).processMatchResult(result),
      ]);

      expect(fakeDb.ratings.length).toBe(4);
      expectNoDuplicateRows();
    });

    test('a match already rated does not move its players a second time', async () => {
      const next = makeMatchResult({
        matchId: 'next',
        completedAt: new Date('2026-02-01T11:00:00.000Z'),
        winningTeam: 2,
        team1: ['a', 'c'],
        team2: ['b', 'd'],
      });
      const expected = await liveRows([result, next]);

      await playLive(service, [result]);
      await service.processMatchResult(result);
      await playLive(service, [next]);

      expect(ratingRows()).toEqual(expected);
    });
  });

  describe('concurrency', () => {
    const history = generateHistory(30, { seed: 23 });
    const newest = makeMatchResult({
      matchId: 'newest',
      completedAt: new Date(history[history.length - 1].completedAt.getTime() + 60 * 60 * 1000),
      winningTeam: 1,
      team1: ['player-1', 'player-2'],
      team2: ['player-3', 'player-4'],
    });

    test('a live result the replay already covered is not rated twice', async () => {
      const expected = await liveRows([...history, newest]);
      await playLive(service, history);
      fakeDb.addMatchResult(newest);

      await Promise.all([service.recomputeRatings(), service.processMatchResult(newest)]);

      expect(ratingRows()).toEqual(expected);
      expectNoDuplicateRows();
    });

    test('a live result arriving in the middle of a replay waits and is applied on top of it', async () => {
      const expected = await liveRows([...history, newest]);
      await playLive(service, history);
      fakeDb.ops = [];

      let live: Promise<void> | null = null;
      fakeDb.beforeOp = async (op) => {
        if (op === 'Rating.deleteMany' && !live) {
          // The replay has read the results and is about to swap the rows.
          fakeDb.addMatchResult(newest);
          live = service.processMatchResult(newest);
          await settle();
        }
      };
      await service.recomputeRatings();
      await live;

      // Nothing of the live result ran until the replay had written its rows.
      expect(fakeDb.ops).toEqual([
        'MatchResult.find',
        'Rating.deleteMany',
        'Rating.insertMany',
        'Rating.exists',
        ...newest.players.map(() => 'Rating.findOne'),
        'Rating.insertMany',
      ]);
      expect(ratingRows()).toEqual(expected);
      expectNoDuplicateRows();
    });

    test('a replay requested while a live result is being rated waits for it', async () => {
      const expected = await liveRows([...history, newest]);
      await playLive(service, history);
      fakeDb.addMatchResult(newest);
      fakeDb.ops = [];

      let replay: Promise<void> | null = null;
      fakeDb.beforeOp = async (op) => {
        if (op === 'Rating.findOne' && !replay) {
          replay = service.recomputeRatings();
          await settle();
        }
      };
      await service.processMatchResult(newest);
      await replay;

      expect(fakeDb.ops).toEqual([
        'Rating.exists',
        ...newest.players.map(() => 'Rating.findOne'),
        'Rating.insertMany',
        'MatchResult.find',
        'Rating.deleteMany',
        'Rating.insertMany',
      ]);
      expect(ratingRows()).toEqual(expected);
    });

    test('many live results and replays fired at once end in the same state as running them in order', async () => {
      const extra = generateHistory(12, {
        seed: 29,
        start: new Date(history[history.length - 1].completedAt.getTime() + MS_PER_DAY),
      }).map((result, i) => ({ ...result, matchId: `extra-${i}` }));
      const expected = await liveRows([...history, ...extra]);
      await playLive(service, history);

      const pending: Promise<void>[] = [];
      extra.forEach((result, i) => {
        fakeDb.addMatchResult(result);
        pending.push(service.processMatchResult(result));
        if (i % 3 === 0) pending.push(service.recomputeRatings());
      });
      await Promise.all(pending);

      expect(ratingRows()).toEqual(expected);
      expectNoDuplicateRows();
    });

    test('readers on another instance never see the table while a replay is replacing it', async () => {
      await playLive(service, history);
      const player = history[history.length - 1].players[0];
      const asOf = new Date(history[history.length - 1].completedAt.getTime() + 60 * 60 * 1000);
      // Matchmaking reads through its own RatingService for the same gamemode.
      const reader = new RatingService(GAMEMODE);
      const expected = await reader.getPlayerRating(player, asOf);
      expect(expected).not.toEqual(DEFAULT);
      fakeDb.ops = [];

      let read: Promise<{ mu: number; sigma: number }> | null = null;
      let readFinished = false;
      let opsWhileEmpty: string[] = [];
      fakeDb.beforeOp = async (op) => {
        if (op === 'Rating.insertMany' && !read) {
          // Rows are deleted and the new ones are not written yet.
          expect(fakeDb.ratings.filter((row) => row.gamemode === GAMEMODE)).toEqual([]);
          read = reader.getPlayerRating(player, asOf).then((value) => {
            readFinished = true;
            return value;
          });
          await settle();
          opsWhileEmpty = [...fakeDb.ops];
          expect(readFinished).toBe(false);
        }
      };
      await service.recomputeRatings();

      expect(opsWhileEmpty).toEqual(['MatchResult.find', 'Rating.deleteMany']);
      await expect(read).resolves.toEqual(expected);
    });

    test('a replay waits for a read that is already in flight before deleting anything', async () => {
      await playLive(service, history);
      const player = history[0].players[0];
      const asOf = new Date(history[history.length - 1].completedAt.getTime() + 60 * 60 * 1000);
      const reader = new RatingService(GAMEMODE);
      const expected = await reader.getPlayerRating(player, asOf);
      fakeDb.ops = [];

      const hold = deferred();
      let replay: Promise<void> | null = null;
      fakeDb.beforeOp = async (op) => {
        if (op === 'Rating.findOne' && !replay) {
          replay = service.recomputeRatings();
          await settle();
          expect(fakeDb.ops).toEqual(['MatchResult.find']);
          await hold.promise;
        }
      };
      const read = reader.getPlayerRating(player, asOf);
      await settle();
      hold.resolve();

      await expect(read).resolves.toEqual(expected);
      await replay;
      expect(fakeDb.ops).toEqual(['MatchResult.find', 'Rating.findOne', 'Rating.deleteMany', 'Rating.insertMany']);
    });
  });

  describe('decay', () => {
    const first = makeMatchResult({
      matchId: 'd1',
      completedAt: new Date('2026-01-01T12:00:00.000Z'),
      winningTeam: 1,
      team1: ['a'],
      team2: ['b'],
    });
    const monthLater = makeMatchResult({
      matchId: 'd2',
      completedAt: new Date(first.completedAt.getTime() + 30 * MS_PER_DAY),
      winningTeam: 1,
      team1: ['a'],
      team2: ['b'],
    });

    async function replayAt(now: string): Promise<IRating[]> {
      jest.useFakeTimers({ now: new Date(now), doNotFake: ['nextTick', 'queueMicrotask'] });
      expect(Date.now()).toBe(new Date(now).getTime());
      await service.recomputeRatings();
      return ratingRows();
    }

    test('is computed from each result’s completedAt, not from the time of the replay', async () => {
      await playLive(service, [first, monthLater]);
      const live = ratingRows();

      const soonAfter = await replayAt('2026-02-01T00:00:00.000Z');
      const yearsAfter = await replayAt('2031-06-15T00:00:00.000Z');

      expect(soonAfter).toEqual(live);
      expect(yearsAfter).toEqual(live);
      expect(yearsAfter.every((row) => row.date.getTime() <= monthLater.completedAt.getTime())).toBe(true);
    });

    test('is applied between a player’s matches, over exactly the stored gap', async () => {
      await playLive(service, [first, monthLater]);
      const winner = (matchId: string) => rowsOf(ratingRows(), matchId).find((row) => row.player === 'a')!;

      // 30 idle days at 2 displayed points/day (scale 20) = 3 ordinal points.
      expect(winner('d2').ordinalBefore).toBeCloseTo(winner('d1').ordinalAfter - 3, 9);

      // Same two results an hour apart: next to no decay.
      const hourLater = { ...monthLater, completedAt: new Date(first.completedAt.getTime() + 60 * 60 * 1000) };
      const close = await liveRows([first, hourLater]);
      const closeWinner = (matchId: string) => rowsOf(close, matchId).find((row) => row.player === 'a')!;
      expect(closeWinner('d2').ordinalBefore).toBeCloseTo(closeWinner('d1').ordinalAfter, 2);
    });

    test('only the current-rating read depends on the clock', async () => {
      await playLive(service, [first]);
      const stored = rowsOf(ratingRows(), 'd1').find((row) => row.player === 'a')!;

      jest.useFakeTimers({ now: first.completedAt, doNotFake: ['nextTick', 'queueMicrotask'] });
      await expect(service.getPlayerRating('a')).resolves.toEqual(stored.after);

      jest.setSystemTime(new Date(first.completedAt.getTime() + 30 * MS_PER_DAY));
      const decayed = await service.getPlayerRating('a');
      expect(decayed.mu - 3 * decayed.sigma).toBeCloseTo(stored.ordinalAfter - 3, 9);
      expect(ratingRows()).toEqual([stored, ...rowsOf(ratingRows(), 'd1').filter((row) => row.player !== 'a')]);
    });
  });
});
