/**
 * Queue penalties: what happens to the players of a queue match that did not take place.
 *
 * A player who has not readied up when the ready timeout cancels the match is banned from all queues, longer with
 * every miss in a row. Nothing in here applies to matches that are not run by a queue (see the MatchHandler tests
 * for a handler without a queue).
 */
import { EmulatedTextChannel, ScriptedPlayer, World } from '../emulator';
import {
  CLOSE_DELAY_MS,
  MESSAGE_UPDATE_MS,
  MINUTE_MS,
  READY_MISS_BAN_MS,
  READY_MISS_RESET_MS,
  READY_TIMEOUT_MS,
  fields,
  findMatch,
  isBlocked,
  joinQueue,
  letReadyUpTimeOut,
  matchOf,
  penaltyOf,
  readyMissRefusal,
  relativeTime,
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

  it('does not touch the players who were ready: they can queue again as soon as the match is closed', async () => {
    const match = await findMatch(world, 'duel-2v2', ['alice', 'bob', 'carol', 'dave']);
    const [ready1, ready2, late1, late2] = match.players;

    const timedOutAt = await letReadyUpTimeOut(world, match, [ready1, ready2]);
    await world.advance(CLOSE_DELAY_MS);

    for (const player of [ready1, ready2]) {
      expect(penaltyOf(world, player)).toEqual({ misses: 0, blockedUntil: null, reason: null, lastMissAt: null });
      expect((await player.clickIn(queue, 'Join Queue')).content).toBe('You joined the Duel 2v2 queue!');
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
      expect((await partner.clickIn(world.channel(name), 'Join Queue')).content).toMatch(/^You joined the /);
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
