/** The private alert channel: what the administrators are told about errors nobody expected. */
import { EmulatedTextChannel, World } from '../emulator';
import { CLOSE_DELAY_MS, IDLE_CHANNELS, MESSAGE_UPDATE_MS, joinQueue, startMatch, vote } from './helpers';

const MINUTE_MS = 60 * 1000;

let world: World;
let alerts: EmulatedTextChannel;

const posted = () => alerts.history.map((message) => message.content);

beforeEach(async () => {
  world = await World.start();
  alerts = world.channel('queuebot-alerts');
});

afterEach(() => world.dispose());

describe('admin alerts', () => {
  it('posts an error that nobody handled, where only administrators see it', async () => {
    world.bot!.reportUnexpectedError('Unhandled promise rejection', new Error('nobody caught this'));
    await world.settle();

    expect(posted()).toEqual(['⚠️ **Unhandled promise rejection**\n```\nError: nobody caught this\n```']);
    expect(world.player('alice').canSee(alerts)).toBe(false);
    expect(world.admin().canSee(alerts)).toBe(true);
    expect(world.logs.error).toEqual([
      expect.stringContaining('Unhandled promise rejection: Error: nobody caught this'),
    ]);
  });

  it('posts at most one message per minute and says how many errors it left out', async () => {
    for (let i = 1; i <= 20; i++) world.bot!.reportUnexpectedError(`error ${i}`, new Error('x'));
    await world.advance(MINUTE_MS - 1000);
    world.bot!.reportUnexpectedError('error 21', new Error('x'));
    await world.settle();
    expect(posted()).toHaveLength(1);

    await world.advance(1000);
    world.bot!.reportUnexpectedError('error 22', new Error('y'));
    await world.settle();

    expect(posted()).toEqual([
      '⚠️ **error 1**\n```\nError: x\n```',
      '⚠️ **error 22**\n```\nError: y\n```\n_20 more errors were not posted here since the last alert (at most one ' +
        'alert per minute). See the logs._',
    ]);
  });

  it('stays quiet while everything works: a played match, a cancelled one, joins and leaves', async () => {
    const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    await vote(match, match.players, 'Red Wins');
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
    const second = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    await vote(second, second.players, 'Cancel Match');
    await world.advance(CLOSE_DELAY_MS + MINUTE_MS);

    expect(posted()).toEqual([]);
  });

  it('tells the administrators when a match could not be set up', async () => {
    world.discord.failNext('channels.create', new Error('Maximum number of channels in category reached (50)'));

    await joinQueue(world.channel('duel-1v1'), world.players('alice', 'bob'));

    expect(posted()).toEqual([
      '⚠️ **MATCH CREATION FAILED: a match in the Duel 1v1 queue could not be set up. Its 2 players were removed ' +
        'from the queue and have to rejoin.**\n```\nError: Maximum number of channels in category reached (50)\n```',
    ]);
  });

  it('does not throw, and does not try again and again, when the alert cannot be posted', async () => {
    world.discord.failNext('channel.send');
    const callsBefore = world.discord.calls.filter((call) => call === 'channel.send').length;

    expect(() => world.bot!.reportUnexpectedError('first', new Error('x'))).not.toThrow();
    await world.advance(5 * MINUTE_MS);

    expect(posted()).toEqual([]);
    expect(world.discord.calls.filter((call) => call === 'channel.send').length).toBe(callsBefore + 1);
    expect(world.logs.error.filter((line) => line.includes('Could not post an admin alert'))).toHaveLength(1);

    // The next one gets through again.
    world.bot!.reportUnexpectedError('second', new Error('y'));
    await world.settle();
    expect(posted()).toEqual(['⚠️ **second**\n```\nError: y\n```']);
  });

  it('keeps working without throwing when the alert channel was deleted', async () => {
    await alerts.delete();

    expect(() => world.bot!.reportUnexpectedError('nowhere to go', new Error('x'))).not.toThrow();
    await world.settle();

    expect(world.logs.error.filter((line) => line.includes('Could not post an admin alert'))).toHaveLength(1);
    // The next boot creates the channel again.
    await world.restartBot();
    expect(world.channel('queuebot-alerts').history).toEqual([]);
  });

  describe.each([
    ['a graceful restart', false],
    ['a crash', true],
  ])('after %s', (_name, kill) => {
    it('uses the same channel again and keeps what was posted', async () => {
      world.bot!.reportUnexpectedError('before the restart', new Error('x'));
      await world.settle();

      await world.restartBot({ kill });
      world.bot!.reportUnexpectedError('after the restart', new Error('y'));
      await world.settle();

      expect(world.textChannels('queuebot-alerts')).toHaveLength(1);
      expect(world.channel('queuebot-alerts').id).toBe(alerts.id);
      expect(posted()).toEqual([
        '⚠️ **before the restart**\n```\nError: x\n```',
        '⚠️ **after the restart**\n```\nError: y\n```',
      ]);
    });
  });

  it('posts nothing once the bot has shut down', async () => {
    const bot = world.bot!;
    await world.shutdownBot();

    expect(() => bot.reportUnexpectedError('late', new Error('x'))).not.toThrow();
    await world.settle();

    expect(posted()).toEqual([]);
  });

  it('still boots when the alert channel cannot be created: the errors are then only logged', async () => {
    await world.dispose();
    world = await World.start({ boot: false });
    world.discord.failNext('channels.create');

    await world.boot();
    world.bot!.reportUnexpectedError('only logged', new Error('x'));
    await world.settle();

    expect(world.textChannels('queuebot-alerts')).toEqual([]);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
    expect(world.logs.error[0]).toContain('Error setting up the admin alert channel');
  });
});
