/**
 * Queue penalties: what happens to the players of a queue match that did not take place.
 *
 * A player who has not readied up when the ready timeout cancels the match is banned from all queues, longer with
 * every miss in a row. After a match that its players cancelled (by vote, or by never agreeing on a result until the
 * vote timeout) everybody in it waits a minute before queueing again. Nothing in here applies to matches that are not run by a queue (see the MatchHandler tests
 * for a handler without a queue).
 */
import { EmulatedTextChannel, ScriptedPlayer, World } from '../emulator';
import {
  CANCEL_COOLDOWN_MS,
  CLOSE_DELAY_MS,
  MESSAGE_UPDATE_MS,
  MINUTE_MS,
  READY_MISS_BAN_MS,
  READY_MISS_RESET_MS,
  READY_TIMEOUT_MS,
  VOTE_TIMEOUT_MS,
  cancelCooldownRefusal,
  fields,
  findMatch,
  isBlocked,
  joinQueue,
  letReadyUpTimeOut,
  matchOf,
  penaltyOf,
  readyMissRefusal,
  relativeTime,
  startMatch,
  vote,
} from './helpers';

const JOINED_DUEL = 'You joined the Duel 1v1 queue!';

let world: World;
let duel: EmulatedTextChannel; // the 1v1 queue
let queue: EmulatedTextChannel; // the 2v2 queue
let dodger: ScriptedPlayer;
let partner: ScriptedPlayer;

beforeEach(async () => {
  world = await World.start();
  duel = world.channel('duel-1v1');
  queue = world.channel('duel-2v2');
  [dodger, partner] = world.players('dodger', 'partner');
});

afterEach(() => world.dispose());

/**
 * The dodger and the partner get a 1v1 match, only the partner readies up, the timeout passes and the match is
 * closed. Returns when the ready-up timed out (ms).
 */
async function dodgeOnce(): Promise<number> {
  await joinQueue(
    duel,
    [partner, dodger].filter((player) => !world.playerDoc(player)?.currentQueues.includes('duel_1v1')),
  );
  const timedOutAt = await letReadyUpTimeOut(world, matchOf(world, dodger), [partner]);
  await world.advance(CLOSE_DELAY_MS);
  return timedOutAt;
}

/** Moves the clock to the given point in time (ms). */
async function advanceTo(at: number): Promise<void> {
  await world.advance(at - Date.now());
}

