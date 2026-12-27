import { Guild, RESTJSONErrorCodes } from 'discord.js';
import { Match } from '../models/Match';
import { PlayerService } from './players';
import { MatchState } from '../types';
import { plural } from '../utils/text';

const FINISHED_STATES: string[] = [MatchState.CLOSED, MatchState.CANCELLED, MatchState.COMPLETED];
const CHANNEL_FIELDS = ['discordChannelId', 'discordVoiceChannel1Id', 'discordVoiceChannel2Id'] as const;

/**
 * What became of a leftover channel: 'deleted' by us, already 'gone' (Discord says it does not exist), or 'failed'
 * (anything else: a 5xx, a timeout, a rate limit, missing permissions - the channel may well still be there).
 */
type ChannelRemoval = 'deleted' | 'gone' | 'failed';

/** True for Discord's "Unknown Channel" answer, the only error that proves a channel does not exist. */
function isUnknownChannelError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === RESTJSONErrorCodes.UnknownChannel
  );
}

export class StartupResetService {
  /**
   * Cleans up what the previous run left behind: every match that is still active, plus every match (whatever its
   * state) that still has a channel id stored. Channels are deleted; active matches are cancelled (with the
   * outcome 'cancelled'), finished ones keep their state and outcome. A failure for one match does not stop the
   * others.
   *
   * A stored channel id is only forgotten when the channel was deleted here or Discord says it does not exist. On
   * any other error the id stays, so that the next startup tries again instead of orphaning the channel.
   */
  static async resetAllMatches(guild: Guild): Promise<void> {
    try {
      console.log('Resetting leftover matches on startup...');

      const leftoverMatches = await Match.find({
        $or: [{ state: { $nin: FINISHED_STATES } }, ...CHANNEL_FIELDS.map((field) => ({ [field]: { $ne: null } }))],
      });

      console.log(`Found ${leftoverMatches.length} leftover matches to clean up`);

      let deletedChannels = 0;
      let keptChannels = 0;
      let cancelledMatches = 0;
      let failedMatches = 0;
      for (const match of leftoverMatches) {
        try {
          const update: Record<string, unknown> = {};

          for (const field of CHANNEL_FIELDS) {
            const channelId = match[field];
            if (!channelId) continue;

            const removal = await this.removeChannel(guild, channelId, match.matchId);
            if (removal === 'failed') {
              keptChannels++;
            } else {
              update[field] = null;
              if (removal === 'deleted') deletedChannels++;
            }
          }

          const isActive = !FINISHED_STATES.includes(match.state);
          if (isActive) {
            update.state = MatchState.CANCELLED;
            // Like every other way into CANCELLED (see MatchHandler), record how the match ended.
            if (!match.outcome) {
              update.outcome = 'cancelled';
            }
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
        `Cancelled ${plural(cancelledMatches, 'active match')} and deleted ${plural(deletedChannels, 'channel')}` +
          (keptChannels > 0 ? ` (${plural(keptChannels, 'channel')} could not be removed and will be retried)` : '') +
          (failedMatches > 0 ? ` (${plural(failedMatches, 'match')} failed)` : ''),
      );
    } catch (error) {
      console.error('Error resetting matches on startup:', error);
    }
  }

  /** Deletes one leftover channel. Never throws; see ChannelRemoval for what the answer means. */
  private static async removeChannel(guild: Guild, channelId: string, matchId: string): Promise<ChannelRemoval> {
    try {
      const channel = await guild.channels.fetch(channelId);
      if (!channel) {
        return 'gone';
      }
      await channel.delete();
      console.log(`Deleted channel ${channelId} of match ${matchId}`);
      return 'deleted';
    } catch (error) {
      if (isUnknownChannelError(error)) {
        return 'gone';
      }
      console.error(`Channel ${channelId} of match ${matchId} could not be removed, keeping its id:`, error);
      return 'failed';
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
