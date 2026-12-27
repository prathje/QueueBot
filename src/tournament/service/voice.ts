/**
 * Moving the players of a tournament between the lounge and the voice channels of their matches.
 *
 * The rules, all of them checked right before each move:
 *  - only players of that match are moved, never anybody else (not the council, not a spectator);
 *  - into a match only out of the tournament's lounge, and only into the channel of the player's own team;
 *  - back only out of the voice channels of that match, and only into a lounge the player may join by themselves;
 *  - nobody is ever pulled out of another voice channel, and who is not in voice is left alone.
 *
 * Moving is a convenience: a move that fails (the bot may lack "Move Members") is reported once per tournament and
 * never affects a match. A player is moved into the same match a few times at most: who leaves for the lounge on
 * purpose, or joins and leaves it all the time, is left where they are after that.
 */
import { Guild, PermissionFlagsBits, VoiceChannel } from 'discord.js';
import { fetchMember } from './channels';
import { forEachBounded } from '../../utils/timeout';

/** So often a player is moved from the lounge into one match. */
export const MAX_MOVES_PER_MATCH = 3;
/** Moving everybody of a match takes at most this long (the close of a match waits for it). */
const MOVE_MS = 10 * 1000;
const MOVES_AT_A_TIME = 4;

const NOT_IN_VOICE = 40032;
const MISSING_PERMISSIONS = new Set<unknown>([50001, 50013]);
const errorCode = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

/** The voice side of a match: its teams and their channels (Red, Blue). */
export interface VoiceMatch {
  tournamentId: string;
  matchId: string;
  teams: readonly [readonly string[], readonly string[]];
  channelIds: readonly [string | null, string | null];
  /** Whether the match is still on; asked before every move. */
  isOpen(): boolean;
}

export interface VoiceHost {
  guild: Guild;
  /** The lounge of the gamemode, null when it does not exist right now. */
  lounge(): VoiceChannel | null;
  /** Tells the council, once per tournament, that players cannot be moved. */
  moveFailed(tournamentId: string, missingPermission: boolean): void;
}

export class VoiceMover {
  /** Moves out of the lounge so far, by match and player. */
  private readonly moved = new Map<string, number>();
  /** Players a request is under way for. */
  private readonly moving = new Set<string>();

  constructor(private readonly host: VoiceHost) {}

  /** Where a player is in voice, null when they are not. */
  private whereIs(playerId: string): string | null {
    return this.host.guild.voiceStates.cache.get(playerId)?.channelId ?? null;
  }

  isInLounge(playerId: string): boolean {
    const lounge = this.host.lounge();
    return lounge !== null && this.whereIs(playerId) === lounge.id;
  }

  /** Moves the players of a match (or only some of them) who are in the lounge to their team. Never throws. */
  async gather(match: VoiceMatch, only?: string): Promise<void> {
    const due = match.teams.flatMap((team, index) =>
      team
        .filter((playerId) => (only === undefined || only === playerId) && this.isInLounge(playerId))
        .map((playerId) => ({ playerId, channelId: match.channelIds[index] })),
    );
    await this.each(due, async ({ playerId, channelId }) => {
      const key = `${match.matchId}:${playerId}`;
      const count = this.moved.get(key) ?? 0;
      if (!channelId || count >= MAX_MOVES_PER_MATCH || !match.isOpen() || !this.isInLounge(playerId)) return;
      this.moved.set(key, count + 1);
      await this.move(match.tournamentId, playerId, channelId);
    });
  }

  /** Moves those of the players who are in one of these channels back to the lounge. Never throws. */
  async release(
    tournamentId: string,
    playerIds: readonly string[],
    channelIds: readonly (string | null)[],
  ): Promise<void> {
    const inside = (playerId: string): boolean => channelIds.includes(this.whereIs(playerId) ?? 'nowhere');
    await this.each(playerIds.filter(inside), async (playerId) => {
      const lounge = this.host.lounge();
      if (!lounge) return;
      // A bot can move somebody into a channel they may not join. Who is banned from the lounge stays out of it.
      const { guild } = this.host;
      const member = guild.voiceStates.cache.get(playerId)?.member ?? (await fetchMember(guild, playerId));
      if (!member || lounge.permissionsFor(member)?.has(PermissionFlagsBits.Connect) !== true) return;
      if (inside(playerId)) await this.move(tournamentId, playerId, lounge.id);
    });
  }

  /** A match is over: its moves are not counted any more. */
  forget(matchId: string): void {
    for (const key of this.moved.keys()) if (key.startsWith(`${matchId}:`)) this.moved.delete(key);
  }

  private each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
    return forEachBounded(items, { limit: MOVES_AT_A_TIME, ms: MOVE_MS, what: 'moving players in voice' }, work);
  }

  private async move(tournamentId: string, playerId: string, channelId: string): Promise<void> {
    const state = this.host.guild.voiceStates.cache.get(playerId);
    if (!state || this.moving.has(playerId)) return;
    this.moving.add(playerId);
    try {
      await state.setChannel(channelId, 'Tournament match');
    } catch (error) {
      // They left voice a moment ago.
      if (errorCode(error) === NOT_IN_VOICE) return;
      console.error(`Could not move ${playerId} to voice channel ${channelId}:`, error);
      this.host.moveFailed(tournamentId, MISSING_PERMISSIONS.has(errorCode(error)));
    } finally {
      this.moving.delete(playerId);
    }
  }
}
