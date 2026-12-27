import { IPlayer, QueueBlockReason } from '../types';

const MINUTE_MS = 60 * 1000;

/** Everything that can be tuned about the queue penalties, in one place. */
export interface QueuePenaltyConfig {
  /**
   * How long a player is kept out of the queues for not readying up in time: the first entry for the first miss,
   * the second for the second, and so on. The last entry applies to every further miss.
   */
  readyMissBanMs: readonly number[];
  /** The miss counter starts again at zero after this long without a missed ready-up (since the last miss). */
  readyMissResetMs: number;
  /**
   * How long every player of a match is kept out of the queues after it was cancelled by its players' votes or by
   * the vote timeout. Counted from the moment the match was cancelled.
   */
  cancelCooldownMs: number;
}

export const QUEUE_PENALTY_CONFIG: Readonly<QueuePenaltyConfig> = Object.freeze({
  readyMissBanMs: Object.freeze([1 * MINUTE_MS, 5 * MINUTE_MS, 30 * MINUTE_MS, 60 * MINUTE_MS]),
  readyMissResetMs: 24 * 60 * MINUTE_MS,
  cancelCooldownMs: 1 * MINUTE_MS,
});

/** The part of a player that the ready-up penalty depends on. */
export interface ReadyMissState {
  readyMisses?: number | null;
  lastReadyMissAt?: Date | number | null;
}

/**
 * The ready-up penalty for a player who has just (at `now`, in ms) missed a ready-up: the new value of the miss
 * counter and the length of the ban. Pure: the caller stores the result.
 *
 * The counter only counts misses that follow each other within `readyMissResetMs`; after a longer time without a
 * miss the player starts again with the first, shortest ban.
 */
export function nextReadyMiss(
  state: ReadyMissState,
  now: number,
  config: QueuePenaltyConfig = QUEUE_PENALTY_CONFIG,
): { readyMisses: number; banMs: number } {
  const lastMissAt = state.lastReadyMissAt == null ? null : new Date(state.lastReadyMissAt).getTime();
  const expired = lastMissAt === null || Number.isNaN(lastMissAt) || now - lastMissAt >= config.readyMissResetMs;
  const stored = Number.isFinite(state.readyMisses) ? Math.max(0, Math.floor(state.readyMisses as number)) : 0;

  const readyMisses = (expired ? 0 : stored) + 1;
  const steps = config.readyMissBanMs;
  const banMs = steps.length === 0 ? 0 : steps[Math.min(readyMisses, steps.length) - 1];
  return { readyMisses, banMs };
}

/** A block that is still running. */
export interface QueueBlock {
  until: Date;
  reason: QueueBlockReason;
}

/** The block that keeps this player out of the queues at `now` (in ms), or null if there is none (any more). */
export function activeQueueBlock(
  player: Pick<IPlayer, 'queueBlockedUntil' | 'queueBlockReason'>,
  now: number,
): QueueBlock | null {
  if (player.queueBlockedUntil == null) return null;
  const until = new Date(player.queueBlockedUntil);
  if (Number.isNaN(until.getTime()) || until.getTime() <= now) return null;
  return { until, reason: player.queueBlockReason ?? 'ready_miss' };
}

/** Discord shows this as "in 5 minutes", counting down on the user's side. Rounded up: never over before the block. */
function relativeTimestamp(date: Date): string {
  return `<t:${Math.ceil(date.getTime() / 1000)}:R>`;
}

/** Why the player is blocked, as the first half of a sentence. */
function blockCause(reason: QueueBlockReason): string {
  switch (reason) {
    case 'ready_miss':
      return 'You did not ready up in time for your last match, so you are temporarily banned from the queues';
    case 'match_cancelled':
      return 'Your last match was cancelled, so there is a short cooldown before you can queue again';
  }
}

/** What a blocked player is told when they click Join. */
export function queueBlockJoinRefusal(block: QueueBlock): string {
  return `${blockCause(block.reason)}. You can join again ${relativeTimestamp(block.until)}.`;
}

/** What a blocked player is told (by DM) when their auto-join was skipped. */
export function queueBlockAutojoinRefusal(block: QueueBlock, queueDisplayName: string): string {
  return (
    `You were not put back into the **${queueDisplayName}** queue automatically. ${blockCause(block.reason)}. ` +
    `You can join again ${relativeTimestamp(block.until)}.`
  );
}

/** "1 minute", "30 minutes", "1 hour", "1 hour 30 minutes": a ban length in words, rounded up to the minute. */
export function formatBanDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.ceil(ms / MINUTE_MS));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
  return parts.join(' ');
}

/**
 * What a player is told (by DM) when the ready-up ban has just been applied at `now` (in ms): why, for how long,
 * when it ends, and that it grows with every further miss.
 */
export function readyMissBanNotice(
  block: QueueBlock,
  now: number,
  config: QueuePenaltyConfig = QUEUE_PENALTY_CONFIG,
): string {
  const longest = Math.max(0, ...config.readyMissBanMs);
  return (
    `You did not ready up in time for your match, so you are banned from all queues for ` +
    `${formatBanDuration(block.until.getTime() - now)}. You can join again ${relativeTimestamp(block.until)}.\n` +
    `Every further missed ready-up makes the ban longer, up to ${formatBanDuration(longest)}. ` +
    `The count starts again after ${formatBanDuration(config.readyMissResetMs)} without a miss.`
  );
}
