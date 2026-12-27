/**
 * Finding again what the bot posted before it went down. A post is made first and its id stored after, so a bot that
 * dies in between knows nothing of it. Whoever is about to post something that must be there once asks here first.
 *
 * What this process posts itself is remembered by whoever posts it. So one look per channel is enough: at what was
 * there before the first post that is asked for. Where the newest post counts, whoever made it, `newest` looks again.
 */
import type { Message, TextChannel } from 'discord.js';
import { isGone } from './status_message';

/** Discord gives at most this many messages at once. In a busy channel an older post is not found (and made again). */
const LOOK_BACK = 100;
/** Discord's clock may be a little behind that of the bot. */
const CLOCK_SKEW_MS = 30 * 1000;
/** After so many failed looks (the bot may not read the history) it posts anyway: rather twice than never. */
const MAX_LOOKS = 3;

/** The custom ids of the buttons and menus of a message. */
export const customIdsOf = (message: Pick<Message, 'components'>): string[] =>
  [...JSON.stringify(message.components ?? []).matchAll(/"custom_id":"([^"]*)"/g)].map(([, id]) => id);

export class OwnPosts {
  private readonly before = new Map<string, Message[]>();
  private readonly failures = new Map<string, number>();

  constructor(private readonly botId: () => string | undefined) {}

  /**
   * The newest message of the bot in the channel that `is` it, posted after `since`; null when there is none. Rejects
   * when Discord does not say: nothing should be posted then, but asked again later.
   */
  async find(channel: TextChannel, is: (message: Message) => boolean, since = 0): Promise<Message | null> {
    const known = this.before.get(channel.id) ?? (await this.look(channel));
    for (const message of [...known]) {
      if (message.createdTimestamp < since - CLOCK_SKEW_MS || !is(message)) continue;
      try {
        return await channel.messages.fetch({ message: message.id, force: true });
      } catch (error) {
        if (!isGone(error)) throw error;
        this.before.set(
          channel.id,
          (this.before.get(channel.id) ?? []).filter((other) => other.id !== message.id),
        );
      }
    }
    return null;
  }

  /** Like `find`, as the channel is now: with what this process has posted itself. */
  async newest(channel: TextChannel, is: (message: Message) => boolean): Promise<Message | null> {
    return (await this.read(channel)).find(is) ?? null;
  }

  private async look(channel: TextChannel): Promise<Message[]> {
    const own = await this.read(channel);
    this.before.set(channel.id, own);
    return own;
  }

  /** The newest first. */
  private async read(channel: TextChannel): Promise<Message[]> {
    let own: Message[];
    try {
      const found = await channel.messages.fetch({ limit: LOOK_BACK });
      own = [...found.values()]
        .filter((message) => message.author.id === this.botId())
        .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
      this.failures.delete(channel.id);
    } catch (error) {
      const failures = (this.failures.get(channel.id) ?? 0) + 1;
      this.failures.set(channel.id, failures);
      if (failures < MAX_LOOKS) throw error;
      console.error(`Could not look for earlier posts in #${channel.name}, posting without:`, error);
      own = [];
    }
    return own;
  }
}
