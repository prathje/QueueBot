/** Unit tests for the pure parts of the queue penalties: the escalation of the ready-up ban and the texts. */
import {
  QUEUE_PENALTY_CONFIG,
  QueuePenaltyConfig,
  activeQueueBlock,
  formatBanDuration,
  nextReadyMiss,
  queueBlockAutojoinRefusal,
  queueBlockJoinRefusal,
  readyMissBanNotice,
} from '../src/services/queue_penalties';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-03-01T12:00:00.000Z');

describe('QUEUE_PENALTY_CONFIG', () => {
  it('bans for 1, 5, 30 and 60 minutes and forgets misses after 24 hours', () => {
    expect(QUEUE_PENALTY_CONFIG.readyMissBanMs).toEqual([1 * MINUTE, 5 * MINUTE, 30 * MINUTE, 60 * MINUTE]);
    expect(QUEUE_PENALTY_CONFIG.readyMissResetMs).toBe(24 * HOUR);
  });

  it('has a cooldown of one minute after a cancelled match', () => {
    expect(QUEUE_PENALTY_CONFIG.cancelCooldownMs).toBe(MINUTE);
  });

  it('cannot be changed by accident at runtime', () => {
    expect(Object.isFrozen(QUEUE_PENALTY_CONFIG)).toBe(true);
    expect(Object.isFrozen(QUEUE_PENALTY_CONFIG.readyMissBanMs)).toBe(true);
  });
});

describe('nextReadyMiss', () => {
  it('gives a player without misses the first, shortest ban', () => {
    expect(nextReadyMiss({ readyMisses: 0, lastReadyMissAt: null }, NOW)).toEqual({ readyMisses: 1, banMs: MINUTE });
  });

  it('treats a player stored before the penalties existed like one without misses', () => {
    expect(nextReadyMiss({}, NOW)).toEqual({ readyMisses: 1, banMs: MINUTE });
    expect(nextReadyMiss({ readyMisses: null, lastReadyMissAt: undefined }, NOW)).toEqual({
      readyMisses: 1,
      banMs: MINUTE,
    });
  });

  it('escalates with every miss in a row: 1, 5, 30, 60 minutes, then 60 minutes for every further one', () => {
    const bans: number[] = [];
    let state = { readyMisses: 0, lastReadyMissAt: null as Date | null };
    for (let miss = 1; miss <= 7; miss++) {
      const at = NOW + miss * HOUR;
      const next = nextReadyMiss(state, at);
      expect(next.readyMisses).toBe(miss);
      bans.push(next.banMs / MINUTE);
      state = { readyMisses: next.readyMisses, lastReadyMissAt: new Date(at) };
    }

    expect(bans).toEqual([1, 5, 30, 60, 60, 60, 60]);
  });

  it('keeps counting up to the last moment before the reset window is over', () => {
    const last = new Date(NOW - (24 * HOUR - 1));

    expect(nextReadyMiss({ readyMisses: 2, lastReadyMissAt: last }, NOW)).toEqual({
      readyMisses: 3,
      banMs: 30 * MINUTE,
    });
  });

  it('starts again with the first ban once the last miss is 24 hours ago', () => {
    const last = new Date(NOW - 24 * HOUR);

    expect(nextReadyMiss({ readyMisses: 3, lastReadyMissAt: last }, NOW)).toEqual({ readyMisses: 1, banMs: MINUTE });
    expect(nextReadyMiss({ readyMisses: 9, lastReadyMissAt: new Date(NOW - 30 * 24 * HOUR) }, NOW)).toEqual({
      readyMisses: 1,
      banMs: MINUTE,
    });
  });

  it('measures the window from the last miss, however long ago the first one was', () => {
    // Misses every 23 hours never reset.
    let state = { readyMisses: 0, lastReadyMissAt: null as Date | null };
    for (let miss = 1; miss <= 4; miss++) {
      const at = NOW + miss * 23 * HOUR;
      state = { readyMisses: nextReadyMiss(state, at).readyMisses, lastReadyMissAt: new Date(at) };
    }

    expect(state.readyMisses).toBe(4);
  });

  it('accepts the time of the last miss as a date, a number or a date string', () => {
    const last = NOW - HOUR;

    for (const lastReadyMissAt of [new Date(last), last, new Date(last).toISOString() as unknown as Date]) {
      expect(nextReadyMiss({ readyMisses: 1, lastReadyMissAt }, NOW).readyMisses).toBe(2);
    }
  });

  it('does not trust a broken stored state', () => {
    const recent = new Date(NOW - HOUR);

    expect(nextReadyMiss({ readyMisses: -3, lastReadyMissAt: recent }, NOW)).toEqual({ readyMisses: 1, banMs: MINUTE });
    expect(nextReadyMiss({ readyMisses: NaN, lastReadyMissAt: recent }, NOW).readyMisses).toBe(1);
    expect(nextReadyMiss({ readyMisses: 2.9, lastReadyMissAt: recent }, NOW).readyMisses).toBe(3);
    expect(nextReadyMiss({ readyMisses: 2, lastReadyMissAt: new Date('nonsense') }, NOW).readyMisses).toBe(1);
    // A counter without the time of the last miss cannot be placed in the window: it starts again.
    expect(nextReadyMiss({ readyMisses: 2, lastReadyMissAt: null }, NOW).readyMisses).toBe(1);
  });

  it('follows the given configuration', () => {
    const config: QueuePenaltyConfig = { readyMissBanMs: [10, 20], readyMissResetMs: 1000, cancelCooldownMs: 5 };

    expect(nextReadyMiss({}, NOW, config)).toEqual({ readyMisses: 1, banMs: 10 });
    expect(nextReadyMiss({ readyMisses: 1, lastReadyMissAt: NOW - 999 }, NOW, config).banMs).toBe(20);
    expect(nextReadyMiss({ readyMisses: 5, lastReadyMissAt: NOW - 999 }, NOW, config).banMs).toBe(20);
    expect(nextReadyMiss({ readyMisses: 5, lastReadyMissAt: NOW - 1000 }, NOW, config).banMs).toBe(10);
    expect(nextReadyMiss({}, NOW, { ...config, readyMissBanMs: [] })).toEqual({ readyMisses: 1, banMs: 0 });
  });

  it('does not change the state it is given', () => {
    const state = Object.freeze({ readyMisses: 1, lastReadyMissAt: new Date(NOW - HOUR) });

    nextReadyMiss(state, NOW);

    expect(state).toEqual({ readyMisses: 1, lastReadyMissAt: new Date(NOW - HOUR) });
  });
});