describe('missing the ready-up', () => {
  it('bans the player for 1, 5, 30 and then 60 minutes, and says so on every join click until it is over', async () => {
    const bans: number[] = [];

    for (let miss = 1; miss <= 5; miss++) {
      const timedOutAt = await dodgeOnce();
      const state = penaltyOf(world, dodger);
      const until = state.blockedUntil!;
      bans.push(until - timedOutAt);
      expect(state).toEqual({ misses: miss, blockedUntil: until, reason: 'ready_miss', lastMissAt: timedOutAt });

      const refused = await dodger.clickIn(duel, 'Join Queue');
      expect(refused.content).toBe(readyMissRefusal(until));
      expect(refused.ephemeral).toBe(true);
      expect(world.playerDoc(dodger)?.currentQueues).toEqual([]);

      // Still banned one second before the end, free again at the end.
      await advanceTo(until - 1000);
      expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(readyMissRefusal(until));
      await advanceTo(until);
      expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
    }

    expect(bans).toEqual([1, 5, 30, 60, 60].map((minutes) => minutes * MINUTE_MS));
    expect(bans.slice(0, 4)).toEqual(READY_MISS_BAN_MS);
    expect(world.logs.error).toEqual([]);
  });

  it('tells the player when the ban ends with a timestamp that Discord shows as a countdown', async () => {
    const timedOutAt = await dodgeOnce();

    const refused = await dodger.clickIn(duel, 'Join Queue');

    expect(refused.content).toBe(
      'You did not ready up in time for your last match, so you are temporarily banned from the queues. ' +
        `You can join again <t:${(timedOutAt + MINUTE_MS) / 1000}:R>.`,
    );
    expect(relativeTime(timedOutAt + MINUTE_MS)).toBe(`<t:${(timedOutAt + MINUTE_MS) / 1000}:R>`);
  });

  it('does not touch the players who were ready: they are back in the queue as soon as the match is closed', async () => {
    const match = await findMatch(world, 'duel-2v2', ['alice', 'bob', 'carol', 'dave']);
    const [ready1, ready2, late1, late2] = match.players;

    const timedOutAt = await letReadyUpTimeOut(world, match, [ready1, ready2]);
    await world.advance(CLOSE_DELAY_MS);

    for (const player of [ready1, ready2]) {
      expect(penaltyOf(world, player)).toEqual({ misses: 0, blockedUntil: null, reason: null, lastMissAt: null });
      expect((await player.clickIn(queue, 'Join Queue')).content).toBe('You are already in this queue!');
    }
    for (const player of [late1, late2]) {
      expect(penaltyOf(world, player)).toEqual({
        misses: 1,
        blockedUntil: timedOutAt + MINUTE_MS,
        reason: 'ready_miss',
        lastMissAt: timedOutAt,
      });
      expect((await player.clickIn(queue, 'Join Queue')).content).toBe(readyMissRefusal(timedOutAt + MINUTE_MS));
    }
    await world.advance(MESSAGE_UPDATE_MS);
    expect(fields(queue.history[0])['Players in Queue']).toBe('2/4');
  });

  it('bans everybody when nobody readied up', async () => {
    await joinQueue(duel, [dodger, partner]);
    await letReadyUpTimeOut(world, matchOf(world, dodger));
    await world.advance(CLOSE_DELAY_MS);

    expect(isBlocked(world, dodger)).toBe(true);
    expect(isBlocked(world, partner)).toBe(true);
  });

  it('answers a join click during the close delay like for any player who is still in a match', async () => {
    await joinQueue(duel, [dodger, partner]);
    await letReadyUpTimeOut(world, matchOf(world, dodger), [partner]);

    expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe('You are already in a match!');
    expect(isBlocked(world, dodger)).toBe(true);
  });

  it('keeps the player out of every queue, also those of another gamemode', async () => {
    await world.dispose();
    const mode = (id: string, name: string) => ({
      id,
      pingRole: `${id}-lfg`,
      displayName: name,
      queues: [
        {
          id: `${id}_1v1`,
          displayName: `${name} 1v1`,
          mapPool: ['m1'],
          playerCount: 2,
          matchmakingAlgorithm: 'random teams',
        },
        {
          id: `${id}_2v2`,
          displayName: `${name} 2v2`,
          mapPool: ['m2'],
          playerCount: 4,
          matchmakingAlgorithm: 'random teams',
        },
      ],
    });
    world = await World.start({ gamemodes: [mode('alpha', 'Alpha'), mode('beta', 'Beta')] });
    [dodger, partner] = world.players('dodger', 'partner');
    await joinQueue(world.channel('alpha-1v1'), [dodger, partner]);
    const timedOutAt = await letReadyUpTimeOut(world, matchOf(world, dodger), [partner]);
    await world.advance(CLOSE_DELAY_MS);

    for (const name of ['alpha-1v1', 'alpha-2v2', 'beta-1v1', 'beta-2v2']) {
      expect((await dodger.clickIn(world.channel(name), 'Join Queue')).content).toBe(
        readyMissRefusal(timedOutAt + MINUTE_MS),
      );
      // The partner, who was ready, is already back in the queue the match came from.
      expect((await partner.clickIn(world.channel(name), 'Join Queue')).content).toMatch(
        name === 'alpha-1v1' ? /^You are already in this queue!$/ : /^You joined the /,
      );
    }
    expect(world.playerDoc(dodger)?.currentQueues).toEqual([]);
    expect(world.playerDoc(partner)?.currentQueues).toHaveLength(4);
  });

  it('only keeps the player from joining: leaving, the LFG role and the leaderboard still answer', async () => {
    await dodgeOnce();

    const leave = await dodger.clickIn(duel, 'Leave Queue');
    const lfg = await dodger.clickIn(duel, 'Enable LFG');
    const rank = await dodger.clickIn(world.channel('duel-leaderboard'), /rank/i);

    expect(leave.content).toBe('You are not in this queue!');
    expect(lfg.content).toBe('🚀 Notifications Enabled!');
    expect(dodger.hasRole('duel-lfg')).toBe(true);
    expect(rank.errors).toEqual([]);
    expect(rank.text).not.toContain('banned');
  });

  describe('the count of misses', () => {
    it('starts again after 24 hours without a missed ready-up', async () => {
      const firstMiss = await dodgeOnce();
      // The next ready-up times out exactly 24 hours after the first one did.
      await advanceTo(firstMiss + READY_MISS_RESET_MS - READY_TIMEOUT_MS);

      const secondMiss = await dodgeOnce();

      expect(secondMiss).toBe(firstMiss + READY_MISS_RESET_MS);
      expect(penaltyOf(world, dodger)).toMatchObject({ misses: 1, blockedUntil: secondMiss + MINUTE_MS });
    });

    it('goes on when the next miss comes within 24 hours of the last one', async () => {
      const firstMiss = await dodgeOnce();
      await advanceTo(firstMiss + READY_MISS_RESET_MS - READY_TIMEOUT_MS - 1000);

      const secondMiss = await dodgeOnce();

      expect(penaltyOf(world, dodger)).toMatchObject({ misses: 2, blockedUntil: secondMiss + 5 * MINUTE_MS });
    });

    it('is measured from the last miss, not from the first', async () => {
      const firstMiss = await dodgeOnce();
      await advanceTo(firstMiss + 20 * 60 * MINUTE_MS);
      const secondMiss = await dodgeOnce();
      // More than 24 hours after the first miss, less than 24 hours after the second.
      await advanceTo(secondMiss + 20 * 60 * MINUTE_MS);

      const thirdMiss = await dodgeOnce();

      expect(penaltyOf(world, dodger)).toMatchObject({ misses: 3, blockedUntil: thirdMiss + 30 * MINUTE_MS });
    });

    it('is not reduced by matches that the player did ready up for', async () => {
      await dodgeOnce();
      await world.advance(MINUTE_MS);
      await joinQueue(duel, [dodger, partner]);
      const played = matchOf(world, dodger);
      for (const player of played.players) await player.clickIn(played.channel, 'Ready Up!');
      await world.advance(MESSAGE_UPDATE_MS);
      for (const player of played.players) await player.clickIn(played.channel, 'Red Wins');
      await world.advance(CLOSE_DELAY_MS);

      const secondMiss = await dodgeOnce();

      expect(world.results()).toHaveLength(1);
      expect(penaltyOf(world, dodger)).toMatchObject({ misses: 2, blockedUntil: secondMiss + 5 * MINUTE_MS });
    });
  });

  describe.each([
    ['a graceful restart', false],
    ['a crash', true],
  ])('%s', (_name, kill) => {
    it('does not lift a running ban', async () => {
      await dodgeOnce();
      await world.advance(MINUTE_MS);
      const secondMiss = await dodgeOnce();
      const until = secondMiss + 5 * MINUTE_MS;

      await world.restartBot({ kill });
      await world.advance(MESSAGE_UPDATE_MS);

      expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(readyMissRefusal(until));
      expect((await dodger.clickIn(queue, 'Join Queue')).content).toBe(readyMissRefusal(until));
      expect((await partner.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
      await advanceTo(until);
      expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
    });

    it('does not reset the count of misses', async () => {
      await dodgeOnce();
      await world.advance(MINUTE_MS);
      await dodgeOnce();
      await world.advance(5 * MINUTE_MS);

      await world.restartBot({ kill });
      await world.advance(MESSAGE_UPDATE_MS);
      const thirdMiss = await dodgeOnce();

      expect(penaltyOf(world, dodger)).toMatchObject({ misses: 3, blockedUntil: thirdMiss + 30 * MINUTE_MS });
    });

    it('during the ready-up penalises nobody: the match did not time out', async () => {
      await joinQueue(duel, [dodger, partner]);
      await partner.clickIn(matchOf(world, dodger).channel, 'Ready Up!');
      await world.advance(READY_TIMEOUT_MS - 1000);

      await world.restartBot({ kill });
      await world.advance(MESSAGE_UPDATE_MS);

      expect(world.matches()[0]).toMatchObject({ outcome: 'cancelled' });
      expect(penaltyOf(world, dodger)).toEqual({ misses: 0, blockedUntil: null, reason: null, lastMissAt: null });
      expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
      expect((await partner.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
    });
  });

  it('penalises nobody when the match could not be set up', async () => {
    world.discord.failNext('channels.create');

    await joinQueue(duel, [dodger, partner]);
    await world.advance(READY_TIMEOUT_MS + CLOSE_DELAY_MS);

    expect(world.matches()[0]).toMatchObject({ state: 'closed', outcome: 'cancelled' });
    for (const player of [dodger, partner]) {
      expect(penaltyOf(world, player)).toEqual({ misses: 0, blockedUntil: null, reason: null, lastMissAt: null });
    }
    expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
  });
});

describe('the DM about the ready-up ban', () => {
  const banDms = (player: ScriptedPlayer): string[] =>
    player
      .dms()
      .map((message) => message.content ?? '')
      .filter((content) => content.includes('banned from all queues'));

  it('tells the player why, for how long and until when, and that further misses make it longer', async () => {
    const timedOutAt = await dodgeOnce();

    expect(banDms(dodger)).toEqual([
      'You did not ready up in time for your match, so you are banned from all queues for 1 minute. ' +
        `You can join again ${relativeTime(timedOutAt + MINUTE_MS)}.\n` +
        'Every further missed ready-up makes the ban longer, up to 1 hour. ' +
        'The count starts again after 24 hours without a miss.',
    ]);
    expect(banDms(partner)).toEqual([]);
  });

  it('names the longer ban of every further miss: 1 minute, 5 minutes, 30 minutes, 1 hour, 1 hour', async () => {
    for (let miss = 1; miss <= 5; miss++) {
      await dodgeOnce();
      await advanceTo(penaltyOf(world, dodger).blockedUntil!);
    }

    expect(banDms(dodger).map((content) => /all queues for ([^.]+)\./.exec(content)?.[1])).toEqual([
      '1 minute',
      '5 minutes',
      '30 minutes',
      '1 hour',
      '1 hour',
    ]);
  });

  it('goes to everybody who was not ready, and to nobody who was', async () => {
    const match = await findMatch(world, 'duel-2v2', ['alice', 'bob', 'carol', 'dave']);
    const [ready1, ready2, late1, late2] = match.players;

    await letReadyUpTimeOut(world, match, [ready1, ready2]);

    for (const player of [late1, late2]) expect(banDms(player)).toHaveLength(1);
    for (const player of [ready1, ready2]) expect(banDms(player)).toEqual([]);
  });

  it('still bans a player whose DMs are closed, and holds nothing up', async () => {
    dodger.user.dmsOpen = false;

    const timedOutAt = await dodgeOnce();

    expect(penaltyOf(world, dodger)).toMatchObject({ misses: 1, blockedUntil: timedOutAt + MINUTE_MS });
    expect(banDms(dodger)).toEqual([]);
    expect(world.playerDoc(partner)?.currentQueues).toEqual(['duel_1v1']);
  });

  it('is not sent for the one-minute cooldown after a cancelled match', async () => {
    const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    await vote(match, match.players, 'Cancel Match');
    await world.settle();

    expect(isBlocked(world, match.players[0])).toBe(true);
    for (const player of match.players) {
      expect(player.dms().filter((message) => /banned|cooldown/.test(message.content ?? ''))).toEqual([]);
    }
  });

  it('is not sent after a vote timeout either', async () => {
    const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    await world.advance(VOTE_TIMEOUT_MS);

    for (const player of match.players) expect(banDms(player)).toEqual([]);
  });
});

describe('the players who were ready when the ready-up timed out', () => {
  const FOUR = ['alice', 'bob', 'carol', 'dave'];
  const BACK_2V2 =
    'Your match was cancelled because not everyone readied up in time. You were ready, so you are back in ' +
    'the **Duel 2v2** queue, at the place you had.';
  const notices = (player: ScriptedPlayer) =>
    player
      .dms()
      .map((message) => message.content)
      // Without the match notification, whose content is the heading "**Match History**".
      .filter((content) => content !== '' && content !== '**Match History**');
  const queuesOf = (player: ScriptedPlayer) => world.playerDoc(player)?.currentQueues;

  it('are put back into the queue of the match when it closes, and told so by DM', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const [ready1, ready2, late1, late2] = match.players;

    await letReadyUpTimeOut(world, match, [ready1, ready2]);
    // Not yet: until the match closes they are still held in it.
    for (const player of match.players) expect(queuesOf(player)).toEqual([]);
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

    for (const player of [ready1, ready2]) {
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: ['duel_2v2'], currentMatch: null });
      expect(notices(player)).toEqual([BACK_2V2]);
    }
    for (const player of [late1, late2]) {
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
      // Nothing about being put back: only the notice about their ban.
      expect(notices(player)).toEqual([expect.stringContaining('you are banned from all queues for 1 minute')]);
      expect(isBlocked(world, player)).toBe(true);
    }
    expect(fields(queue.history[0])['Players in Queue']).toBe('2/4');
    expect(world.logs.error).toEqual([]);
  });

  it('get a new match right away when enough of them are back', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const [ready1, ready2] = match.players;
    await letReadyUpTimeOut(world, match, [ready1, ready2]);
    const [erin, frank] = world.players('erin', 'frank');
    await joinQueue(queue, [erin, frank]);

    await world.advance(CLOSE_DELAY_MS);

    const next = matchOf(world, erin);
    expect(next.players.map((player) => player.name).sort()).toEqual(
      [ready1.name, ready2.name, 'erin', 'frank'].sort(),
    );
    expect(next.doc().state).toBe('ready_up');
  });

  // More players than a match needs only wait when making a match failed (here twice, in the database).
  it('keep their place: they are matched before the players who joined while they were away', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const [ready1, ready2] = match.players;
    await letReadyUpTimeOut(world, match, [ready1, ready2]);
    const [x, y, z] = world.players('x', 'y', 'z');
    await joinQueue(queue, [x, y, z]);
    world.db.failNext('MatchResult.aggregate');

    await world.advance(CLOSE_DELAY_MS);

    // Waiting, in order: ready1, ready2, x, y, z - the first try (with four waiting) failed, the second took the
    // first four of five.
    const next = matchOf(world, x);
    expect(next.players.map((player) => player.name).sort()).toEqual([ready1.name, ready2.name, 'x', 'y'].sort());
    expect(queuesOf(z)).toEqual(['duel_2v2']);
  });

  it('are only put back into the queue the match came from, not into others they waited in', async () => {
    await partner.clickIn(queue, 'Join Queue');
    await dodgeOnce();

    expect(queuesOf(partner)).toEqual(['duel_1v1']);
  });

  it('are in the queue once, at their old place, when they also asked for auto-join', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const [ready1, ready2] = match.players;
    await letReadyUpTimeOut(world, match, [ready1, ready2]);
    await world.advance(MESSAGE_UPDATE_MS);
    await ready1.clickIn(match.channel, 'Auto-join');

    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

    expect(queuesOf(ready1)).toEqual(['duel_2v2']);
    expect(notices(ready1)).toEqual([BACK_2V2]);
    expect(fields(queue.history[0])['Players in Queue']).toBe('2/4');
    expect(world.logs.error).toEqual([]);
  });

  it('are not put back into a queue that was disabled in the meantime, and are told so', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const [ready1] = match.players;
    await letReadyUpTimeOut(world, match, [ready1]);
    await world.admin().slash('queue_disable', { in: queue });

    await world.advance(CLOSE_DELAY_MS);

    expect(queuesOf(ready1)).toEqual([]);
    expect(notices(ready1)).toEqual([
      'The **Duel 2v2** queue is currently disabled, so you were not put back into it automatically. ' +
        'Please join again once it is enabled.',
    ]);
  });

  it.each([
    ['a graceful shutdown', false],
    ['a crash', true],
  ])('are not in any queue after %s during the close delay', async (_name, kill) => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const [ready1, , late1] = match.players;
    await letReadyUpTimeOut(world, match, [ready1, match.players[1]]);

    await world.restartBot({ kill });
    await world.advance(MESSAGE_UPDATE_MS);

    expect(world.playerDoc(ready1)).toMatchObject({ currentQueues: [], currentMatch: null });
    expect(fields(world.channel('duel-2v2').history[0])['Players in Queue']).toBe('0/4');
    // The ban of those who were not ready is not lost with the match.
    expect(isBlocked(world, late1)).toBe(true);
    expect((await ready1.clickIn(world.channel('duel-2v2'), 'Join Queue')).content).toBe(
      'You joined the Duel 2v2 queue!',
    );
  });

  it('are put back even when they cannot be told', async () => {
    const shy = world.player('shy', { dmsOpen: false });
    await joinQueue(duel, [shy, dodger]);
    await letReadyUpTimeOut(world, matchOf(world, shy), [shy]);

    await world.advance(CLOSE_DELAY_MS);

    expect(queuesOf(shy)).toEqual(['duel_1v1']);
  });

  it("are not put back after a cancel vote or a vote timeout: that is everybody's cooldown", async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await vote(match, match.players.slice(0, 3), 'Cancel Match');

    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

    for (const player of match.players) expect(queuesOf(player)).toEqual([]);
  });
});

