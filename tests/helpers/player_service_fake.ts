/**
 * Stateful stand-in for the PlayerService singleton, for tests of services that depend on it:
 *
 *   jest.mock('../src/services/players', () => ({ PlayerService: { getInstance: jest.fn() } }));
 *   const players = createFakePlayerService();
 *   (PlayerService.getInstance as jest.Mock).mockReturnValue(players);
 *   players.seed('p1', { currentMatch: 'match-1' });
 *
 * It keeps players in memory and mirrors the real service where that matters to callers (setPlayerMatch and the
 * queue methods throw 'Player not found' for unknown players, clearPlayerMatch does not). Assert on `players.get(id)` rather than on calls
 * where possible. If PlayerService grows a method, add it here.
 */
import { IPlayer } from '../../src/types';
import { activeQueueBlock, nextReadyMiss } from '../../src/services/queue_penalties';

export interface FakePlayerService {
  seed(discordId: string, state?: Partial<IPlayer>): IPlayer;
  get(discordId: string): IPlayer | undefined;
  getOrCreatePlayer: jest.Mock;
  getPlayer: jest.Mock;
  updatePlayer: jest.Mock;
  addPlayerToQueue: jest.Mock;
  removePlayerFromQueue: jest.Mock;
  onPlayersFoundMatch: jest.Mock;
  setPlayerMatch: jest.Mock;
  clearPlayerMatch: jest.Mock;
  forgetPlayerMatch: jest.Mock;
  isPlayerInQueue: jest.Mock;
  isPlayerInMatch: jest.Mock;
  getPlayersInQueue: jest.Mock;
  getQueuePlace: jest.Mock;
  setQueueClosed: jest.Mock;
  getQueueBlock: jest.Mock;
  getTournamentBlock: jest.Mock;
  penalizeReadyMiss: jest.Mock;
  applyCancelCooldown: jest.Mock;
  clearQueuePenalties: jest.Mock;
  registerQueueUpdateCallback: jest.Mock;
  unregisterQueueUpdateCallback: jest.Mock;
  resetAllPlayers: jest.Mock;
}

