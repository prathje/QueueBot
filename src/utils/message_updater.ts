import { Message, MessageEditOptions } from 'discord.js';

const UNKNOWN_MESSAGE = 10008;
const UNKNOWN_CHANNEL = 10003;
const INVALID_FORM = 50035;
/** Waits before a failed edit is tried again: doubles from the first to the longest. */
const FIRST_RETRY_MS = 1000;
const LONGEST_RETRY_MS = 60 * 1000;
/** After this many tries in a row (about five minutes) only the next update tries again. */
const MAX_TRIES = 10;

/**
 * Posts the message again after somebody deleted it, and returns the one to edit from now on; null when there is no
 * place for it any more. It may be called again when it throws, so it looks for a message that got through all the same.
 */
export type Repost = (messageOptions: MessageEditOptions) => Promise<Message | null>;

/** What a channel has to offer for repostIn. */
interface MessagePlace {
  messages: {
    fetch(options: { limit: number }): Promise<{ find(test: (message: Message) => boolean): Message | undefined }>;
  };
  send(options: any): Promise<Message>;
}

/**
 * Posts a deleted message again. When an earlier try got through although its answer was lost, that message (`isIt`) is
 * taken over instead of posting a second one.
 */
export async function repostIn(
  channel: MessagePlace,
  messageOptions: MessageEditOptions,
  isIt: (message: Message) => boolean,
): Promise<Message> {
  const there = (await channel.messages.fetch({ limit: 20 })).find(isIt);
  if (!there) return channel.send(messageOptions);
  await there.edit(messageOptions);
  return there;
}

/**
 * Keeps one message up to date: at most one edit per `delay`, always with the newest state, one at a time. An edit that
 * fails is kept and tried again, unless a newer state has replaced it by then.
 */
export class MessageUpdater {
  private message: Message;
  private pendingUpdate: MessageEditOptions | null = null;
  private updateTimeout: NodeJS.Timeout | null = null;
  private lastUpdateTime: number;
  private failures = 0;
  private destroyed = false;
  private running: Promise<void> | null = null;

  constructor(
    message: Message,
    private readonly delay: number = 750,
    private readonly repost?: Repost,
  ) {
    this.message = message;
    this.lastUpdateTime = Date.now();
  }

  public update(messageOptions: MessageEditOptions): void {
    if (this.destroyed) return;
    this.pendingUpdate = messageOptions;
    this.schedule(this.delay - (Date.now() - this.lastUpdateTime));
  }

  private schedule(ms: number): void {
    if (this.updateTimeout) clearTimeout(this.updateTimeout);
    this.updateTimeout = setTimeout(
      () => {
        this.updateTimeout = null;
        // While an edit is under way nothing overtakes it: what is pending is sent when it is through.
        if (!this.running) void this.executeUpdate();
      },
      Math.max(0, ms),
    );
  }

  private executeUpdate(): Promise<void> {
    const updateOptions = this.pendingUpdate;
    if (!updateOptions) return Promise.resolve();
    this.pendingUpdate = null;
    this.lastUpdateTime = Date.now();
    this.running = this.send(updateOptions).finally(() => {
      this.running = null;
      if (this.pendingUpdate && !this.updateTimeout) {
        this.schedule(this.failures > 0 ? this.retryDelay() : this.delay - (Date.now() - this.lastUpdateTime));
      }
    });
    return this.running;
  }

  private retryDelay(): number {
    return Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** (this.failures - 1));
  }

  /** Never rejects. */
  private async send(updateOptions: MessageEditOptions): Promise<void> {
    try {
      try {
        await this.message.edit(updateOptions);
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== UNKNOWN_MESSAGE || !this.repost || this.destroyed)
          throw error;
        console.warn(`Message ${this.message.id} is gone, posting it again`);
        const message = await this.repost(updateOptions);
        if (message) this.message = message;
      }
      this.failures = 0;
    } catch (error) {
      console.error('Failed to update message:', error);
      if (this.destroyed) return;
      this.failures++;
      const code = (error as { code?: unknown } | null)?.code;
      // The same again would fail the same way; the next update may be another matter.
      const hopeless = code === UNKNOWN_CHANNEL || code === INVALID_FORM || code === UNKNOWN_MESSAGE;
      if (hopeless || this.failures >= MAX_TRIES) this.failures = 0;
      else this.pendingUpdate ??= updateOptions;
    }
  }

  /** The message as it is now: another one after it was posted again. */
  public getMessage(): Message {
    return this.message;
  }

  /** Resolves when the edit that is under way is through. */
  public async settled(): Promise<void> {
    await this.running;
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.updateTimeout) {
      clearTimeout(this.updateTimeout);
      this.updateTimeout = null;
    }
    this.pendingUpdate = null;
  }

  /** Sends what is pending now. Resolves when that was tried; never rejects. */
  public async forceUpdate(): Promise<void> {
    if (this.updateTimeout) {
      clearTimeout(this.updateTimeout);
      this.updateTimeout = null;
    }
    if (this.running) await this.running;
    if (this.updateTimeout) {
      clearTimeout(this.updateTimeout);
      this.updateTimeout = null;
    }
    await this.executeUpdate();
  }
}