describe('auto-join while banned', () => {
  const skipped = (player: ScriptedPlayer) =>
    player
      .dms()
      .map((message) => message.content)
      .filter((content) => content.includes('automatically'));

  it('is skipped for the banned player, who is told by DM, and still works for the others', async () => {
    await joinQueue(duel, [dodger, partner]);
    const match = matchOf(world, dodger);
    const timedOutAt = await letReadyUpTimeOut(world, match, [partner]);
    await world.advance(MESSAGE_UPDATE_MS);
    await dodger.clickIn(match.channel, 'Auto-join');
    await partner.clickIn(match.channel, 'Auto-join');

    await world.advance(CLOSE_DELAY_MS);

    expect(world.playerDoc(dodger)).toMatchObject({ currentQueues: [], currentMatch: null });
    expect(world.playerDoc(partner)).toMatchObject({ currentQueues: ['duel_1v1'], currentMatch: null });
    expect(skipped(dodger)).toEqual([
      'You were not put back into the **Duel 1v1** queue automatically. You did not ready up in time for your ' +
        'last match, so you are temporarily banned from the queues. ' +
        `You can join again ${relativeTime(timedOutAt + MINUTE_MS)}.`,
    ]);
    expect(skipped(partner)).toEqual([]);
    expect(world.logs.error).toEqual([]);
  });

  it('still closes the match when the banned player cannot be DMed', async () => {
    const shy = world.player('shy', { dmsOpen: false });
    await joinQueue(duel, [shy, partner]);
    const match = matchOf(world, shy);
    await letReadyUpTimeOut(world, match, [partner]);
    await world.advance(MESSAGE_UPDATE_MS);
    await shy.clickIn(match.channel, 'Auto-join');

    await world.advance(CLOSE_DELAY_MS);

    expect(match.doc().state).toBe('closed');
    expect(world.playerDoc(shy)).toMatchObject({ currentQueues: [], currentMatch: null });
  });
});

