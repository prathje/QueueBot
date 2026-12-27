/**
 * Characterisation tests for PlayerService: the in-memory player cache in front of the Player collection.
 * The Player model is an in-memory fake; `PlayerModel.fake.docs` is "the database".
 */
import { PlayerService, tournamentBlockJoinRefusal } from '../src/services/players';
import { Player } from '../src/models/Player';
import { createDeferred, flushPromises, silenceConsole } from './helpers/discord_fakes';
import { asFakeModel } from './helpers/model_fakes';

jest.mock('../src/models/Player', () => ({ Player: require('./helpers/model_fakes').createFakeModel() }));

const PlayerModel = asFakeModel(Player);

/** PlayerService is a singleton with a private cache: start every test with a fresh instance. */
function freshPlayerService(): PlayerService {
  (PlayerService as any).instance = undefined;
  return PlayerService.getInstance();
}

const inDatabase = (discordId: string) => PlayerModel.fake.docs.find((doc) => doc.discordId === discordId);
const seedDatabase = (discordId: string, state: object = {}) =>
  PlayerModel.fake.seed({
    discordId,
    username: `name-of-${discordId}`,
    currentQueues: [],
    currentMatch: null,
    ...state,
  });

/** The queue penalty state of a player who has none (also of one stored before the penalties existed). */
const NO_PENALTY = { queueBlockedUntil: null, queueBlockReason: null, readyMisses: 0, lastReadyMissAt: null };
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-03-01T12:00:00.000Z');
/** The stored penalty state with the dates in ms (the fake model stores dates the way JSON does). */
const penaltyInDatabase = (discordId: string) => {
  const doc = inDatabase(discordId);
  const time = (value: unknown) => (value == null ? null : new Date(value as string).getTime());
  return {
    queueBlockedUntil: time(doc?.queueBlockedUntil),
    queueBlockReason: doc?.queueBlockReason ?? null,
    readyMisses: doc?.readyMisses ?? 0,
    lastReadyMissAt: time(doc?.lastReadyMissAt),
  };
};

