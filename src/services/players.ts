import { Player } from '../models/Player';
import { IPlayer } from '../types';

export class PlayerService {
  private static instance: PlayerService;
  private players: Map<string, IPlayer> = new Map();
  private queueUpdateCallbacks: Map<string, () => Promise<void>> = new Map();
  /** Per player: the end of the changes that are running or waiting, see changePlayer. */
  private pendingChanges: Map<string, Promise<void>> = new Map();

  private constructor() {}

  public static getInstance(): PlayerService {
    if (!PlayerService.instance) {
      PlayerService.instance = new PlayerService();
    }
    return PlayerService.instance;
  }

  async getOrCreatePlayer(discordId: string, username: string): Promise<IPlayer> {
    let player = this.players.get(discordId);

    if (!player) {
      try {
        const dbPlayer = await Player.findOne({ discordId });
        if (dbPlayer) {
          player = {
            discordId: dbPlayer.discordId,
            username: dbPlayer.username,
            currentQueues: dbPlayer.currentQueues || [],
            currentMatch: dbPlayer.currentMatch || null,
          };
        } else {
          const newPlayer = new Player({
            discordId,
            username,
            currentQueues: [],
            currentMatch: null,
          });
          await newPlayer.save();
          player = {
            discordId,
            username,
            currentQueues: [],
            currentMatch: null,
          };
        }
        this.players.set(discordId, player);
      } catch (error) {
        console.error('Error getting or creating player:', error);
        throw error;
      }
    }

    await this.changePlayer(player, (cached) => {
      if (cached.username === username) return false;
      cached.username = username;
      return true;
    });

    return player;
  }

  async getPlayer(discordId: string): Promise<IPlayer | null> {
    let player = this.players.get(discordId);

    if (!player) {
      try {
        const dbPlayer = await Player.findOne({ discordId });
        if (dbPlayer) {
          player = dbPlayer.toObject();
          this.players.set(discordId, player);
        }
      } catch (error) {
        console.error('Error getting player:', error);
        return null;
      }
    }

    return player || null;
  }

  /**
   * Changes a cached player and stores the change; returns whether there was anything to change. `change` applies
   * the change to the player and returns false when there is nothing to do (nothing is written then).
   *
   * The cache changes right away, as the synchronous lookups (isPlayerInQueue, isPlayerInMatch, getPlayersInQueue)
   * are what keeps a player out of a second queue entry or match while the write is on its way. If the write fails,
   * the player is put back to what they were before and the error is thrown: cache and database agree again, and
   * the caller's "that failed" is true.
   *
   * The changes of one player run one after the other. That is what makes putting back safe (nothing else changed
   * the player in between), and every write stores the whole player as left by the changes before it, so concurrent
   * changes do not lose each other's update.
   */
  private async changePlayer(player: IPlayer, change: (player: IPlayer) => boolean): Promise<boolean> {
    const discordId = player.discordId;
    const previous = this.pendingChanges.get(discordId);
    let done!: () => void;
    const current = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.pendingChanges.set(discordId, current);

    try {
      if (previous) await previous;

      const before = {
        username: player.username,
        currentQueues: [...player.currentQueues],
        currentMatch: player.currentMatch,
      };
      if (!change(player)) return false;

      try {
        await this.updatePlayer(player);
      } catch (error) {
        player.username = before.username;
        player.currentQueues = before.currentQueues;
        player.currentMatch = before.currentMatch;
        throw error;
      }
      return true;
    } finally {
      if (this.pendingChanges.get(discordId) === current) this.pendingChanges.delete(discordId);
      done();
    }
  }

  /** Stores the player as it is. Use changePlayer to change a player: it undoes the change when this fails. */
  async updatePlayer(player: IPlayer): Promise<void> {
    try {
      await Player.updateOne(
        { discordId: player.discordId },
        {
          username: player.username,
          currentQueues: player.currentQueues,
          currentMatch: player.currentMatch,
        },
      );
      this.players.set(player.discordId, player);
    } catch (error) {
      console.error('Error updating player:', error);
      throw error;
    }
  }

  async addPlayerToQueue(discordId: string, queueId: string): Promise<void> {
    const player = await this.getPlayer(discordId);
    if (!player) {
      throw new Error('Player not found');
    }

    await this.changePlayer(player, (cached) => {
      if (cached.currentQueues.includes(queueId)) return false;
      cached.currentQueues.push(queueId);
      return true;
    });
  }