export function createFakePlayerService(): FakePlayerService {
  const players = new Map<string, IPlayer>();
  /** Like the real service: who joined a queue first comes first in getPlayersInQueue. */
  const places = new Map<string, number>();
  let nextPlace = 1;
  const closedQueues = new Set<string>();
  const placeOf = (discordId: string, queueId: string) => places.get(`${queueId}/${discordId}`) ?? 0;

  const seed = (discordId: string, state: Partial<IPlayer> = {}): IPlayer => {
    const player: IPlayer = {
      discordId,
      username: `name-of-${discordId}`,
      currentQueues: [],
      currentMatch: null,
      ...state,
    };
    players.set(discordId, player);
    return player;
  };

  const require_ = (discordId: string): IPlayer => {
    const player = players.get(discordId);
    if (!player) throw new Error('Player not found');
    return player;
  };

  return {
    seed,
    get: (discordId) => players.get(discordId),
    getOrCreatePlayer: jest.fn(
      async (discordId: string, username: string) => players.get(discordId) ?? seed(discordId, { username }),
    ),
    getPlayer: jest.fn(async (discordId: string) => players.get(discordId) ?? null),
    updatePlayer: jest.fn(async (player: IPlayer) => {
      players.set(player.discordId, player);
    }),
    addPlayerToQueue: jest.fn(async (discordId: string, queueId: string, place?: number) => {
      const player = require_(discordId);
      if (closedQueues.has(queueId)) throw new Error(`queue ${queueId} is disabled`);
      if (player.currentMatch) throw new Error(`Player ${discordId} is in match ${player.currentMatch}`);
      if (!player.currentQueues.includes(queueId)) {
        player.currentQueues.push(queueId);
        places.set(`${queueId}/${discordId}`, place ?? nextPlace++);
      }
    }),
    removePlayerFromQueue: jest.fn(async (discordId: string, queueId: string) => {
      const player = require_(discordId);
      player.currentQueues = player.currentQueues.filter((id) => id !== queueId);
    }),
    onPlayersFoundMatch: jest.fn(async (discordIds: string[], matchId: string) => {
      for (const discordId of discordIds) {
        const player = players.get(discordId);
        if (player) {
          player.currentQueues = [];
          player.currentMatch = matchId;
        }
      }
    }),
    setPlayerMatch: jest.fn(async (discordId: string, matchId: string | null) => {
      require_(discordId).currentMatch = matchId;
    }),
    clearPlayerMatch: jest.fn(async (discordId: string, matchId: string) => {
      const player = players.get(discordId);
      if (!player || player.currentMatch !== matchId) return false;
      player.currentMatch = null;
      return true;
    }),
    forgetPlayerMatch: jest.fn((discordId: string, matchId: string) => {
      const player = players.get(discordId);
      if (!player || player.currentMatch !== matchId) return false;
      player.currentMatch = null;
      return true;
    }),
    isPlayerInQueue: jest.fn(
      (discordId: string, queueId: string) => players.get(discordId)?.currentQueues.includes(queueId) ?? false,
    ),
    isPlayerInMatch: jest.fn((discordId: string) => !!players.get(discordId)?.currentMatch),
    getPlayersInQueue: jest.fn((queueId: string) =>
      [...players.values()]
        .filter((player) => player.currentQueues.includes(queueId))
        .map((p) => p.discordId)
        .sort((a, b) => placeOf(a, queueId) - placeOf(b, queueId)),
    ),
    getQueuePlace: jest.fn((discordId: string, queueId: string) =>
      players.get(discordId)?.currentQueues.includes(queueId) ? placeOf(discordId, queueId) : null,
    ),
    setQueueClosed: jest.fn((queueId: string, closed: boolean) => {
      if (closed) closedQueues.add(queueId);
      else closedQueues.delete(queueId);
    }),
    getQueueBlock: jest.fn((discordId: string, now: number = Date.now()) => {
      const player = players.get(discordId);
      return player ? activeQueueBlock(player, now) : null;
    }),
    // Nobody plays a tournament unless a test says so (mockReturnValue).
    getTournamentBlock: jest.fn(() => null),
    penalizeReadyMiss: jest.fn(async (discordId: string, now: number = Date.now()) => {
      const player = players.get(discordId);
      if (!player) return null;
      const miss = nextReadyMiss(player, now);
      player.readyMisses = miss.readyMisses;
      player.lastReadyMissAt = new Date(now);
      player.queueBlockedUntil = new Date(now + miss.banMs);
      player.queueBlockReason = 'ready_miss';
      player.currentQueues = [];
      return activeQueueBlock(player, now);
    }),
    applyCancelCooldown: jest.fn(async (discordId: string, now: number = Date.now(), durationMs: number = 60000) => {
      const player = players.get(discordId);
      if (!player) return null;
      const until = new Date(now + durationMs);
      const running = activeQueueBlock(player, now);
      if (!running || running.until.getTime() < until.getTime()) {
        player.queueBlockedUntil = until;
        player.queueBlockReason = 'match_cancelled';
      }
      player.currentQueues = [];
      return activeQueueBlock(player, now);
    }),
    clearQueuePenalties: jest.fn(async (discordId: string) => {
      const player = players.get(discordId);
      if (!player) return false;
      const had = !!(player.queueBlockedUntil || player.readyMisses || player.lastReadyMissAt);
      player.queueBlockedUntil = null;
      player.queueBlockReason = null;
      player.readyMisses = 0;
      player.lastReadyMissAt = null;
      return had;
    }),
    registerQueueUpdateCallback: jest.fn(),
    unregisterQueueUpdateCallback: jest.fn(),
    resetAllPlayers: jest.fn(async () => {
      const count = players.size;
      players.forEach((player) => {
        player.currentQueues = [];
        player.currentMatch = null;
      });
      return count;
    }),
  };
}
