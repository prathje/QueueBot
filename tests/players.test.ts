/**
 * Characterisation tests for PlayerService: the in-memory player cache in front of the Player collection.
 * The Player model is an in-memory fake; `PlayerModel.fake.docs` is "the database".
 */
import { PlayerService } from '../src/services/players';
import { Player } from '../src/models/Player';
import { silenceConsole } from './helpers/discord_fakes';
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

      expect(player).toEqual({ discordId: 'p1', username: 'alice', currentQueues: [], currentMatch: null });
      expect(inDatabase('p1')).toMatchObject({ discordId: 'p1', username: 'alice', currentQueues: [] });
    });

    it('loads an existing player from the database with their queues and match', async () => {
      seedDatabase('p1', { username: 'alice', currentQueues: ['q1'], currentMatch: 'm1' });

      const player = await service.getOrCreatePlayer('p1', 'alice');

      expect(player).toEqual({ discordId: 'p1', username: 'alice', currentQueues: ['q1'], currentMatch: 'm1' });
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
  });
});