describe('activeQueueBlock', () => {
  it('is null for a player without a block', () => {
    expect(activeQueueBlock({}, NOW)).toBeNull();
    expect(activeQueueBlock({ queueBlockedUntil: null, queueBlockReason: null }, NOW)).toBeNull();
  });

  it('is the block while it runs, and null from the moment it ends', () => {
    const player = { queueBlockedUntil: new Date(NOW + MINUTE), queueBlockReason: 'ready_miss' as const };

    expect(activeQueueBlock(player, NOW)).toEqual({ until: new Date(NOW + MINUTE), reason: 'ready_miss' });
    expect(activeQueueBlock(player, NOW + MINUTE - 1)).not.toBeNull();
    expect(activeQueueBlock(player, NOW + MINUTE)).toBeNull();
    expect(activeQueueBlock(player, NOW + HOUR)).toBeNull();
  });

  it('understands a date that came back from the database as a string', () => {
    const until = new Date(NOW + MINUTE).toISOString() as unknown as Date;

    expect(activeQueueBlock({ queueBlockedUntil: until, queueBlockReason: 'ready_miss' }, NOW)?.until).toEqual(
      new Date(NOW + MINUTE),
    );
  });

  it('ignores a date that is none', () => {
    expect(activeQueueBlock({ queueBlockedUntil: new Date('nonsense') }, NOW)).toBeNull();
  });
});

describe('the texts for a blocked player', () => {
  const until = new Date('2026-03-01T12:05:00.000Z');
  const unix = until.getTime() / 1000;

  it('say why and, with a relative Discord timestamp, until when', () => {
    expect(queueBlockJoinRefusal({ until, reason: 'ready_miss' })).toBe(
      'You did not ready up in time for your last match, so you are temporarily banned from the queues. ' +
        `You can join again <t:${unix}:R>.`,
    );
    expect(queueBlockAutojoinRefusal({ until, reason: 'ready_miss' }, 'Duel 1v1')).toBe(
      'You were not put back into the **Duel 1v1** queue automatically. You did not ready up in time for your ' +
        `last match, so you are temporarily banned from the queues. You can join again <t:${unix}:R>.`,
    );
  });

  it('name the cancelled match as the reason for a cooldown', () => {
    expect(queueBlockJoinRefusal({ until, reason: 'match_cancelled' })).toBe(
      'Your last match was cancelled, so there is a short cooldown before you can queue again. ' +
        `You can join again <t:${unix}:R>.`,
    );
    expect(queueBlockAutojoinRefusal({ until, reason: 'match_cancelled' }, 'Duel 1v1')).toBe(
      'You were not put back into the **Duel 1v1** queue automatically. Your last match was cancelled, so there ' +
        `is a short cooldown before you can queue again. You can join again <t:${unix}:R>.`,
    );
  });

  it('round the end up to the next full second, so that the countdown never ends before the block', () => {
    const text = queueBlockJoinRefusal({ until: new Date(until.getTime() + 1), reason: 'ready_miss' });

    expect(text).toContain(`<t:${unix + 1}:R>`);
  });
});

describe('the notice about a ready-up ban', () => {
  it.each([
    [1 * MINUTE, '1 minute'],
    [5 * MINUTE, '5 minutes'],
    [30 * MINUTE, '30 minutes'],
    [60 * MINUTE, '1 hour'],
    [90 * MINUTE, '1 hour 30 minutes'],
    [121 * MINUTE, '2 hours 1 minute'],
    [24 * HOUR, '24 hours'],
    [1, '1 minute'],
    [0, '1 minute'],
    [5 * MINUTE + 1, '6 minutes'],
  ])('puts %d ms into words as "%s"', (ms, words) => {
    expect(formatBanDuration(ms)).toBe(words);
  });

  it('says why, for how long, until when (as a countdown) and that further misses escalate', () => {
    const until = new Date(NOW + 5 * MINUTE);

    expect(readyMissBanNotice({ until, reason: 'ready_miss' }, NOW)).toBe(
      'You did not ready up in time for your match, so you are banned from all queues for 5 minutes. ' +
        `You can join again <t:${until.getTime() / 1000}:R>.\n` +
        'Every further missed ready-up makes the ban longer, up to 1 hour. ' +
        'The count starts again after 24 hours without a miss.',
    );
  });

  it('takes the longest ban and the reset from the configuration', () => {
    const config: QueuePenaltyConfig = {
      readyMissBanMs: [2 * MINUTE, 10 * MINUTE],
      readyMissResetMs: 2 * HOUR,
      cancelCooldownMs: MINUTE,
    };

    const text = readyMissBanNotice({ until: new Date(NOW + 2 * MINUTE), reason: 'ready_miss' }, NOW, config);

    expect(text).toContain('for 2 minutes.');
    expect(text).toContain('up to 10 minutes.');
    expect(text).toContain('after 2 hours without a miss.');
  });
});
