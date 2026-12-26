import { ChannelType, Client, Guild, OverwriteType, PermissionFlagsBits, TextChannel } from 'discord.js';

/** The channel the alerts go to: at the top level of the guild, for administrators and the bot only. */
export const ADMIN_ALERT_CHANNEL_NAME = 'queuebot-alerts';
/** At most one alert message is posted per this long; what comes in between is only counted. */
export const ADMIN_ALERT_INTERVAL_MS = 60 * 1000;

const SUMMARY_LIMIT = 300;
const DETAIL_LIMIT = 1200;

function shorten(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** An error (or whatever was thrown) as one short text. */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message ? `${error.name}: ${error.message}` : error.name;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * The text of one alert message. The error goes into a code block: nothing in it is a mention or formatting.
 * `suppressed`: how many alerts were not posted since the last message.
 */
export function formatAdminAlert(summary: string, error: unknown, suppressed: number): string {
  const lines = [`⚠️ **${shorten(summary.replace(/\s+/g, ' ').trim(), SUMMARY_LIMIT)}**`];
  if (error !== undefined) {
    const detail = shorten(describeError(error), DETAIL_LIMIT).replace(/```/g, "'''");
    lines.push('```\n' + detail + '\n```');
  }
  if (suppressed > 0) {
    lines.push(
      `_${suppressed} more ${suppressed === 1 ? 'error was' : 'errors were'} not posted here since the last alert ` +
        '(at most one alert per minute). See the logs._',
    );
  }
  return lines.join('\n');
}

/**
 * Tells the administrators about errors nobody expected, in a private channel.
 *
 * `alert` is safe to call from anywhere, at any time: it never throws, never rejects and never waits. Before
 * `attach` (and in code that runs without a bot, like unit tests) it does nothing; the caller has logged the error
 * anyway. A failure to post an alert is logged and nothing else - in particular it is not alerted about.
 */
export class AdminAlerts {
  private channel: TextChannel | null = null;
  private lastPostedAt: number | null = null;
  private suppressed = 0;

  /**
   * Finds or creates the alert channel and starts posting to it. Throws if the channel cannot be set up; alerts
   * are then simply not posted.
   */
  async attach(client: Client, guild: Guild): Promise<void> {
    const overwrites = [
      { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
      {
        id: client.user!.id,
        type: OverwriteType.Member,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
      },
    ];

    let channel = guild.channels.cache.find(
      (candidate) =>
        candidate.name === ADMIN_ALERT_CHANNEL_NAME &&
        candidate.type === ChannelType.GuildText &&
        candidate.parentId === null,
    ) as TextChannel | undefined;

    if (!channel) {
      channel = await guild.channels.create({
        name: ADMIN_ALERT_CHANNEL_NAME,
        type: ChannelType.GuildText,
        permissionOverwrites: overwrites,
      });
      console.log(`Created admin alert channel: ${ADMIN_ALERT_CHANNEL_NAME}`);
    } else {
      // An existing channel is made private again, whatever happened to its permissions.
      await channel.permissionOverwrites.set(overwrites);
    }

    this.channel = channel;
  }

  /** Stops posting (the bot is shutting down, or the channel is gone). */
  detach(): void {
    this.channel = null;
  }

  /**
   * Posts an alert, or only counts it when the last one was posted less than a minute ago; the count is part of
   * the next alert that is posted. `summary` says what happened, `error` is what was thrown, if anything.
   */
  alert(summary: string, error?: unknown): void {
    try {
      const channel = this.channel;
      if (!channel) return;

      const now = Date.now();
      if (this.lastPostedAt !== null && now - this.lastPostedAt < ADMIN_ALERT_INTERVAL_MS) {
        this.suppressed++;
        return;
      }

      const content = formatAdminAlert(summary, error, this.suppressed);
      this.lastPostedAt = now;
      this.suppressed = 0;

      // Not awaited, and its failure goes to the log only: alerting must not fail or alert about itself.
      Promise.resolve()
        .then(() => channel.send({ content, allowedMentions: { parse: [] } }))
        .catch((sendError) => {
          console.error('Could not post an admin alert:', describeError(sendError));
        });
    } catch (alertError) {
      try {
        console.error('Could not prepare an admin alert:', alertError);
      } catch {
        // Nothing left to do.
      }
    }
  }
}

/** The alerts of this process. The bot attaches it to the guild on startup. */
export const adminAlerts = new AdminAlerts();

/** Shorthand for `adminAlerts.alert`. */
export function alertAdmins(summary: string, error?: unknown): void {
  adminAlerts.alert(summary, error);
}
