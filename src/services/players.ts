import { inlineName } from '../utils/text';
import { Player } from '../models/Player';
import { IPlayer } from '../types';
import { QUEUE_PENALTY_CONFIG, QueueBlock, activeQueueBlock, nextReadyMiss } from './queue_penalties';

/** The penalty fields as they come out of the database (absent on old documents, dates possibly as strings). */
type StoredPenaltyState = Pick<IPlayer, 'queueBlockedUntil' | 'queueBlockReason' | 'readyMisses' | 'lastReadyMissAt'>;

function toDate(value: Date | string | number | null | undefined): Date | null {
  if (value == null) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The queue penalty state of a stored player, with the defaults for a document that has none. */
function penaltyState(stored: StoredPenaltyState): Required<StoredPenaltyState> {
  return {
    queueBlockedUntil: toDate(stored.queueBlockedUntil),
    queueBlockReason: stored.queueBlockReason ?? null,
    readyMisses: stored.readyMisses ?? 0,
    lastReadyMissAt: toDate(stored.lastReadyMissAt),
  };
}

/** A match cannot have a player who is in another one already, see onPlayersFoundMatch. */
export class PlayerTakenError extends Error {
  constructor(
    readonly playerId: string,
    readonly takenBy: string,
    matchId: string,
  ) {
    super(`player ${playerId} is in match ${takenBy} already and cannot be in match ${matchId} as well`);
    this.name = 'PlayerTakenError';
  }
}

/** Why a player cannot join a queue while a tournament runs: which tournament it is. */
export interface TournamentQueueBlock {
  tournamentId: string;
  tournamentName: string;
  /** The council of the tournament decided it; the player may have nothing left to play in it. */
  byCouncil?: boolean;
}

/** What a player who takes part in a running tournament is told when they click Join. */
export function tournamentBlockJoinRefusal(block: TournamentQueueBlock): string {
  if (block.byCouncil) {
    return (
      `The council of the tournament **${inlineName(block.tournamentName, 100)}** keeps you out of the queues until the tournament is ` +
      'over. Talk to the council if you think this is a mistake.'
    );
  }
  return (
    `You are playing in the tournament **${inlineName(block.tournamentName, 100)}**, so you cannot join a queue until it is over ` +
    'for you (it ends, or you withdraw from it).'
  );
}

export class PlayerService {
  private static instance: PlayerService;
  private players: Map<string, IPlayer> = new Map();
  private queueUpdateCallbacks: Map<string, () => Promise<void>> = new Map();
  /** Per player: the end of the changes that are running or waiting, see changePlayer. */
  private pendingChanges: Map<string, Promise<void>> = new Map();
  /**
   * Per queue: the place of every waiting player, a number that only grows (see nextQueuePlace), so a smaller
   * number joined earlier. In memory only: a restart empties every queue anyway.
   */
  private queuePlaces: Map<string, Map<string, number>> = new Map();
  private nextQueuePlace = 1;
  /** Players that are being loaded, see load(). */
  private readonly loading = new Map<string, Promise<IPlayer | null>>();
  /** See setQueueClosed. */
  private readonly closedQueues = new Set<string>();
  /** Who is kept out of the queues by a running tournament, see setTournamentBlock. In memory only. */
  /** Per player, per tournament id: a player can take part in tournaments of several gamemodes at once. */
  private tournamentBlocks: Map<string, Map<string, TournamentQueueBlock>> = new Map();

  private constructor() {}

  public static getInstance(): PlayerService {
    if (!PlayerService.instance) {
      PlayerService.instance = new PlayerService();
    }
    return PlayerService.instance;
  }

  async getOrCreatePlayer(discordId: string, username: string): Promise<IPlayer> {
    let player: IPlayer;
    try {
      player = (await this.load(discordId, username))!;
    } catch (error) {
      console.error('Error getting or creating player:', error);
      throw error;
    }

    await this.changePlayer(player, (cached) => {
      if (cached.username === username) return false;
      cached.username = username;
      return true;
    });

    return player;
  }

  async getPlayer(discordId: string): Promise<IPlayer | null> {
    try {
      return await this.load(discordId);
    } catch (error) {
      console.error('Error getting player:', error);
      return null;
    }
  }

  /**
   * The cached player, loaded (and, with a `username`, created) when they are not there yet. One at a time per player:
   * two loads at once would create a new player twice, and the second would replace a cached player whose queues or
   * match had just been changed.
   */
  private async load(discordId: string, username?: string): Promise<IPlayer | null> {
    for (;;) {
      const cached = this.players.get(discordId);
      if (cached) return cached;
      const running = this.loading.get(discordId);
      if (!running) break;
      await running.catch(() => undefined);
    }
    const work = this.fetchPlayer(discordId, username);
    this.loading.set(discordId, work);
    try {
      const player = await work;
      if (player) this.players.set(discordId, player);
      return player;
    } finally {
      this.loading.delete(discordId);
    }
  }

  private async fetchPlayer(discordId: string, username?: string): Promise<IPlayer | null> {
    const dbPlayer = await Player.findOne({ discordId });
    if (dbPlayer) {
      return {
        discordId: dbPlayer.discordId,
        username: dbPlayer.username,
        currentQueues: dbPlayer.currentQueues || [],
        currentMatch: dbPlayer.currentMatch || null,
        ...penaltyState(dbPlayer),
      };
    }
    if (username === undefined) return null;
    await new Player({ discordId, username, currentQueues: [], currentMatch: null }).save();
    return { discordId, username, currentQueues: [], currentMatch: null, ...penaltyState({}) };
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
        ...penaltyState(player),
      };
      if (!change(player)) return false;

      try {
        await this.updatePlayer(player);
      } catch (error) {
        player.username = before.username;
        player.currentQueues = before.currentQueues;
        player.currentMatch = before.currentMatch;
        player.queueBlockedUntil = before.queueBlockedUntil;
        player.queueBlockReason = before.queueBlockReason;
        player.readyMisses = before.readyMisses;
        player.lastReadyMissAt = before.lastReadyMissAt;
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
          ...penaltyState(player),
        },
      );
      this.players.set(player.discordId, player);
    } catch (error) {
      console.error('Error updating player:', error);
      throw error;
    }
  }

  /**
   * Puts a player into a queue, at the end. With `place` (from getQueuePlace, taken before the player left the
   * queue) they get that place back instead: ahead of everybody who joined after them.
   */
  async addPlayerToQueue(discordId: string, queueId: string, place?: number): Promise<void> {
    const player = await this.getPlayer(discordId);
    if (!player) {
      throw new Error('Player not found');
    }
    // The last line of defence: whatever path leads here, nobody who plays a tournament waits in a queue.
    if (this.tournamentBlocks.has(discordId)) {
      throw new Error(`Player ${discordId} plays a tournament and cannot join a queue`);
    }

    let blocked = false;
    let refused: string | null = null;
    await this.changePlayer(player, (cached) => {
      // Checked and changed in one step: whoever closes the queue, or takes the player into a match, comes either before
      // this (then they do not get in) or after it (then they are found and taken out).
      if (this.closedQueues.has(queueId)) refused = `queue ${queueId} is disabled`;
      else if (cached.currentMatch) refused = `they are in match ${cached.currentMatch}`;
      if (refused) return false;
      // Again, now that it is this change's turn: the block may have come while the join was waiting.
      if (this.tournamentBlocks.has(discordId)) {
        blocked = true;
        return false;
      }
      if (cached.currentQueues.includes(queueId)) return false;
      cached.currentQueues.push(queueId);
      // Taken here, as part of the change: the place follows the order in which the joins are applied.
      this.setQueuePlace(queueId, discordId, place ?? this.nextQueuePlace++);
      return true;
    });
    if (blocked) throw new Error(`Player ${discordId} plays a tournament and cannot join a queue`);
    if (refused) throw new Error(`Player ${discordId} cannot join queue ${queueId}: ${refused}`);
  }

  /** Nobody gets into a closed (disabled) queue, by whatever path, until it is opened again. */
  setQueueClosed(queueId: string, closed: boolean): void {
    if (closed) this.closedQueues.add(queueId);
    else this.closedQueues.delete(queueId);
  }

  /** The place of a player who is waiting in a queue (smaller: joined earlier), null if they are not in it. */
  getQueuePlace(discordId: string, queueId: string): number | null {
    if (!this.isPlayerInQueue(discordId, queueId)) return null;
    return this.queuePlaces.get(queueId)?.get(discordId) ?? 0;
  }

  private setQueuePlace(queueId: string, discordId: string, place: number): void {
    let places = this.queuePlaces.get(queueId);
    if (!places) {
      places = new Map();
      this.queuePlaces.set(queueId, places);
    }
    places.set(discordId, place);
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

  /**
   * Takes the players out of all their queues and marks them as being in the match. Rejects with a PlayerTakenError when
   * one of them is in another match: that mark stays as it is. Whoever is marked by then is for the caller to release
   * (clearPlayerMatch), as after a write that failed.
   */
  async onPlayersFoundMatch(discordIds: string[], matchId: string): Promise<void> {
    // Collect all affected queues to notify after updates
    const affectedQueues = new Set<string>();
    let taken: PlayerTakenError | null = null;

    for (const discordId of discordIds) {
      const player = await this.getPlayer(discordId);
      if (player) {
        await this.changePlayer(player, (cached) => {
          if (cached.currentMatch && cached.currentMatch !== matchId) {
            taken = new PlayerTakenError(discordId, cached.currentMatch, matchId);
            return false;
          }
          cached.currentQueues.forEach((queueId) => affectedQueues.add(queueId));
          cached.currentQueues = [];
          cached.currentMatch = matchId;
          return true;
        });
        if (taken) break;
      }
    }

    // Notify affected queues to update their displays
    await this.notifyQueuesUpdate(Array.from(affectedQueues));
    if (taken) throw taken;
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

  // --- tournaments ---------------------------------------------------------------------------------------------------
  // A player who takes part in a running tournament cannot be in a queue: from the start of the tournament until
  // it is over for them (it ends, they withdraw, they are removed). This is not a penalty and not stored on the
  // player: the tournament layer holds who takes part (in its own store) and sets the blocks again after a restart.

  /**
   * Keeps these players out of all queues because they take part in a tournament, and takes them out of the queues
   * they are waiting in (the queues are notified). A player in a match stays in it. Never throws for a player the
   * service does not know yet: the block is by id.
   */
  async setTournamentBlock(discordIds: readonly string[], block: TournamentQueueBlock): Promise<void> {
    const affectedQueues = new Set<string>();
    for (const discordId of discordIds) {
      const blocks = this.tournamentBlocks.get(discordId) ?? new Map<string, TournamentQueueBlock>();
      blocks.set(block.tournamentId, block);
      this.tournamentBlocks.set(discordId, blocks);
      try {
        const player = await this.getPlayer(discordId);
        if (!player || player.currentQueues.length === 0) continue;
        await this.changePlayer(player, (cached) => {
          if (cached.currentQueues.length === 0) return false;
          cached.currentQueues.forEach((queueId) => affectedQueues.add(queueId));
          cached.currentQueues = [];
          return true;
        });
      } catch (error) {
        // The block is in place; the player is refused by every join. Only their queue entry could not be removed.
        console.error(`Error taking player ${discordId} out of the queues for a tournament:`, error);
      }
    }
    await this.notifyQueuesUpdate(Array.from(affectedQueues));
  }

  /** Lifts the tournament block of these players, if it is the one of this tournament. */
  clearTournamentBlock(discordIds: readonly string[], tournamentId: string): void {
    for (const discordId of discordIds) {
      const blocks = this.tournamentBlocks.get(discordId);
      if (!blocks?.delete(tournamentId)) continue;
      if (blocks.size === 0) this.tournamentBlocks.delete(discordId);
    }
  }

  /** Lifts every block of this tournament (it is over). */
  clearTournamentBlocksOf(tournamentId: string): void {
    for (const [discordId, blocks] of this.tournamentBlocks) {
      blocks.delete(tournamentId);
      if (blocks.size === 0) this.tournamentBlocks.delete(discordId);
    }
  }

  /** The tournament that keeps this player out of the queues right now, or null; `tournamentId`: only this one. */
  getTournamentBlock(discordId: string, tournamentId?: string): TournamentQueueBlock | null {
    const blocks = this.tournamentBlocks.get(discordId);
    if (tournamentId !== undefined) return blocks?.get(tournamentId) ?? null;
    return blocks ? (blocks.values().next().value ?? null) : null;
  }

  /** The players a tournament keeps out of the queues. */
  getTournamentBlockedPlayers(tournamentId: string): string[] {
    return [...this.tournamentBlocks].filter(([, blocks]) => blocks.has(tournamentId)).map(([id]) => id);
  }

  /**
   * The block that keeps a player out of all queues right now, or null. Synchronous, from the cache like
   * isPlayerInMatch: a caller that may be the first to see the player after a restart has to load them first
   * (getOrCreatePlayer / getPlayer). A block that has run out is simply no block; nothing has to clear it.
   */
  getQueueBlock(discordId: string, now: number = Date.now()): QueueBlock | null {
    const player = this.players.get(discordId);
    return player ? activeQueueBlock(player, now) : null;
  }

  /**
   * Blocks a player from joining queues. `decide` runs as part of the change (so it sees the player as left by the
   * changes before it), may update the player's penalty counters and returns the block to apply. A block that
   * already runs longer is kept as it is, with its reason: this never shortens a block. The player is also taken
   * out of the queues they are in. Returns the block that applies afterwards, or null for a player the service does
   * not know.
   */
  private async blockPlayer(
    discordId: string,
    now: number,
    decide: (player: IPlayer) => QueueBlock,
  ): Promise<QueueBlock | null> {
    const player = await this.getPlayer(discordId);
    if (!player) return null;

    const affectedQueues: string[] = [];
    await this.changePlayer(player, (cached) => {
      const block = decide(cached);
      const running = activeQueueBlock(cached, now);
      if (!running || running.until.getTime() < block.until.getTime()) {
        cached.queueBlockedUntil = block.until;
        cached.queueBlockReason = block.reason;
      }
      // A blocked player does not wait in a queue (they normally are in none: they come out of a match).
      affectedQueues.push(...cached.currentQueues);
      cached.currentQueues = [];
      return true;
    });
    await this.notifyQueuesUpdate(affectedQueues);

    return activeQueueBlock(player, now);
  }

  /**
   * The penalty for not readying up in time: counts the miss and bans the player from all queues, longer with every
   * miss in a row (see nextReadyMiss and QUEUE_PENALTY_CONFIG). Also takes the player out of the queues they are in.
   * `now` is when the ready-up was missed. Returns the block, or null for a player the service does not know.
   */
  async penalizeReadyMiss(discordId: string, now: number = Date.now()): Promise<QueueBlock | null> {
    return this.blockPlayer(discordId, now, (cached) => {
      const miss = nextReadyMiss(cached, now);
      cached.readyMisses = miss.readyMisses;
      cached.lastReadyMissAt = new Date(now);
      return { until: new Date(now + miss.banMs), reason: 'ready_miss' };
    });
  }

  /**
   * The cooldown after a match that was cancelled by its players (cancel vote) or by the vote timeout: keeps the
   * player out of all queues for `durationMs` from `now`. It does not escalate and does not touch the count of
   * missed ready-ups; a block that already runs longer stays as it is. Returns the block that applies afterwards,
   * or null for a player the service does not know.
   */
  async applyCancelCooldown(
    discordId: string,
    now: number = Date.now(),
    durationMs: number = QUEUE_PENALTY_CONFIG.cancelCooldownMs,
  ): Promise<QueueBlock | null> {
    return this.blockPlayer(discordId, now, () => ({ until: new Date(now + durationMs), reason: 'match_cancelled' }));
  }

  /**
   * Lifts the queue block of a player and forgets their missed ready-ups (the admin's way out). Returns whether
   * there was anything to clear; false also for a player the service does not know.
   */
  async clearQueuePenalties(discordId: string): Promise<boolean> {
    const player = await this.getPlayer(discordId);
    if (!player) return false;

    return this.changePlayer(player, (cached) => {
      const state = penaltyState(cached);
      if (!state.queueBlockedUntil && !state.queueBlockReason && !state.readyMisses && !state.lastReadyMissAt) {
        return false;
      }
      cached.queueBlockedUntil = null;
      cached.queueBlockReason = null;
      cached.readyMisses = 0;
      cached.lastReadyMissAt = null;
      return true;
    });
  }

  isPlayerInQueue(discordId: string, queueId: string): boolean {
    const player = this.players.get(discordId);
    return player ? player.currentQueues.includes(queueId) : false;
  }

  isPlayerInMatch(discordId: string): boolean {
    const player = this.players.get(discordId);
    return player ? !!player.currentMatch : false;
  }

  /**
   * The players waiting in a queue, in the order they joined it: who has waited longest comes first. Leaving and
   * joining again puts a player at the end; what other players do never changes somebody's place.
   *
   * Who is in the queue is read from the players themselves (currentQueues), the places only give the order: a
   * place that is left over from an earlier stay in the queue is never used, as joining always takes a new one.
   * A player without a place (loaded from the database already in the queue) counts as having waited longest.
   */
  getPlayersInQueue(queueId: string): string[] {
    const places = this.queuePlaces.get(queueId);
    const playersInQueue: Array<{ discordId: string; place: number }> = [];
    for (const [discordId, player] of this.players) {
      if (player.currentQueues.includes(queueId)) {
        playersInQueue.push({ discordId, place: places?.get(discordId) ?? 0 });
      }
    }
    // Array.prototype.sort is stable: players without a place keep the order in which they were loaded.
    return playersInQueue.sort((a, b) => a.place - b.place).map((entry) => entry.discordId);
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
      this.queuePlaces.clear();
      // The tournament layer sets its blocks again from its store when it comes up.
      this.tournamentBlocks.clear();

      // Clear all player queues and matches in database. The queue penalties (a running block, the count of missed
      // ready-ups) are deliberately left alone: restarting the bot must not be a way out of a ban.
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
