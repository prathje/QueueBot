import { EmulatedTextChannel, World } from '../emulator';
import {
  CLOSE_DELAY_MS,
  MESSAGE_UPDATE_MS,
  RunningMatch,
  fields,
  findMatch,
  joinQueue,
  startMatch,
  vote,
  IDLE_CHANNELS,
  TOURNAMENT_CHANNELS,
} from './helpers';

const FOUR = ['alice', 'bob', 'carol', 'dave'];

/** Rating rows without their storage ids, in a stable order. */
function ratingRows(world: World): Record<string, unknown>[] {
  return world
    .ratings()
    .map(({ _id, ...row }) => {
      void _id;
      return row;
    })
    .sort((a, b) => `${a.matchId}${a.player}`.localeCompare(`${b.matchId}${b.player}`));
}

describe('restart', () => {
  let world: World;
  let queue: EmulatedTextChannel;

  beforeEach(async () => {
    world = await World.start();
    queue = world.channel('duel-2v2');
  });

  afterEach(() => world.dispose());

  describe.each([
    ['waiting for ready-ups', 'ready_up', (w: World) => findMatch(w, 'duel-2v2', FOUR)],
    ['in progress', 'in_progress', (w: World) => startMatch(w, 'duel-2v2', FOUR)],
  ])('crash while a match is %s', (_name, state, arrange) => {
    let match: RunningMatch;
    let queueMessageId: string;

    beforeEach(async () => {
      match = await arrange(world);
      expect(match.doc().state).toBe(state);
      queueMessageId = queue.history[0].id;

      await world.restartBot({ kill: true });
      await world.advance(MESSAGE_UPDATE_MS);
    });

    it('cancels the match and deletes its channels on startup', () => {
      expect(match.doc()).toMatchObject({
        state: 'cancelled',
        outcome: 'cancelled',
        discordChannelId: null,
        discordVoiceChannel1Id: null,
        discordVoiceChannel2Id: null,
      });
      expect(match.channel.deleted).toBe(true);
      expect(world.channelsUnder('Duel Arena').map((channel) => channel.name)).toEqual([
        'duel-results',
        'duel-lfg',
        'duel-leaderboard',
        'duel-1v1',
        'duel-2v2',
        ...TOURNAMENT_CHANNELS,
      ]);
      expect(world.logs.error).toEqual([]);
    });

    it('frees the players, who can queue again', async () => {
      for (const player of match.players) {
        expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
      }

      const reply = await match.players[0].clickIn(queue, 'Join Queue');

      expect(reply.content).toBe('You joined the Duel 2v2 queue!');
    });

    it('reuses the queue message instead of posting a second one', () => {
      expect(queue.history.map((message) => message.id)).toEqual([queueMessageId]);
      expect(fields(queue.history[0])['Players in Queue']).toBe('0/4');
      expect(queue.history[0].findButton('Join Queue')?.disabled).toBe(false);
    });

    it('records no result and tells nobody', () => {
      expect(world.results()).toEqual([]);
      expect(world.ratings()).toEqual([]);
      expect(world.channel('duel-results').history).toEqual([]);
      // The DM still announces the match, with a link to a channel that no longer exists.
      expect(match.players[0].dms().map((dm) => dm.embed?.title)).toEqual(['🎮 Match Found!']);
    });

    it('can run a new match with the same players afterwards', async () => {
      const next = await startMatch(world, 'duel-2v2', FOUR);
      await vote(next, [next.red[0], next.red[1], next.blue[0]], 'Red Wins');

      expect(next.id).not.toBe(match.id);
      expect(world.results().map((result) => result.matchId)).toEqual([next.id]);
    });
  });

  describe('crash', () => {
    it('silently drops the players who were waiting in a queue', async () => {
      const [alice, bob] = world.players('alice', 'bob');
      await joinQueue(queue, [alice, bob]);
      await world.advance(MESSAGE_UPDATE_MS);
      expect(fields(queue.history[0])['Players in Queue']).toBe('2/4');

      await world.restartBot({ kill: true });
      await world.advance(MESSAGE_UPDATE_MS);

      expect(fields(queue.history[0])['Players in Queue']).toBe('0/4');
      expect(world.playerDoc(alice)?.currentQueues).toEqual([]);
      expect(alice.dms()).toEqual([]);
      expect((await alice.clickIn(queue, 'Leave Queue')).content).toBe('You are not in this queue!');
    });

    it('keeps a result that was decided before the crash and deletes the channels of that match', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);
      await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
      const before = ratingRows(world);

      // The bot dies during the ten seconds between the result and the close.
      await world.restartBot({ kill: true });

      expect(match.channel.deleted).toBe(true);
      expect(match.doc()).toMatchObject({
        state: 'completed',
        outcome: 'completed',
        winningTeam: 1,
        discordChannelId: null,
      });
      expect(world.results()).toHaveLength(1);
      expect(ratingRows(world)).toEqual(before);
      expect(world.playerDoc(match.players[0])?.currentMatch).toBeNull();
    });

    it('fails clicks while the bot is down and serves them again afterwards', async () => {
      const alice = world.player('alice');
      await world.killBot();

      expect((await alice.tryClickIn(queue, 'Join Queue')).acknowledged).toBe(false);
      await world.boot();

      expect((await alice.clickIn(queue, 'Join Queue')).content).toBe('You joined the Duel 2v2 queue!');
    });
  });

  describe('graceful shutdown', () => {
    it('marks the queues as sleeping and takes the buttons off the leaderboard', async () => {
      await world.shutdownBot();

      for (const name of ['duel-1v1', 'duel-2v2']) {
        const [message] = world.channel(name).history;
        expect(fields(message)).toEqual({
          Status: '💤 Queue is currently sleeping',
          Info: 'Bot is restarting or shutting down',
        });
        expect(message.buttons.map((button) => [button.label, button.disabled])).toEqual([
          ['Join Queue', true],
          ['Leave Queue', true],
        ]);
      }
      expect(world.channel('duel-leaderboard').history[0].buttons).toEqual([]);
      expect(world.channel('duel-leaderboard').history[0].embed?.title).toBe('🏆 Duel Arena Leaderboard');
    });

    it('leaves no timers behind and logs no errors', async () => {
      await joinQueue(queue, world.players('alice', 'bob'));
      await startMatch(world, 'duel-1v1', ['carol', 'dave']);

      const { leftoverTimers } = await world.shutdownBot();

      expect(leftoverTimers).toBe(0);
      expect(world.logs.error).toEqual([]);
    });

    it('tells the players who were waiting in a queue and removes them', async () => {
      const [alice, bob] = world.players('alice', 'bob');
      await joinQueue(queue, [alice, bob]);

      await world.restartBot();
      await world.advance(MESSAGE_UPDATE_MS);

      for (const player of [alice, bob]) {
        expect(player.dms().map((dm) => dm.content)).toEqual([
          "The bot is restarting — you've been removed from the **Duel 2v2** queue. Please re-join once it's back up.",
        ]);
        expect(world.playerDoc(player)?.currentQueues).toEqual([]);
      }
      expect(fields(queue.history[0])['Players in Queue']).toBe('0/4');
    });

    it('still shuts down when a waiting player cannot be DMed', async () => {
      const alice = world.player('alice', { dmsOpen: false });
      await alice.clickIn(queue, 'Join Queue');

      await world.restartBot();
      await world.advance(MESSAGE_UPDATE_MS);

      expect(world.playerDoc(alice)?.currentQueues).toEqual([]);
      expect(queue.history[0].findButton('Join Queue')?.disabled).toBe(false);
    });

    it('cancels a running match, deletes its channels and frees the players', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);
      const queueMessageId = queue.history[0].id;

      await world.restartBot();
      await world.advance(MESSAGE_UPDATE_MS);

      expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled', discordChannelId: null });
      expect(match.channel.deleted).toBe(true);
      expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
      for (const player of match.players) {
        expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
        expect(player.dms().map((dm) => dm.embed?.title)).toEqual(['Match Cancelled ❌']);
      }
      expect(world.results()).toEqual([]);
      expect(queue.history.map((message) => message.id)).toEqual([queueMessageId]);
      expect(fields(queue.history[0])['Players in Queue']).toBe('0/4');
    });

    it('does not report a match cancelled by the shutdown in the results channel', async () => {
      await startMatch(world, 'duel-2v2', FOUR);

      await world.shutdownBot();

      expect(world.channel('duel-results').history).toEqual([]);
    });
  });

  describe('ratings', () => {
    it('are the same after a restart as before (rebuilt from the stored results)', async () => {
      const names = [...FOUR, 'erin', 'frank'];
      // Five matches with changing line-ups and winners, hours to days apart so that rating decay matters.
      for (let round = 0; round < 5; round++) {
        const lineUp = [0, 1, 2, 3].map((offset) => names[(round + offset) % names.length]);
        const match = await startMatch(world, 'duel-2v2', lineUp);
        const winners = round % 2 === 0 ? match.red : match.blue;
        const loser = round % 2 === 0 ? match.blue[0] : match.red[0];
        await vote(match, [...winners, loser], round % 2 === 0 ? 'Red Wins' : 'Blue Wins');
        await world.advance(CLOSE_DELAY_MS + (round + 1) * 9 * 60 * 60 * 1000);
      }
      const before = ratingRows(world);
      expect(before).toHaveLength(20);

      await world.restartBot({ kill: true });
      await world.advance(MESSAGE_UPDATE_MS);

      expect(ratingRows(world)).toEqual(before);
      expect(world.channel('duel-leaderboard').history).toHaveLength(1);
      expect(fields(world.channel('duel-leaderboard').history[0]).Player.split('\n')).toHaveLength(6);
      // They really were rebuilt, not just left alone.
      expect(world.db.ops).toContain('Rating.deleteMany');
    });

    it('decay only shows on the leaderboard when it is rendered again: on the next result or boot', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);
      await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
      await world.advance(CLOSE_DELAY_MS);
      const leaderboard = world.channel('duel-leaderboard');
      const topRating = () => Number(fields(leaderboard.history[0]).Rating.split(' ')[0]);
      const fresh = topRating();

      // Thirty idle days: the stored ratings decay, the message is not touched.
      await world.advance(30 * 24 * 60 * 60 * 1000);
      expect(topRating()).toBe(fresh);

      await world.restartBot({ kill: true });
      await world.advance(MESSAGE_UPDATE_MS);
      expect(topRating()).toBeLessThan(fresh);
    });

    it('are rebuilt from the results when the rating rows were lost', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);
      await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
      await world.advance(CLOSE_DELAY_MS);
      const before = ratingRows(world);
      await world.killBot();
      await world.db.models.Rating.deleteMany({});

      await world.boot();

      expect(ratingRows(world)).toEqual(before);
    });
  });

  describe('queue settings', () => {
    it('are not persisted: a disabled queue is enabled again after a restart', async () => {
      await world.admin().slash('queue_disable', { in: queue });
      await world.admin().slash('queue_map_add', { in: queue, options: { map: 'ctf_extra' } });
      await world.advance(MESSAGE_UPDATE_MS);
      expect(fields(queue.history[0]).Status).toBe('🚫 **Queue Disabled**');

      await world.restartBot({ kill: true });
      await world.advance(MESSAGE_UPDATE_MS);

      expect(fields(queue.history[0])).toEqual({ 'Players in Queue': '0/4', Algorithm: 'fair teams' });
      expect(queue.history[0].embed?.description).toBe('**Map Pool:** ctf_one, ctf_two, ctf_three');
    });
  });
});