  async removePlayerFromQueue(discordId: string, queueId: string): Promise<void> {
    const player = await this.getPlayer(discordId);
    if (!player) {
      throw new Error('Player not found');
    }

    await this.changePlayer(player, (cached) => {
      if (!cached.currentQueues.includes(queueId)) return false;
      cached.currentQueues = cached.currentQueues.filter((q) => q !== queueId);
      return true;
    });
  }

  async onPlayersFoundMatch(discordIds: string[], matchId: string): Promise<void> {
    // Collect all affected queues to notify after updates
    const affectedQueues = new Set<string>();

    for (const discordId of discordIds) {
      const player = await this.getPlayer(discordId);
      if (player) {
        await this.changePlayer(player, (cached) => {
          cached.currentQueues.forEach((queueId) => affectedQueues.add(queueId));
          cached.currentQueues = [];
          cached.currentMatch = matchId;
          return true;
        });
      }
    }

    // Notify affected queues to update their displays
    await this.notifyQueuesUpdate(Array.from(affectedQueues));
  }

  async setPlayerMatch(discordId: string, matchId: string | null): Promise<void> {
    const player = await this.getPlayer(discordId);
    if (!player) {
      throw new Error('Player not found');
    }

    await this.changePlayer(player, (cached) => {
      cached.currentMatch = matchId;
      return true;
    });
  }

  /**
   * Clears the current match of a player, but only if it still is `matchId`: a match that closes late must not
   * release a player who has moved on to another match in the meantime.
   *
   * Unlike setPlayerMatch this does not throw for a player the service does not know (e.g. a tournament player who
   * never used a queue): there is nothing to clear. Returns whether the player was cleared.
   *
   * If the write fails the player stays in the match (cache and database agree) and the error is thrown; see
   * forgetPlayerMatch for a match that no longer exists.
   */
  async clearPlayerMatch(discordId: string, matchId: string): Promise<boolean> {
    const player = await this.getPlayer(discordId);
    if (!player) {
      return false;
    }

    return this.changePlayer(player, (cached) => {
      if (cached.currentMatch !== matchId) return false;
      cached.currentMatch = null;
      return true;
    });
  }

  /**
   * Last resort for a match that is gone (closed, or never set up) when clearPlayerMatch failed: releases the player
   * in the cache only, so that they are not locked in a match that no longer exists until the next restart. Nobody
   * was told that anything failed, and the database catches up with the next successful write of the player (every
   * write stores the whole player) or with the reset on startup. Returns whether the player was released.
   */
  forgetPlayerMatch(discordId: string, matchId: string): boolean {
    const player = this.players.get(discordId);
    if (!player || player.currentMatch !== matchId) {
      return false;
    }

    player.currentMatch = null;
    return true;
  }

  isPlayerInQueue(discordId: string, queueId: string): boolean {
    const player = this.players.get(discordId);
    return player ? player.currentQueues.includes(queueId) : false;
  }

  isPlayerInMatch(discordId: string): boolean {
    const player = this.players.get(discordId);
    return player ? !!player.currentMatch : false;
  }

  getPlayersInQueue(queueId: string): string[] {
    const playersInQueue: string[] = [];
    for (const [discordId, player] of this.players) {
      if (player.currentQueues.includes(queueId)) {
        playersInQueue.push(discordId);
      }
    }
    return playersInQueue;
  }

  registerQueueUpdateCallback(queueId: string, callback: () => Promise<void>): void {
    this.queueUpdateCallbacks.set(queueId, callback);
  }

  unregisterQueueUpdateCallback(queueId: string): void {
    this.queueUpdateCallbacks.delete(queueId);
  }

  private async notifyQueuesUpdate(queueIds: string[]): Promise<void> {
    for (const queueId of queueIds) {
      const callback = this.queueUpdateCallbacks.get(queueId);
      if (callback) {
        try {
          await callback();
        } catch (error) {
          console.error(`Error updating queue ${queueId}:`, error);
        }
      }
    }
  }

  async resetAllPlayers(): Promise<number> {
    try {
      console.log('Resetting all player states...');

      // Clear in-memory cache first
      this.players.clear();

      // Clear all player queues and matches in database
      const result = await Player.updateMany(
        {},
        {
          $set: {
            currentQueues: [],
            currentMatch: null,
          },
        },
      );

      console.log(`Reset ${result.modifiedCount} player states and cleared cache`);
      return result.modifiedCount;
    } catch (error) {
      console.error('Error resetting players:', error);
      return 0;
    }
  }
}