describe('the cooldown after a cancelled match', () => {
  const FOUR = ['alice', 'bob', 'carol', 'dave'];
  const NO_PENALTY = { misses: 0, blockedUntil: null, reason: null, lastMissAt: null };

  it('after a cancel vote keeps every player of the match out of the queues for one minute', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    // Three of four cancel; the fourth, who did not vote for it, waits just the same.
    await vote(match, match.players.slice(0, 3), 'Cancel Match');
    const until = Date.now() + CANCEL_COOLDOWN_MS;
    await world.advance(CLOSE_DELAY_MS);

    for (const player of match.players) {
      expect(penaltyOf(world, player)).toEqual({ ...NO_PENALTY, blockedUntil: until, reason: 'match_cancelled' });
      const refused = await player.clickIn(queue, 'Join Queue');
      expect(refused.content).toBe(cancelCooldownRefusal(until));
      expect(refused.ephemeral).toBe(true);
      expect((await player.clickIn(duel, 'Join Queue')).content).toBe(cancelCooldownRefusal(until));
    }
    await advanceTo(until - 1000);
    expect((await match.players[0].clickIn(queue, 'Join Queue')).content).toBe(cancelCooldownRefusal(until));
    await advanceTo(until);
    for (const player of match.players) {
      expect((await player.clickIn(queue, 'Join Queue')).content).toBe('You joined the Duel 2v2 queue!');
    }
    expect(world.logs.error).toEqual([]);
  });

  it('after the vote timeout does the same', async () => {
    const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    const timesOutAt = Date.now() - MESSAGE_UPDATE_MS + VOTE_TIMEOUT_MS;
    await advanceTo(timesOutAt);
    await world.advance(CLOSE_DELAY_MS);
    const until = timesOutAt + CANCEL_COOLDOWN_MS;

    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled' });
    for (const player of match.players) {
      expect(penaltyOf(world, player)).toEqual({ ...NO_PENALTY, blockedUntil: until, reason: 'match_cancelled' });
      expect((await player.clickIn(duel, 'Join Queue')).content).toBe(cancelCooldownRefusal(until));
    }
    await advanceTo(until);
    expect((await match.players[0].clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
  });

  it('does not grow: the tenth cancelled match in a row still costs one minute and no miss is counted', async () => {
    for (let round = 0; round < 10; round++) {
      const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
      await vote(match, match.players, 'Cancel Match');
      const until = Date.now() + CANCEL_COOLDOWN_MS;
      await world.advance(CLOSE_DELAY_MS);

      expect(penaltyOf(world, match.players[0])).toEqual({
        ...NO_PENALTY,
        blockedUntil: until,
        reason: 'match_cancelled',
      });
      await advanceTo(until);
    }
  });

  it('does not shorten a ban for a missed ready-up, and does not reset its count', async () => {
    // Three misses of the dodger within a day, then a cancelled match right after the third ban.
    for (let miss = 0; miss < 3; miss++) {
      await dodgeOnce();
      await advanceTo(penaltyOf(world, dodger).blockedUntil!);
    }
    await joinQueue(duel, [dodger, partner]);
    const match = matchOf(world, dodger);
    for (const player of match.players) await player.clickIn(match.channel, 'Ready Up!');
    await world.advance(MESSAGE_UPDATE_MS);
    await vote(match, match.players, 'Cancel Match');
    await world.advance(CLOSE_DELAY_MS + CANCEL_COOLDOWN_MS);

    const fourthMiss = await dodgeOnce();

    expect(penaltyOf(world, dodger)).toMatchObject({ misses: 4, blockedUntil: fourthMiss + 60 * MINUTE_MS });
  });

  it('keeps the auto-join of the cancelled match from putting the players back, and tells them by DM', async () => {
    const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    await vote(match, match.players, 'Cancel Match');
    const until = Date.now() + CANCEL_COOLDOWN_MS;
    await world.advance(MESSAGE_UPDATE_MS);
    const [asked, other] = match.players;
    await asked.clickIn(match.channel, 'Auto-join');

    await world.advance(CLOSE_DELAY_MS);

    expect(world.playerDoc(asked)).toMatchObject({ currentQueues: [], currentMatch: null });
    expect(asked.dms().at(-1)?.content).toBe(
      'You were not put back into the **Duel 1v1** queue automatically. Your last match was cancelled, so there ' +
        `is a short cooldown before you can queue again. You can join again ${relativeTime(until)}.`,
    );
    expect(other.dms().filter((message) => message.content.includes('automatically'))).toEqual([]);
  });

  describe('is not applied', () => {
    async function expectFree(players: ScriptedPlayer[], channel: EmulatedTextChannel, joined: string) {
      for (const player of players) {
        expect(penaltyOf(world, player)).toEqual(NO_PENALTY);
        expect((await player.clickIn(channel, 'Join Queue')).content).toBe(joined);
      }
    }

    it('after a completed match', async () => {
      const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
      await vote(match, match.players, 'Red Wins');
      await world.advance(CLOSE_DELAY_MS);

      await expectFree(match.players, duel, JOINED_DUEL);
    });

    it.each([
      ['waiting for ready-ups', false],
      ['in progress', true],
    ])('after a match that was force-cancelled by a graceful shutdown while %s', async (_name, started) => {
      const match = started ? await startMatch(world, 'duel-2v2', FOUR) : await findMatch(world, 'duel-2v2', FOUR);

      await world.restartBot();
      await world.advance(MESSAGE_UPDATE_MS);

      expect(match.doc()).toMatchObject({ outcome: 'cancelled' });
      await expectFree(match.players.slice(0, 3), queue, 'You joined the Duel 2v2 queue!');
    });

    it('after a match that a crash killed and the startup reset cancelled', async () => {
      const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);

      await world.restartBot({ kill: true });
      await world.advance(MESSAGE_UPDATE_MS);

      expect(match.doc()).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
      await expectFree(match.players, duel, JOINED_DUEL);
    });

    it('after a match that an administrator force-cancelled through the handler', async () => {
      const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
      const handler = world.bot!.getGamemodes()[0].getQueueByChannelId(duel.id)!.getActiveMatches()[0];

      await handler.forceCancel('Decided by an administrator');
      await world.settle();

      expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled' });
      await expectFree(match.players, duel, JOINED_DUEL);
    });

    it('after a match that could not be set up', async () => {
      world.discord.failNext('channels.create');
      const [alice, bob] = world.players('alice', 'bob');

      await joinQueue(duel, [alice, bob]);

      expect(world.matches()[0]).toMatchObject({ state: 'closed', outcome: 'cancelled' });
      await expectFree([alice, bob], duel, JOINED_DUEL);
    });
  });
});

