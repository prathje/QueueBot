import { ChannelType } from 'discord.js';
import { EmulatedTextChannel, World } from '../emulator';
import { MESSAGE_UPDATE_MS, fields } from './helpers';

/** name -> type of every channel, in creation order. */
function layout(world: World, category: string): string[] {
  return world.channelsUnder(category).map((channel) => `${ChannelType[channel.type]} ${channel.name}`);
}

function snapshot(world: World) {
  return {
    channels: world.channels().map((channel) => `${channel.id} ${channel.name}`),
    roles: world.discord.guild.roles.cache.map((role) => `${role.id} ${role.name}`),
    messages: world
      .channels()
      .filter((channel): channel is EmulatedTextChannel => channel instanceof EmulatedTextChannel)
      .map((channel) => `${channel.name}: ${channel.history.map((message) => message.id).join(',')}`),
  };
}

describe('boot', () => {
  let world: World;

  afterEach(() => world.dispose());

  describe('with the test gamemode', () => {
    beforeEach(async () => {
      world = await World.start();
    });

    it('creates the category with results, lfg, leaderboard, queue and tournament channels', () => {
      // At the top level: the private alert channel of the administrators, and the category of the gamemode.
      expect(
        world
          .channels()
          .filter((channel) => channel.parentId === null)
          .map((channel) => channel.name),
      ).toEqual(['queuebot-alerts', 'Duel Arena']);
      expect(layout(world, 'Duel Arena')).toEqual([
        'GuildText duel-results',
        'GuildText duel-lfg',
        'GuildText duel-leaderboard',
        'GuildText duel-1v1',
        'GuildText duel-2v2',
        'GuildText duel-weekly',
        'GuildText duel-weekly-council',
        'GuildVoice Weekly Lounge',
        'GuildVoice Weekly Council',
      ]);
      expect(world.logs.error).toEqual([]);
    });

    it('creates a private alert channel that only administrators and the bot see, with nothing in it', () => {
      const alerts = world.channel('queuebot-alerts');
      const alice = world.player('alice');
      const admin = world.admin();

      expect(alerts.parentId).toBeNull();
      expect(alice.canSee(alerts)).toBe(false);
      expect(admin.canSee(alerts)).toBe(true);
      expect(world.discord.canView(world.discord.botUser.id, alerts)).toBe(true);
      expect(world.discord.canSend(world.discord.botUser.id, alerts)).toBe(true);
      expect(alerts.history).toEqual([]);
    });

    it('creates the mentionable ping role', () => {
      const role = world.discord.guild.roles.cache.find((candidate) => candidate.name === 'duel-lfg');
      expect(role?.mentionable).toBe(true);
    });

    it('lets everyone read the channels, but only the bot write to results and leaderboard', () => {
      const alice = world.player('alice');
      const stranger = world.player('stranger', { member: false });

      for (const name of ['duel-results', 'duel-lfg', 'duel-leaderboard', 'duel-1v1', 'duel-2v2']) {
        expect(alice.canSee(world.channel(name))).toBe(true);
        expect(stranger.canSee(world.channel(name))).toBe(false);
      }
      expect(world.discord.canSend(alice.id, world.channel('duel-results'))).toBe(false);
      expect(world.discord.canSend(alice.id, world.channel('duel-leaderboard'))).toBe(false);
      expect(world.discord.canSend(world.discord.botUser.id, world.channel('duel-results'))).toBe(true);
    });

    it('lets only holders of the ping role write to the lfg channel', async () => {
      const [alice, bob] = world.players('alice', 'bob');
      await alice.clickIn(world.channel('duel-1v1'), 'Enable LFG');

      expect(world.discord.canSend(alice.id, world.channel('duel-lfg'))).toBe(true);
      expect(world.discord.canSend(bob.id, world.channel('duel-lfg'))).toBe(false);
    });

    it('posts an empty leaderboard with its buttons', () => {
      const leaderboard = world.channel('duel-leaderboard');

      expect(leaderboard.history).toHaveLength(1);
      expect(leaderboard.latest?.embed?.title).toBe('🏆 Duel Arena Leaderboard');
      expect(leaderboard.latest?.embed?.description).toBe('No players have completed matches yet.');
      expect(leaderboard.latest?.buttons.map((button) => button.label)).toEqual([
        'Show My Rank',
        'Show My History',
        'Show Tierlist',
      ]);
    });

    it('posts one queue message per queue, with map pool, fill state, algorithm and buttons', () => {
      const oneVsOne = world.channel('duel-1v1').history;
      const twoVsTwo = world.channel('duel-2v2').history;

      expect(oneVsOne).toHaveLength(1);
      expect(oneVsOne[0].embed?.title).toBe('Duel 1v1 Queue');
      expect(oneVsOne[0].embed?.description).toBe('**Map Pool:** dm_one, dm_two');
      expect(fields(oneVsOne[0])).toEqual({ 'Players in Queue': '0/2', Algorithm: 'Random Teams' });
      expect(oneVsOne[0].buttons.map((button) => [button.label, button.customId, button.disabled])).toEqual([
        ['Join Queue', 'join_queue_duel_1v1', false],
        ['Leave Queue', 'leave_queue_duel_1v1', false],
        ['🔥 Enable LFG', 'ping_role_add_duel_1v1', false],
        ['😴 Disable LFG', 'ping_role_remove_duel_1v1', false],
      ]);

      expect(twoVsTwo).toHaveLength(1);
      expect(fields(twoVsTwo[0])).toEqual({ 'Players in Queue': '0/4', Algorithm: 'Fairest' });
    });

    it('leaves the results and lfg channels empty', () => {
      expect(world.channel('duel-results').history).toEqual([]);
      expect(world.channel('duel-lfg').history).toEqual([]);
    });

    it('writes nothing to the database', () => {
      expect(world.matches()).toEqual([]);
      expect(world.results()).toEqual([]);
      expect(world.ratings()).toEqual([]);
      expect(world.db.docs('Player')).toEqual([]);
    });

    it('creates no duplicates when it boots again after a crash', async () => {
      const before = snapshot(world);

      await world.restartBot({ kill: true });

      expect(snapshot(world)).toEqual(before);
      expect(world.logs.error).toEqual([]);
    });

    it('creates no duplicates when it boots again after a graceful shutdown', async () => {
      const before = snapshot(world);

      await world.restartBot();
      await world.advance(MESSAGE_UPDATE_MS);

      expect(snapshot(world)).toEqual(before);
      expect(world.channel('duel-1v1').latest?.buttons.map((button) => button.label)).toEqual([
        'Join Queue',
        'Leave Queue',
        '🔥 Enable LFG',
        '😴 Disable LFG',
      ]);
      expect(world.channel('duel-leaderboard').latest?.buttons).toHaveLength(3);
      expect(world.logs.error).toEqual([]);
    });

    it('recreates a channel that was deleted while the bot was down', async () => {
      await world.killBot();
      // An admin deletes the channel by hand.
      const queue = world.channel('duel-2v2');
      world.discord.deleteChannelManually(queue);

      await world.boot();

      expect(world.channel('duel-2v2').id).not.toBe(queue.id);
      expect(world.channel('duel-2v2').history).toHaveLength(1);
    });
  });

  describe('with the production gamemodes', () => {
    const expected: Record<string, { prefix: string; queues: string[] }> = {
      'gCTF - Grenade Capture the Flag': { prefix: 'gctf', queues: ['gctf-1v1', 'gctf-2v2', 'gctf-3v3'] },
      'Vanilla CTF': { prefix: 'ctf', queues: ['ctf-2v2', 'ctf-3v3', 'ctf-4v4', 'ctf-5v5'] },
      'Vanilla DM': { prefix: 'dm', queues: ['dm-1v1'] },
      'iCTF - Instagib CTF': { prefix: 'ictf', queues: ['ictf-1v1', 'ictf-2v2'] },
      Test: { prefix: 'test', queues: ['test-1-player', 'test-2-players'] },
    };

    beforeEach(async () => {
      world = await World.start({ gamemodes: 'default' });
    });

    it('brings up every category with its channels, role, leaderboard and queue messages', () => {
      expect(
        world
          .channels()
          .filter((channel) => channel.parentId === null)
          .map((channel) => channel.name),
      ).toEqual(['queuebot-alerts', ...Object.keys(expected)]);

      for (const [category, { prefix, queues }] of Object.entries(expected)) {
        expect(world.channelsUnder(category).map((channel) => channel.name)).toEqual([
          `${prefix}-results`,
          `${prefix}-lfg`,
          `${prefix}-leaderboard`,
          ...queues,
          // Only gCTF has tournaments for now.
          ...(prefix === 'gctf' ? ['gctf-weekly', 'gctf-weekly-council', 'Weekly Lounge', 'Weekly Council'] : []),
        ]);
        expect(world.discord.guild.roles.cache.some((role) => role.name === `${prefix}-lfg`)).toBe(true);

        const leaderboard = world.channel(`${prefix}-leaderboard`).history;
        expect(leaderboard).toHaveLength(1);
        expect(leaderboard[0].embed?.title).toBe(`🏆 ${category} Leaderboard`);

        for (const queue of queues) {
          const messages = world.channel(queue, category).history;
          expect(messages).toHaveLength(1);
          expect(messages[0].embed?.title).toMatch(/ Queue$/);
          expect(messages[0].findButton('Join Queue')?.disabled).toBe(false);
        }
      }
      expect(world.logs.error).toEqual([]);
    });

    it('creates no duplicates when it boots again', async () => {
      const before = snapshot(world);

      await world.restartBot();
      await world.advance(MESSAGE_UPDATE_MS);

      expect(snapshot(world)).toEqual(before);
      expect(world.logs.error).toEqual([]);
    });
  });
});