describe('PlayerService', () => {
  let service: PlayerService;

  beforeEach(() => {
    silenceConsole();
    PlayerModel.fake.reset();
    service = freshPlayerService();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('is a singleton', () => {
    expect(PlayerService.getInstance()).toBe(service);
  });

  describe('getOrCreatePlayer', () => {
    it('creates and stores a player that is not known yet, without queues or match', async () => {
      const player = await service.getOrCreatePlayer('p1', 'alice');

      expect(player).toEqual({
        discordId: 'p1',
        username: 'alice',
        currentQueues: [],
        currentMatch: null,
        ...NO_PENALTY,
      });
      expect(inDatabase('p1')).toMatchObject({ discordId: 'p1', username: 'alice', currentQueues: [] });
    });

    it('loads an existing player from the database with their queues and match', async () => {
      seedDatabase('p1', { username: 'alice', currentQueues: ['q1'], currentMatch: 'm1' });

      const player = await service.getOrCreatePlayer('p1', 'alice');

      expect(player).toEqual({
        discordId: 'p1',
        username: 'alice',
        currentQueues: ['q1'],
        currentMatch: 'm1',
        ...NO_PENALTY,
      });
      expect(PlayerModel.fake.docs).toHaveLength(1);
      expect(PlayerModel.fake.save).not.toHaveBeenCalled();
    });

    it('answers from its cache after the first call', async () => {
      const first = await service.getOrCreatePlayer('p1', 'alice');
      PlayerModel.findOne.mockClear();

      const second = await service.getOrCreatePlayer('p1', 'alice');

      expect(second).toBe(first);
      expect(PlayerModel.findOne).not.toHaveBeenCalled();
      expect(PlayerModel.fake.docs).toHaveLength(1);
    });

    it('stores a changed username', async () => {
      seedDatabase('p1', { username: 'alice' });

      const player = await service.getOrCreatePlayer('p1', 'alice2');

      expect(player.username).toBe('alice2');
      expect(inDatabase('p1')?.username).toBe('alice2');
    });

    it('keeps the old username, in memory and in the database, when storing the new one fails', async () => {
      seedDatabase('p1', { username: 'alice' });
      const error = new Error('database unavailable');
      PlayerModel.updateOne.mockRejectedValueOnce(error);

      await expect(service.getOrCreatePlayer('p1', 'alice2')).rejects.toBe(error);

      expect((await service.getPlayer('p1'))?.username).toBe('alice');
      expect(inDatabase('p1')?.username).toBe('alice');
    });

    it('rejects when the database fails, and does not cache anything', async () => {
      const error = new Error('database unavailable');
      PlayerModel.findOne.mockRejectedValueOnce(error);

      await expect(service.getOrCreatePlayer('p1', 'alice')).rejects.toBe(error);

      await expect(service.getOrCreatePlayer('p1', 'alice')).resolves.toMatchObject({ discordId: 'p1' });
    });
  });

  describe('getPlayer', () => {
    it('returns null for a player that does not exist, without creating one', async () => {
      await expect(service.getPlayer('nobody')).resolves.toBeNull();
      expect(PlayerModel.fake.docs).toHaveLength(0);
    });

    it('loads a player from the database once and caches it', async () => {
      seedDatabase('p1', { currentMatch: 'm1' });

      const first = await service.getPlayer('p1');
      const second = await service.getPlayer('p1');

      expect(first).toMatchObject({ discordId: 'p1', currentMatch: 'm1' });
      expect(second).toBe(first);
      expect(PlayerModel.findOne).toHaveBeenCalledTimes(1);
    });

    it('returns null instead of rejecting when the database fails', async () => {
      PlayerModel.findOne.mockRejectedValueOnce(new Error('database unavailable'));

      await expect(service.getPlayer('p1')).resolves.toBeNull();
    });
  });

  describe('queues', () => {
    it('adds a player to queues, in memory and in the database', async () => {
      await service.getOrCreatePlayer('p1', 'alice');

      await service.addPlayerToQueue('p1', 'q1');
      await service.addPlayerToQueue('p1', 'q2');

      expect(service.isPlayerInQueue('p1', 'q1')).toBe(true);
      expect(service.isPlayerInQueue('p1', 'q2')).toBe(true);
      expect(service.isPlayerInQueue('p1', 'q3')).toBe(false);
      expect(inDatabase('p1')?.currentQueues).toEqual(['q1', 'q2']);
    });

    it('does not add a player to the same queue twice', async () => {
      await service.getOrCreatePlayer('p1', 'alice');

      await service.addPlayerToQueue('p1', 'q1');
      await service.addPlayerToQueue('p1', 'q1');

      expect(inDatabase('p1')?.currentQueues).toEqual(['q1']);
    });

    it('removes a player from one queue and leaves the others', async () => {
      seedDatabase('p1', { currentQueues: ['q1', 'q2'] });

      await service.removePlayerFromQueue('p1', 'q1');

      expect(service.isPlayerInQueue('p1', 'q1')).toBe(false);
      expect(service.isPlayerInQueue('p1', 'q2')).toBe(true);
      expect(inDatabase('p1')?.currentQueues).toEqual(['q2']);
    });

    it('accepts removing a player from a queue they are not in', async () => {
      seedDatabase('p1', { currentQueues: ['q2'] });

      await expect(service.removePlayerFromQueue('p1', 'q1')).resolves.toBeUndefined();

      expect(inDatabase('p1')?.currentQueues).toEqual(['q2']);
      expect(PlayerModel.updateOne).not.toHaveBeenCalled();
    });

    it('does not write when adding a player to a queue they are already in', async () => {
      seedDatabase('p1', { currentQueues: ['q1'] });

      await service.addPlayerToQueue('p1', 'q1');

      expect(PlayerModel.updateOne).not.toHaveBeenCalled();
    });

    it('leaves the player out of the queue, in memory and in the database, when the write of a join fails', async () => {
      seedDatabase('p1', { currentQueues: ['q2'] });
      const error = new Error('database unavailable');
      PlayerModel.updateOne.mockRejectedValueOnce(error);

      await expect(service.addPlayerToQueue('p1', 'q1')).rejects.toBe(error);

      expect(service.isPlayerInQueue('p1', 'q1')).toBe(false);
      expect(service.getPlayersInQueue('q1')).toEqual([]);
      expect(service.isPlayerInQueue('p1', 'q2')).toBe(true);
      expect(inDatabase('p1')?.currentQueues).toEqual(['q2']);
    });

    it('leaves the player in the queue, in memory and in the database, when the write of a leave fails', async () => {
      seedDatabase('p1', { currentQueues: ['q1', 'q2'] });
      const error = new Error('database unavailable');
      PlayerModel.updateOne.mockRejectedValueOnce(error);

      await expect(service.removePlayerFromQueue('p1', 'q1')).rejects.toBe(error);

      expect(service.getPlayersInQueue('q1')).toEqual(['p1']);
      expect(inDatabase('p1')?.currentQueues).toEqual(['q1', 'q2']);
    });

    it('shows a join in the cache while its write is still on the way', async () => {
      await service.getOrCreatePlayer('p1', 'alice');

      const joining = service.addPlayerToQueue('p1', 'q1');
      await Promise.resolve();
      await Promise.resolve();

      expect(service.isPlayerInQueue('p1', 'q1')).toBe(true);
      await joining;
    });

    it('loses no update when several changes of one player run at the same time', async () => {
      await service.getOrCreatePlayer('p1', 'alice');

      await Promise.all([
        service.addPlayerToQueue('p1', 'q1'),
        service.addPlayerToQueue('p1', 'q2'),
        service.addPlayerToQueue('p1', 'q3'),
        service.removePlayerFromQueue('p1', 'q1'),
      ]);

      expect(service.getPlayersInQueue('q1')).toEqual([]);
      expect((await service.getPlayer('p1'))?.currentQueues).toEqual(['q2', 'q3']);
      expect(inDatabase('p1')?.currentQueues).toEqual(['q2', 'q3']);
    });

    it('keeps memory and database in step when one of several concurrent changes fails', async () => {
      await service.getOrCreatePlayer('p1', 'alice');
      PlayerModel.updateOne.mockClear();
      const error = new Error('database unavailable');
      PlayerModel.updateOne.mockRejectedValueOnce(error);

      const results = await Promise.allSettled([
        service.addPlayerToQueue('p1', 'q1'),
        service.addPlayerToQueue('p1', 'q2'),
        service.addPlayerToQueue('p1', 'q3'),
      ]);

      expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
      expect((await service.getPlayer('p1'))?.currentQueues).toEqual(['q2', 'q3']);
      expect(inDatabase('p1')?.currentQueues).toEqual(['q2', 'q3']);
    });

    it('throws for an unknown player', async () => {
      await expect(service.addPlayerToQueue('nobody', 'q1')).rejects.toThrow('Player not found');
      await expect(service.removePlayerFromQueue('nobody', 'q1')).rejects.toThrow('Player not found');
    });

    it('lists the players of a queue', async () => {
      for (const id of ['p1', 'p2', 'p3']) await service.getOrCreatePlayer(id, id);
      await service.addPlayerToQueue('p1', 'q1');
      await service.addPlayerToQueue('p3', 'q1');
      await service.addPlayerToQueue('p2', 'q2');

      expect(service.getPlayersInQueue('q1')).toEqual(['p1', 'p3']);
      expect(service.getPlayersInQueue('q2')).toEqual(['p2']);
      expect(service.getPlayersInQueue('q3')).toEqual([]);
    });

    describe('the order of the players of a queue', () => {
      const known = async (...ids: string[]) => {
        for (const id of ids) await service.getOrCreatePlayer(id, id);
      };
      const join = async (...ids: string[]) => {
        for (const id of ids) await service.addPlayerToQueue(id, 'q1');
      };

      it('is the order of joining, not the order in which the players became known', async () => {
        await known('p1', 'p2', 'p3', 'p4');

        await join('p3', 'p1', 'p4', 'p2');

        expect(service.getPlayersInQueue('q1')).toEqual(['p3', 'p1', 'p4', 'p2']);
      });

      it('is kept per queue', async () => {
        await known('p1', 'p2');
        await service.addPlayerToQueue('p1', 'q1');
        await service.addPlayerToQueue('p2', 'q1');
        await service.addPlayerToQueue('p2', 'q2');
        await service.addPlayerToQueue('p1', 'q2');

        expect(service.getPlayersInQueue('q1')).toEqual(['p1', 'p2']);
        expect(service.getPlayersInQueue('q2')).toEqual(['p2', 'p1']);
      });

      it('puts a player who leaves and joins again at the end', async () => {
        await known('p1', 'p2', 'p3');
        await join('p1', 'p2', 'p3');

        await service.removePlayerFromQueue('p1', 'q1');
        await join('p1');

        expect(service.getPlayersInQueue('q1')).toEqual(['p2', 'p3', 'p1']);
      });

      it('is not disturbed by what other players do', async () => {
        await known('p1', 'p2', 'p3', 'p4', 'p5');
        await join('p1', 'p2', 'p3', 'p4');

        await service.removePlayerFromQueue('p2', 'q1');
        await service.addPlayerToQueue('p4', 'q2');
        await service.getOrCreatePlayer('p3', 'renamed');
        await join('p5', 'p2');
        await service.onPlayersFoundMatch(['p5'], 'm1');

        expect(service.getPlayersInQueue('q1')).toEqual(['p1', 'p3', 'p4', 'p2']);
      });

      it('ignores a second join of a player who is already waiting: they keep their place', async () => {
        await known('p1', 'p2');
        await join('p1', 'p2');

        await join('p1');

        expect(service.getPlayersInQueue('q1')).toEqual(['p1', 'p2']);
      });

      it('follows the order in which simultaneous joins were made', async () => {
        await known('p1', 'p2', 'p3');

        await Promise.all(['p2', 'p3', 'p1'].map((id) => service.addPlayerToQueue(id, 'q1')));

        expect(service.getPlayersInQueue('q1')).toEqual(['p2', 'p3', 'p1']);
      });

      it('keeps the place of a player whose leave could not be stored', async () => {
        await known('p1', 'p2', 'p3');
        await join('p1', 'p2', 'p3');
        PlayerModel.updateOne.mockRejectedValueOnce(new Error('database unavailable'));

        await expect(service.removePlayerFromQueue('p1', 'q1')).rejects.toThrow('database unavailable');

        expect(service.getPlayersInQueue('q1')).toEqual(['p1', 'p2', 'p3']);
      });

      it('does not let a join that could not be stored take a place', async () => {
        await known('p1', 'p2');
        PlayerModel.updateOne.mockRejectedValueOnce(new Error('database unavailable'));
        await expect(service.addPlayerToQueue('p1', 'q1')).rejects.toThrow('database unavailable');

        await join('p2', 'p1');

        expect(service.getPlayersInQueue('q1')).toEqual(['p2', 'p1']);
      });

      it('starts afresh after resetAllPlayers', async () => {
        await known('p1', 'p2');
        await join('p1', 'p2');

        await service.resetAllPlayers();
        await known('p1', 'p2');
        await join('p2', 'p1');

        expect(service.getPlayersInQueue('q1')).toEqual(['p2', 'p1']);
      });

      it('puts a player who was loaded already waiting (no join seen) before those who joined', async () => {
        seedDatabase('old', { currentQueues: ['q1'] });
        await known('p1');
        await join('p1');

        await service.getPlayer('old');

        expect(service.getPlayersInQueue('q1')).toEqual(['old', 'p1']);
      });
    });

    // Current behaviour: the queue lookups are synchronous and only look at the cache.
    it('only knows about queue members that have been loaded into the cache', async () => {
      seedDatabase('p1', { currentQueues: ['q1'] });

      expect(service.isPlayerInQueue('p1', 'q1')).toBe(false);
      expect(service.getPlayersInQueue('q1')).toEqual([]);

      await service.getPlayer('p1');

      expect(service.isPlayerInQueue('p1', 'q1')).toBe(true);
      expect(service.getPlayersInQueue('q1')).toEqual(['p1']);
    });
  });

  describe('onPlayersFoundMatch', () => {
    it('takes the players out of all their queues and puts them into the match', async () => {
      seedDatabase('p1', { currentQueues: ['q1', 'q2'] });
      seedDatabase('p2', { currentQueues: ['q1'] });
      seedDatabase('p3', { currentQueues: ['q1'] });

      await service.onPlayersFoundMatch(['p1', 'p2'], 'm1');

      for (const id of ['p1', 'p2']) {
        expect(inDatabase(id)).toMatchObject({ currentQueues: [], currentMatch: 'm1' });
        expect(service.isPlayerInMatch(id)).toBe(true);
        expect(service.isPlayerInQueue(id, 'q1')).toBe(false);
      }
      // Players who are not part of the match are untouched.
      expect(inDatabase('p3')).toMatchObject({ currentQueues: ['q1'], currentMatch: null });
    });

    it('refuses a player who is in another match: that mark stays, and nobody after them is touched', async () => {
      seedDatabase('p1', { currentQueues: ['q1'] });
      seedDatabase('p2', { currentMatch: 'other' });
      seedDatabase('p3', { currentQueues: ['q1'] });

      await expect(service.onPlayersFoundMatch(['p1', 'p2', 'p3'], 'm1')).rejects.toMatchObject({
        name: 'PlayerTakenError',
        playerId: 'p2',
        takenBy: 'other',
      });

      expect(inDatabase('p2')).toMatchObject({ currentMatch: 'other' });
      expect(inDatabase('p3')).toMatchObject({ currentQueues: ['q1'], currentMatch: null });
      // The caller releases who was marked; the same match again is no conflict.
      await service.onPlayersFoundMatch(['p1'], 'm1');
      expect(await service.clearPlayerMatch('p1', 'm1')).toBe(true);
      expect(await service.clearPlayerMatch('p2', 'm1')).toBe(false);
      expect(service.isPlayerInMatch('p2')).toBe(true);
    });

    it('skips ids it does not know and still handles the rest', async () => {
      seedDatabase('p1', { currentQueues: ['q1'] });

      await expect(service.onPlayersFoundMatch(['nobody', 'p1'], 'm1')).resolves.toBeUndefined();

      expect(inDatabase('p1')).toMatchObject({ currentQueues: [], currentMatch: 'm1' });
      expect(inDatabase('nobody')).toBeUndefined();
    });

    it('tells every queue that lost a player to refresh, once', async () => {
      seedDatabase('p1', { currentQueues: ['q1', 'q2'] });
      seedDatabase('p2', { currentQueues: ['q1'] });
      const refresh = { q1: jest.fn(async () => {}), q2: jest.fn(async () => {}), q3: jest.fn(async () => {}) };
      service.registerQueueUpdateCallback('q1', refresh.q1);
      service.registerQueueUpdateCallback('q2', refresh.q2);
      service.registerQueueUpdateCallback('q3', refresh.q3);

      await service.onPlayersFoundMatch(['p1', 'p2'], 'm1');

      expect(refresh.q1).toHaveBeenCalledTimes(1);
      expect(refresh.q2).toHaveBeenCalledTimes(1);
      expect(refresh.q3).not.toHaveBeenCalled();
    });

    it('does not notify unregistered queues, and survives a queue refresh that fails', async () => {
      seedDatabase('p1', { currentQueues: ['q1', 'q2'] });
      const q1 = jest.fn(async () => {
        throw new Error('refresh failed');
      });
      const q2 = jest.fn(async () => {});
      service.registerQueueUpdateCallback('q1', q1);
      service.registerQueueUpdateCallback('q2', q2);
      service.unregisterQueueUpdateCallback('q2');

      await expect(service.onPlayersFoundMatch(['p1'], 'm1')).resolves.toBeUndefined();

      expect(q1).toHaveBeenCalledTimes(1);
      expect(q2).not.toHaveBeenCalled();
      expect(inDatabase('p1')?.currentMatch).toBe('m1');
    });

    it('rejects when a write fails and leaves that player as they were, in memory and in the database', async () => {
      seedDatabase('p1', { currentQueues: ['q1'] });
      seedDatabase('p2', { currentQueues: ['q1', 'q2'] });
      const error = new Error('database unavailable');
      PlayerModel.updateOne.mockResolvedValueOnce({}).mockRejectedValueOnce(error);

      await expect(service.onPlayersFoundMatch(['p1', 'p2'], 'm1')).rejects.toBe(error);

      // p2, whose write failed, is still waiting in both queues and in no match.
      expect(service.isPlayerInMatch('p2')).toBe(false);
      expect(service.getPlayersInQueue('q2')).toEqual(['p2']);
      expect(inDatabase('p2')).toMatchObject({ currentQueues: ['q1', 'q2'], currentMatch: null });
    });
  });

  describe('setPlayerMatch / isPlayerInMatch', () => {
    it('sets and clears the current match, in memory and in the database', async () => {
      await service.getOrCreatePlayer('p1', 'alice');
      expect(service.isPlayerInMatch('p1')).toBe(false);

      await service.setPlayerMatch('p1', 'm1');
      expect(service.isPlayerInMatch('p1')).toBe(true);
      expect(inDatabase('p1')?.currentMatch).toBe('m1');

      await service.setPlayerMatch('p1', null);
      expect(service.isPlayerInMatch('p1')).toBe(false);
      expect(inDatabase('p1')?.currentMatch).toBeNull();
    });

    it('overwrites whatever match the player was in before', async () => {
      seedDatabase('p1', { currentMatch: 'm1' });

      await service.setPlayerMatch('p1', 'm2');

      expect(inDatabase('p1')?.currentMatch).toBe('m2');
    });

    it('keeps the queues of the player', async () => {
      seedDatabase('p1', { currentQueues: ['q1'] });

      await service.setPlayerMatch('p1', 'm1');

      expect(inDatabase('p1')).toMatchObject({ currentQueues: ['q1'], currentMatch: 'm1' });
    });

    // MatchHandler.closeMatch uses clearPlayerMatch instead, which does not throw for unknown players.
    it('throws for an unknown player, also when clearing', async () => {
      await expect(service.setPlayerMatch('nobody', 'm1')).rejects.toThrow('Player not found');
      await expect(service.setPlayerMatch('nobody', null)).rejects.toThrow('Player not found');
      expect(PlayerModel.fake.docs).toHaveLength(0);
    });

    it('reports false for a player it has never seen', () => {
      expect(service.isPlayerInMatch('nobody')).toBe(false);
    });

    // Current behaviour: like the queue lookups, this is synchronous and only looks at the cache.
    it('reports false for a player who is in a match in the database but not loaded into the cache', async () => {
      seedDatabase('p1', { currentMatch: 'm1' });

      expect(service.isPlayerInMatch('p1')).toBe(false);

      await service.getPlayer('p1');
      expect(service.isPlayerInMatch('p1')).toBe(true);
    });

    it('rejects when the write fails, and leaves the cached player as it is in the database', async () => {
      await service.getOrCreatePlayer('p1', 'alice');
      const error = new Error('database unavailable');
      PlayerModel.updateOne.mockRejectedValueOnce(error);

      await expect(service.setPlayerMatch('p1', 'm1')).rejects.toBe(error);

      expect(service.isPlayerInMatch('p1')).toBe(false);
      expect(inDatabase('p1')?.currentMatch).toBeNull();
    });
  });

  describe('clearPlayerMatch', () => {
    it('clears the match when the player is in exactly that match, in memory and in the database', async () => {
      seedDatabase('p1', { currentQueues: ['q1'], currentMatch: 'm1' });

      await expect(service.clearPlayerMatch('p1', 'm1')).resolves.toBe(true);

      expect(service.isPlayerInMatch('p1')).toBe(false);
      expect(inDatabase('p1')).toMatchObject({ currentQueues: ['q1'], currentMatch: null });
    });

    it('leaves a player who is in a different match alone', async () => {
      seedDatabase('p1', { currentMatch: 'm2' });

      await expect(service.clearPlayerMatch('p1', 'm1')).resolves.toBe(false);

      expect(service.isPlayerInMatch('p1')).toBe(true);
      expect(inDatabase('p1')?.currentMatch).toBe('m2');
      expect(PlayerModel.updateOne).not.toHaveBeenCalled();
    });

    it('does nothing for a player who is in no match', async () => {
      seedDatabase('p1');

      await expect(service.clearPlayerMatch('p1', 'm1')).resolves.toBe(false);

      expect(PlayerModel.updateOne).not.toHaveBeenCalled();
    });

    it('does nothing, and does not throw, for an unknown player', async () => {
      await expect(service.clearPlayerMatch('nobody', 'm1')).resolves.toBe(false);

      expect(PlayerModel.fake.docs).toHaveLength(0);
    });

    it('rejects when the write fails', async () => {
      seedDatabase('p1', { currentMatch: 'm1' });
      const error = new Error('database unavailable');
      PlayerModel.updateOne.mockRejectedValueOnce(error);

      await expect(service.clearPlayerMatch('p1', 'm1')).rejects.toBe(error);
    });

    it('keeps the player in the match, in memory and in the database, when the write fails', async () => {
      seedDatabase('p1', { currentMatch: 'm1' });
      PlayerModel.updateOne.mockRejectedValueOnce(new Error('database unavailable'));

      await expect(service.clearPlayerMatch('p1', 'm1')).rejects.toThrow('database unavailable');

      expect(service.isPlayerInMatch('p1')).toBe(true);
      expect(inDatabase('p1')?.currentMatch).toBe('m1');
    });
  });

  describe('forgetPlayerMatch', () => {
    it('releases a cached player from exactly that match without writing; the next write stores it', async () => {
      seedDatabase('p1', { currentMatch: 'm1' });
      await service.getPlayer('p1');

      expect(service.forgetPlayerMatch('p1', 'm2')).toBe(false);
      expect(service.isPlayerInMatch('p1')).toBe(true);
      expect(service.forgetPlayerMatch('p1', 'm1')).toBe(true);

      expect(service.isPlayerInMatch('p1')).toBe(false);
      expect(PlayerModel.updateOne).not.toHaveBeenCalled();
      expect(inDatabase('p1')?.currentMatch).toBe('m1');

      await service.addPlayerToQueue('p1', 'q1');
      expect(inDatabase('p1')).toMatchObject({ currentQueues: ['q1'], currentMatch: null });
    });

    it('does nothing for a player it has not loaded', () => {
      seedDatabase('p1', { currentMatch: 'm1' });

      expect(service.forgetPlayerMatch('p1', 'm1')).toBe(false);
      expect(service.forgetPlayerMatch('nobody', 'm1')).toBe(false);
    });
  });

  describe('resetAllPlayers', () => {
    it('clears queues and match of every player in the database and reports how many', async () => {
      seedDatabase('p1', { currentQueues: ['q1'], currentMatch: 'm1' });
      seedDatabase('p2', { currentQueues: ['q1', 'q2'] });
      seedDatabase('p3');

      const count = await service.resetAllPlayers();

      expect(count).toBe(3);
      for (const id of ['p1', 'p2', 'p3']) {
        expect(inDatabase(id)).toMatchObject({ discordId: id, currentQueues: [], currentMatch: null });
      }
    });

    it('forgets its cached players, so nobody is in a queue or match afterwards', async () => {
      seedDatabase('p1', { currentQueues: ['q1'], currentMatch: 'm1' });
      await service.getPlayer('p1');
      expect(service.isPlayerInMatch('p1')).toBe(true);

      await service.resetAllPlayers();

      expect(service.isPlayerInMatch('p1')).toBe(false);
      expect(service.isPlayerInQueue('p1', 'q1')).toBe(false);
      expect(service.getPlayersInQueue('q1')).toEqual([]);
      await expect(service.getPlayer('p1')).resolves.toMatchObject({ currentQueues: [], currentMatch: null });
    });

    it('keeps the usernames', async () => {
      seedDatabase('p1', { username: 'alice', currentMatch: 'm1' });

      await service.resetAllPlayers();

      expect(inDatabase('p1')?.username).toBe('alice');
    });

    it('returns 0 instead of rejecting when the database fails', async () => {
      PlayerModel.updateMany.mockRejectedValueOnce(new Error('database unavailable'));

      await expect(service.resetAllPlayers()).resolves.toBe(0);
    });

    it('keeps the queue penalties: a restart is no way out of a ban', async () => {
      seedDatabase('p1', { currentQueues: ['q1'] });
      await service.getPlayer('p1');
      await service.penalizeReadyMiss('p1', NOW);
      await service.penalizeReadyMiss('p1', NOW + HOUR);
      const before = penaltyInDatabase('p1');

      await service.resetAllPlayers();

      expect(penaltyInDatabase('p1')).toEqual(before);
      expect(before).toEqual({
        queueBlockedUntil: NOW + HOUR + 5 * MINUTE,
        queueBlockReason: 'ready_miss',
        readyMisses: 2,
        lastReadyMissAt: NOW + HOUR,
      });
      // The cache is empty after the reset; the block is back as soon as the player is loaded.
      expect(service.getQueueBlock('p1', NOW + HOUR)).toBeNull();
      await service.getOrCreatePlayer('p1', 'name-of-p1');
      expect(service.getQueueBlock('p1', NOW + HOUR)).toEqual({
        until: new Date(NOW + HOUR + 5 * MINUTE),
        reason: 'ready_miss',
      });
    });
  });

  describe('queue penalties', () => {
    describe('getQueueBlock', () => {
      it('is null for an unknown player and for a player without a block', async () => {
        seedDatabase('p1');
        await service.getPlayer('p1');

        expect(service.getQueueBlock('nobody', NOW)).toBeNull();
        expect(service.getQueueBlock('p1', NOW)).toBeNull();
      });

      it('is the block until it has run out', async () => {
        seedDatabase('p1');
        await service.penalizeReadyMiss('p1', NOW);

        expect(service.getQueueBlock('p1', NOW)).toEqual({ until: new Date(NOW + MINUTE), reason: 'ready_miss' });
        expect(service.getQueueBlock('p1', NOW + MINUTE - 1)).not.toBeNull();
        expect(service.getQueueBlock('p1', NOW + MINUTE)).toBeNull();
      });

      it('uses the current time by default', async () => {
        seedDatabase('p1');
        await service.penalizeReadyMiss('p1');

        expect(service.getQueueBlock('p1')).not.toBeNull();
        expect(service.getQueueBlock('p1', Date.now() + MINUTE + 1000)).toBeNull();
      });

      it.each([
        ['getOrCreatePlayer', (id: string) => service.getOrCreatePlayer(id, `name-of-${id}`)],
        ['getPlayer', (id: string) => service.getPlayer(id)],
      ])('is found for a stored player once %s has loaded them', async (_name, load) => {
        seedDatabase('p1', {
          queueBlockedUntil: new Date(NOW + HOUR),
          queueBlockReason: 'ready_miss',
          readyMisses: 4,
          lastReadyMissAt: new Date(NOW),
        });
        expect(service.getQueueBlock('p1', NOW)).toBeNull();

        const player = await load('p1');

        expect(service.getQueueBlock('p1', NOW)).toEqual({ until: new Date(NOW + HOUR), reason: 'ready_miss' });
        expect(player).toMatchObject({
          queueBlockedUntil: new Date(NOW + HOUR),
          readyMisses: 4,
          lastReadyMissAt: new Date(NOW),
        });
      });

      it.each([
        ['getOrCreatePlayer', (id: string) => service.getOrCreatePlayer(id, `name-of-${id}`)],
        ['getPlayer', (id: string) => service.getPlayer(id)],
      ])('%s gives a player stored before the penalties existed a clean record', async (_name, load) => {
        seedDatabase('p1');

        expect(await load('p1')).toMatchObject(NO_PENALTY);
      });
    });

    describe('penalizeReadyMiss', () => {
      it('counts the miss, bans the player and stores both', async () => {
        seedDatabase('p1');

        const block = await service.penalizeReadyMiss('p1', NOW);

        expect(block).toEqual({ until: new Date(NOW + MINUTE), reason: 'ready_miss' });
        expect(penaltyInDatabase('p1')).toEqual({
          queueBlockedUntil: NOW + MINUTE,
          queueBlockReason: 'ready_miss',
          readyMisses: 1,
          lastReadyMissAt: NOW,
        });
      });

      it('bans longer with every miss in a row, and starts over after a day without one', async () => {
        seedDatabase('p1');
        const bans: number[] = [];
        let at = NOW;
        for (let miss = 0; miss < 5; miss++) {
          at += 2 * HOUR;
          const block = await service.penalizeReadyMiss('p1', at);
          bans.push((block!.until.getTime() - at) / MINUTE);
        }
        at += 24 * HOUR;
        const afterADay = await service.penalizeReadyMiss('p1', at);

        expect(bans).toEqual([1, 5, 30, 60, 60]);
        expect(afterADay!.until.getTime() - at).toBe(MINUTE);
        expect(penaltyInDatabase('p1').readyMisses).toBe(1);
      });

      it('takes the player out of the queues they are in and tells those queues', async () => {
        seedDatabase('p1', { currentQueues: ['q1', 'q2'] });
        const updated: string[] = [];
        service.registerQueueUpdateCallback('q1', async () => void updated.push('q1'));
        service.registerQueueUpdateCallback('q2', async () => void updated.push('q2'));
        service.registerQueueUpdateCallback('q3', async () => void updated.push('q3'));

        await service.penalizeReadyMiss('p1', NOW);

        expect(inDatabase('p1')?.currentQueues).toEqual([]);
        expect(service.getPlayersInQueue('q1')).toEqual([]);
        expect(updated).toEqual(['q1', 'q2']);
      });

      it('leaves the match of the player alone', async () => {
        seedDatabase('p1', { currentMatch: 'm1' });

        await service.penalizeReadyMiss('p1', NOW);

        expect(inDatabase('p1')?.currentMatch).toBe('m1');
        expect(service.isPlayerInMatch('p1')).toBe(true);
      });

      it('never shortens a block that already runs longer, but still counts the miss', async () => {
        seedDatabase('p1', { queueBlockedUntil: new Date(NOW + 2 * HOUR), queueBlockReason: 'ready_miss' });

        const block = await service.penalizeReadyMiss('p1', NOW);

        expect(block?.until).toEqual(new Date(NOW + 2 * HOUR));
        expect(penaltyInDatabase('p1')).toMatchObject({ queueBlockedUntil: NOW + 2 * HOUR, readyMisses: 1 });
      });

      it('returns null for a player nobody knows, and stores nothing', async () => {
        await expect(service.penalizeReadyMiss('nobody', NOW)).resolves.toBeNull();

        expect(PlayerModel.fake.docs).toEqual([]);
        expect(PlayerModel.updateOne).not.toHaveBeenCalled();
      });

      it('is undone when it cannot be stored: no ban, no miss, still in the queue', async () => {
        seedDatabase('p1', { currentQueues: ['q1'] });
        await service.penalizeReadyMiss('p1', NOW);
        await service.addPlayerToQueue('p1', 'q1');
        const before = penaltyInDatabase('p1');
        const error = new Error('database unavailable');
        PlayerModel.updateOne.mockRejectedValueOnce(error);

        await expect(service.penalizeReadyMiss('p1', NOW + HOUR)).rejects.toBe(error);

        expect(penaltyInDatabase('p1')).toEqual(before);
        expect(service.getQueueBlock('p1', NOW + HOUR)).toBeNull();
        expect(await service.getPlayer('p1')).toMatchObject({ readyMisses: 1, currentQueues: ['q1'] });
        // The next miss is the second one, not the third.
        const block = await service.penalizeReadyMiss('p1', NOW + HOUR);
        expect(block?.until).toEqual(new Date(NOW + HOUR + 5 * MINUTE));
      });

      it('counts two misses that are reported at the same time as two', async () => {
        seedDatabase('p1');
        await service.getPlayer('p1');

        await Promise.all([service.penalizeReadyMiss('p1', NOW), service.penalizeReadyMiss('p1', NOW + 1)]);

        expect(penaltyInDatabase('p1')).toMatchObject({ readyMisses: 2, queueBlockedUntil: NOW + 1 + 5 * MINUTE });
      });
    });

    describe('applyCancelCooldown', () => {
      it('blocks the player for a minute without counting a miss', async () => {
        seedDatabase('p1');

        const block = await service.applyCancelCooldown('p1', NOW);

        expect(block).toEqual({ until: new Date(NOW + MINUTE), reason: 'match_cancelled' });
        expect(penaltyInDatabase('p1')).toEqual({
          queueBlockedUntil: NOW + MINUTE,
          queueBlockReason: 'match_cancelled',
          readyMisses: 0,
          lastReadyMissAt: null,
        });
        expect(service.getQueueBlock('p1', NOW + MINUTE)).toBeNull();
      });

      it('does not escalate and takes the duration it is given', async () => {
        seedDatabase('p1');
        for (let i = 0; i < 5; i++) await service.applyCancelCooldown('p1', NOW + i * HOUR);

        expect(penaltyInDatabase('p1').queueBlockedUntil).toBe(NOW + 4 * HOUR + MINUTE);
        expect((await service.applyCancelCooldown('p1', NOW + 9 * HOUR, 5000))?.until).toEqual(
          new Date(NOW + 9 * HOUR + 5000),
        );
      });

      it('leaves a longer ban and the count of misses alone', async () => {
        seedDatabase('p1');
        await service.penalizeReadyMiss('p1', NOW);
        await service.penalizeReadyMiss('p1', NOW + 1);
        const before = penaltyInDatabase('p1');

        const block = await service.applyCancelCooldown('p1', NOW + 2);

        expect(block).toEqual({ until: new Date(NOW + 1 + 5 * MINUTE), reason: 'ready_miss' });
        expect(penaltyInDatabase('p1')).toEqual(before);
      });

      it('replaces a block that would end sooner, keeping the count of misses', async () => {
        seedDatabase('p1');
        await service.penalizeReadyMiss('p1', NOW);

        await service.applyCancelCooldown('p1', NOW + 30 * 1000);

        expect(penaltyInDatabase('p1')).toEqual({
          queueBlockedUntil: NOW + 30 * 1000 + MINUTE,
          queueBlockReason: 'match_cancelled',
          readyMisses: 1,
          lastReadyMissAt: NOW,
        });
      });

      it('returns null for a player nobody knows', async () => {
        await expect(service.applyCancelCooldown('nobody', NOW)).resolves.toBeNull();
      });

      it('is undone when it cannot be stored', async () => {
        seedDatabase('p1');
        await service.getPlayer('p1');
        const error = new Error('database unavailable');
        PlayerModel.updateOne.mockRejectedValueOnce(error);

        await expect(service.applyCancelCooldown('p1', NOW)).rejects.toBe(error);

        expect(service.getQueueBlock('p1', NOW)).toBeNull();
        expect(penaltyInDatabase('p1')).toEqual(NO_PENALTY);
      });
    });

    describe('clearQueuePenalties', () => {
      it('lifts a ban and forgets the missed ready-ups, in memory and in the database', async () => {
        seedDatabase('p1');
        await service.penalizeReadyMiss('p1', NOW);
        await service.penalizeReadyMiss('p1', NOW + 1);

        await expect(service.clearQueuePenalties('p1')).resolves.toBe(true);

        expect(service.getQueueBlock('p1', NOW + 2)).toBeNull();
        expect(penaltyInDatabase('p1')).toEqual(NO_PENALTY);
        // The next miss is a first miss again.
        expect((await service.penalizeReadyMiss('p1', NOW + 3))?.until).toEqual(new Date(NOW + 3 + MINUTE));
      });

      it('lifts a cooldown', async () => {
        seedDatabase('p1');
        await service.applyCancelCooldown('p1', NOW);

        await expect(service.clearQueuePenalties('p1')).resolves.toBe(true);

        expect(service.getQueueBlock('p1', NOW)).toBeNull();
      });

      it('forgets the misses of a player whose ban has already run out', async () => {
        seedDatabase('p1');
        await service.penalizeReadyMiss('p1', NOW);

        await expect(service.clearQueuePenalties('p1')).resolves.toBe(true);

        expect(penaltyInDatabase('p1')).toEqual(NO_PENALTY);
      });

      it('works for a stored player the service has not loaded yet', async () => {
        seedDatabase('p1', { queueBlockedUntil: new Date(NOW + HOUR), queueBlockReason: 'ready_miss', readyMisses: 3 });

        await expect(service.clearQueuePenalties('p1')).resolves.toBe(true);

        expect(penaltyInDatabase('p1')).toEqual(NO_PENALTY);
      });

      it('leaves queues and match of the player alone', async () => {
        seedDatabase('p1', { currentMatch: 'm1' });
        await service.applyCancelCooldown('p1', NOW);

        await service.clearQueuePenalties('p1');

        expect(inDatabase('p1')).toMatchObject({ currentMatch: 'm1', currentQueues: [] });
      });

      it('returns false and writes nothing when there is nothing to clear, or nobody', async () => {
        seedDatabase('p1');

        await expect(service.clearQueuePenalties('p1')).resolves.toBe(false);
        await expect(service.clearQueuePenalties('nobody')).resolves.toBe(false);

        expect(PlayerModel.updateOne).not.toHaveBeenCalled();
      });

      it('leaves the ban in place when it cannot be stored', async () => {
        seedDatabase('p1');
        await service.penalizeReadyMiss('p1', NOW);
        const before = penaltyInDatabase('p1');
        const error = new Error('database unavailable');
        PlayerModel.updateOne.mockRejectedValueOnce(error);

        await expect(service.clearQueuePenalties('p1')).rejects.toBe(error);

        expect(penaltyInDatabase('p1')).toEqual(before);
        expect(service.getQueueBlock('p1', NOW)).not.toBeNull();
      });
    });

    it('other changes of a player keep the penalties in memory and in the database', async () => {
      seedDatabase('p1');
      await service.penalizeReadyMiss('p1', NOW);
      const before = penaltyInDatabase('p1');

      await service.getOrCreatePlayer('p1', 'renamed');
      await service.addPlayerToQueue('p1', 'q1');
      await service.onPlayersFoundMatch(['p1'], 'm1');
      await service.clearPlayerMatch('p1', 'm1');

      expect(penaltyInDatabase('p1')).toEqual(before);
      expect(service.getQueueBlock('p1', NOW)).toEqual({ until: new Date(NOW + MINUTE), reason: 'ready_miss' });
    });
  });

  describe('tournament queue block', () => {
    const CUP = { tournamentId: 'cup', tournamentName: 'Test Cup' };
    const WEEKLY = { tournamentId: 'weekly', tournamentName: 'Weekly #3' };

    it('takes the players out of all their queues, in memory and in the database, and tells each queue once', async () => {
      seedDatabase('p1');
      seedDatabase('p2');
      seedDatabase('other');
      await service.addPlayerToQueue('p1', 'q1');
      await service.addPlayerToQueue('p1', 'q2');
      await service.addPlayerToQueue('p2', 'q1');
      await service.addPlayerToQueue('other', 'q1');
      const waiting: string[][] = [];
      const refreshQ1 = jest.fn(async () => void waiting.push(service.getPlayersInQueue('q1')));
      const refreshQ2 = jest.fn(async () => undefined);
      const refreshQ3 = jest.fn(async () => undefined);
      service.registerQueueUpdateCallback('q1', refreshQ1);
      service.registerQueueUpdateCallback('q2', refreshQ2);
      service.registerQueueUpdateCallback('q3', refreshQ3);

      await service.setTournamentBlock(['p1', 'p2'], CUP);

      expect(inDatabase('p1')?.currentQueues).toEqual([]);
      expect(inDatabase('p2')?.currentQueues).toEqual([]);
      // Told once, after everybody has left; who does not play the tournament keeps waiting.
      expect(waiting).toEqual([['other']]);
      expect(refreshQ2).toHaveBeenCalledTimes(1);
      expect(refreshQ3).not.toHaveBeenCalled();
    });

    it('leaves the match of a player alone', async () => {
      seedDatabase('p1');
      await service.setPlayerMatch('p1', 'm1');

      await service.setTournamentBlock(['p1'], CUP);

      expect(service.isPlayerInMatch('p1')).toBe(true);
      expect(inDatabase('p1')?.currentMatch).toBe('m1');
    });

    it('refuses to put a blocked player into a queue, and lets them in again once it is lifted', async () => {
      seedDatabase('p1');
      await service.setTournamentBlock(['p1'], CUP);

      await expect(service.addPlayerToQueue('p1', 'q1')).rejects.toThrow('plays a tournament');
      expect(service.isPlayerInQueue('p1', 'q1')).toBe(false);
      expect(inDatabase('p1')?.currentQueues).toEqual([]);

      service.clearTournamentBlock(['p1'], 'cup');
      await service.addPlayerToQueue('p1', 'q1');
      expect(service.getPlayersInQueue('q1')).toEqual(['p1']);
    });

    // BUG: addPlayerToQueue looks at the block before it waits for the running changes of the player, and
    // setTournamentBlock skips a player who is in no queue at that moment. A join that waits behind another change
    // (here: leaving the last queue) is then applied after the block was set, and the player waits in a queue.
    it('also keeps out a player whose join was still waiting for another change when the block came', async () => {
      seedDatabase('p1');
      await service.addPlayerToQueue('p1', 'q1');
      const written = createDeferred();
      PlayerModel.updateOne.mockImplementationOnce(() => written.promise);
      const leaving = service.removePlayerFromQueue('p1', 'q1');
      await flushPromises();
      const joining = service.addPlayerToQueue('p1', 'q2').catch(() => undefined);
      await flushPromises();

      const blocking = service.setTournamentBlock(['p1'], CUP);
      await flushPromises();
      written.resolve();
      await Promise.all([leaving, joining, blocking]);

      expect(service.isPlayerInQueue('p1', 'q2')).toBe(false);
    });

    it('tells which tournament blocks a player, and null for everybody else', async () => {
      await service.setTournamentBlock(['p1'], CUP);

      expect(service.getTournamentBlock('p1')).toEqual(CUP);
      expect(service.getTournamentBlock('p2')).toBeNull();
    });

    it('works by id for a player the service does not know, without creating one', async () => {
      await expect(service.setTournamentBlock(['stranger'], CUP)).resolves.toBeUndefined();

      expect(service.getTournamentBlock('stranger')).toEqual(CUP);
      expect(PlayerModel.fake.docs).toEqual([]);
    });

    it('is in place for everybody even when a player cannot be taken out of the queue', async () => {
      seedDatabase('p1');
      seedDatabase('p2');
      await service.addPlayerToQueue('p1', 'q1');
      await service.addPlayerToQueue('p2', 'q1');
      PlayerModel.updateOne.mockRejectedValueOnce(new Error('database unavailable'));

      await expect(service.setTournamentBlock(['p1', 'p2'], CUP)).resolves.toBeUndefined();

      expect(service.getTournamentBlockedPlayers('cup')).toEqual(['p1', 'p2']);
      expect(service.isPlayerInQueue('p2', 'q1')).toBe(false);
    });

    it('is only lifted by the tournament that set it, for the players named', async () => {
      await service.setTournamentBlock(['p1', 'p2'], CUP);

      service.clearTournamentBlock(['p1'], 'weekly');
      expect(service.getTournamentBlock('p1')).toEqual(CUP);

      service.clearTournamentBlock(['p1', 'nobody'], 'cup');
      expect(service.getTournamentBlock('p1')).toBeNull();
      expect(service.getTournamentBlock('p2')).toEqual(CUP);
    });

    it('is lifted for all players of a tournament at once, and those of another stay blocked', async () => {
      await service.setTournamentBlock(['p1', 'p2'], CUP);
      await service.setTournamentBlock(['p3'], WEEKLY);
      expect(service.getTournamentBlockedPlayers('cup')).toEqual(['p1', 'p2']);
      expect(service.getTournamentBlockedPlayers('weekly')).toEqual(['p3']);

      service.clearTournamentBlocksOf('cup');

      expect(service.getTournamentBlockedPlayers('cup')).toEqual([]);
      expect(service.getTournamentBlock('p1')).toBeNull();
      expect(service.getTournamentBlock('p3')).toEqual(WEEKLY);
    });

    it('is gone after resetAllPlayers: the tournament sets it again when it comes up', async () => {
      await service.setTournamentBlock(['p1'], CUP);

      await service.resetAllPlayers();

      expect(service.getTournamentBlock('p1')).toBeNull();
      expect(service.getTournamentBlockedPlayers('cup')).toEqual([]);
    });

    it('is explained to the player with the name of the tournament', () => {
      expect(tournamentBlockJoinRefusal(CUP)).toBe(
        'You are playing in the tournament **Test Cup**, so you cannot join a queue until it is over for you ' +
          '(it ends, or you withdraw from it).',
      );
    });
  });
});
