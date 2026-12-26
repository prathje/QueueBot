import { Guild } from 'discord.js';
import { Match } from '../models/Match';
import { MatchHandler } from './match_handler';
import { PlayerService } from './players';
import { MatchState } from '../types';

const FINISHED_STATES: string[] = [MatchState.CLOSED, MatchState.CANCELLED, MatchState.COMPLETED];
const CHANNEL_FIELDS = ['discordChannelId', 'discordVoiceChannel1Id', 'discordVoiceChannel2Id'] as const;

export class StartupResetService {
  /**
   * Cleans up what the previous run left behind: every match that is still active, plus every match (whatever its
   * state) that still has a channel id stored. Channels are deleted and their ids cleared; active matches are
   * cancelled, finished ones keep their state. A failure for one match does not stop the others.
   */
  static async resetAllMatches(guild: Guild): Promise<void> {
    try {
      console.log('Resetting leftover matches on startup...');

      const leftoverMatches = await Match.find({
        $or: [{ state: { $nin: FINISHED_STATES } }, ...CHANNEL_FIELDS.map((field) => ({ [field]: { $ne: null } }))],
      });

      console.log(`Found ${leftoverMatches.length} leftover matches to clean up`);

      let deletedChannels = 0;
      let cancelledMatches = 0;
      let failedMatches = 0;
      for (const match of leftoverMatches) {
        try {
          const storedIds = CHANNEL_FIELDS.filter((field) => match[field]);
          const update: Record<string, unknown> = {};

          if (storedIds.length > 0) {
            const deleted = await MatchHandler.cleanupMatchChannels(guild, {
              matchId: match.matchId,
              discordChannelId: match.discordChannelId,
              discordVoiceChannel1Id: match.discordVoiceChannel1Id,
              discordVoiceChannel2Id: match.discordVoiceChannel2Id,
            });
            deletedChannels += deleted;

            // Forget the ids of channels that are gone. If not everything was deleted, keep the id of a channel
            // that verifiably still exists, so that the next startup tries again.
            for (const field of storedIds) {
              if (deleted < storedIds.length && (await this.channelExists(guild, match[field] as string))) {
                console.error(`Channel ${match[field]} of match ${match.matchId} could not be deleted`);
              } else {
                update[field] = null;
              }
            }
          }

          const isActive = !FINISHED_STATES.includes(match.state);
          if (isActive) {
            update.state = MatchState.CANCELLED;
          }

          if (Object.keys(update).length > 0) {
            await Match.updateOne({ matchId: match.matchId }, { $set: update });
          }
          if (isActive) {
            cancelledMatches++;
          }
        } catch (error) {
          failedMatches++;
          console.error(`Error cleaning up match ${match.matchId} on startup:`, error);
        }
      }

      console.log(
        `Cancelled ${cancelledMatches} active matches and deleted ${deletedChannels} channels` +
          (failedMatches > 0 ? ` (${failedMatches} matches failed)` : ''),
      );
    } catch (error) {
      console.error('Error resetting matches on startup:', error);
    }
  }

  private static async channelExists(guild: Guild, channelId: string): Promise<boolean> {
    try {
      return (await guild.channels.fetch(channelId)) !== null;
    } catch {
      return false;
    }
  }

  static async resetAllPlayers(): Promise<void> {
    const playerService = PlayerService.getInstance();
    await playerService.resetAllPlayers();
  }

  static async performStartupReset(guild: Guild): Promise<void> {
    console.log('Performing startup reset...');

    // Reset players first to clear any match associations
    await this.resetAllPlayers();

    // Then reset matches and clean up channels
    await this.resetAllMatches(guild);

    console.log('Startup reset completed');
  }
}