describe('/queue_unban', () => {
  let admin: ScriptedPlayer;

  beforeEach(() => {
    admin = world.admin();
  });

  it('lifts the ban of a player and forgets their missed ready-ups', async () => {
    await dodgeOnce();
    await world.advance(MINUTE_MS);
    await dodgeOnce();
    expect(penaltyOf(world, dodger).misses).toBe(2);
    expect((await dodger.clickIn(duel, 'Join Queue')).content).toMatch(/temporarily banned/);

    const reply = await admin.slash('queue_unban', { in: duel, options: { user: dodger.id } });

    expect(reply.content).toBe(
      `The queue ban of ${dodger.mention} has been lifted and their missed ready-ups are forgotten.`,
    );
    expect(reply.ephemeral).toBe(true);
    expect(penaltyOf(world, dodger)).toEqual({ misses: 0, blockedUntil: null, reason: null, lastMissAt: null });
    expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
    // The next miss is a first miss again: one minute.
    const nextMiss = await dodgeOnce();
    expect(penaltyOf(world, dodger)).toMatchObject({ misses: 1, blockedUntil: nextMiss + MINUTE_MS });
  });

  it('lifts the cooldown after a cancelled match', async () => {
    const match = await startMatch(world, 'duel-1v1', ['dodger', 'partner']);
    await vote(match, match.players, 'Cancel Match');
    await world.advance(CLOSE_DELAY_MS);

    await admin.slash('queue_unban', { in: duel, options: { user: dodger.id } });

    expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
    // Only the player named: the other one still waits.
    expect((await partner.clickIn(duel, 'Join Queue')).content).toMatch(/short cooldown/);
  });

  it('is not tied to a queue channel: it works from any channel', async () => {
    await dodgeOnce();

    for (const channel of [world.channel('duel-leaderboard'), world.channel('duel-results'), queue]) {
      const reply = await admin.slash('queue_unban', { in: channel, options: { user: dodger.id } });
      expect(reply.content).not.toContain('can only be used');
    }
    expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
  });

  it('says so when there is nothing to lift, also for a user who never used the bot', async () => {
    const stranger = world.player('stranger');

    const known = await admin.slash('queue_unban', { in: duel, options: { user: partner.id } });
    await partner.clickIn(duel, 'Join Queue');
    const again = await admin.slash('queue_unban', { in: duel, options: { user: partner.id } });
    const unknown = await admin.slash('queue_unban', { in: duel, options: { user: stranger.id } });

    for (const [reply, player] of [
      [known, partner],
      [again, partner],
      [unknown, stranger],
    ] as const) {
      expect(reply.content).toBe(`${player.mention} has no queue ban and no missed ready-ups.`);
      expect(reply.ephemeral).toBe(true);
    }
    expect(world.playerDoc(stranger)).toBeUndefined();
    expect(world.playerDoc(partner)?.currentQueues).toEqual(['duel_1v1']);
  });

  it('stays lifted across a restart', async () => {
    await dodgeOnce();
    await admin.slash('queue_unban', { in: duel, options: { user: dodger.id } });

    await world.restartBot();
    await world.advance(MESSAGE_UPDATE_MS);

    expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(JOINED_DUEL);
  });

  it('is refused for a non-admin, even when Discord delivers it: nobody unbans themselves or a friend', async () => {
    const timedOutAt = await dodgeOnce();
    const before = penaltyOf(world, dodger);
    expect(() => world.discord.validateCommand(dodger.id, 'queue_unban', { user: dodger.id })).toThrow(/not available/);

    const own = await dodger.slash('queue_unban', { in: duel, force: true, options: { user: dodger.id } });
    const friend = await partner.slash('queue_unban', { in: duel, force: true, options: { user: dodger.id } });

    for (const reply of [own, friend]) {
      expect(reply.content).toBe('You need to be an administrator to use this command.');
      expect(reply.ephemeral).toBe(true);
    }
    expect(penaltyOf(world, dodger)).toEqual(before);
    expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(readyMissRefusal(timedOutAt + MINUTE_MS));
  });

  it('reports a failure and leaves the ban in place when the database fails', async () => {
    await dodgeOnce();
    world.db.failNext('Player.updateOne');

    const reply = await admin.slash('queue_unban', { in: duel, options: { user: dodger.id } });

    expect(reply.content).toBe('An error occurred while executing the command.');
    expect(isBlocked(world, dodger)).toBe(true);
  });
});
