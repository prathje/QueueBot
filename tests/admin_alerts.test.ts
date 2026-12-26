/** Unit tests for the admin alerts: the channel, the rate limit and that alerting can never fail or loop. */
import { ChannelType, OverwriteType, PermissionFlagsBits } from 'discord.js';
import {
  ADMIN_ALERT_CHANNEL_NAME,
  ADMIN_ALERT_INTERVAL_MS,
  AdminAlerts,
  adminAlerts,
  alertAdmins,
  formatAdminAlert,
} from '../src/services/admin_alerts';
import {
  advanceTime,
  createFakeClient,
  createFakeGuild,
  failAlways,
  flushPromises,
  silenceConsole,
  useFakeTimersKeepingImmediate,
} from './helpers/discord_fakes';

const MINUTE = 60 * 1000;

async function setup() {
  const client = createFakeClient();
  const guild = createFakeGuild();
  const alerts = new AdminAlerts();
  await alerts.attach(client as any, guild as any);
  const channel = guild.createdChannels[0];
  const posted = () => channel.sentMessages.map((message: any) => message.payload.content as string);
  return { client, guild, alerts, channel, posted };
}

beforeEach(() => {
  useFakeTimersKeepingImmediate();
  silenceConsole();
});

afterEach(() => {
  adminAlerts.detach();
  jest.clearAllTimers();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('formatAdminAlert', () => {
  it('shows the summary in bold and the error in a code block', () => {
    expect(formatAdminAlert('Something broke', new TypeError('x is not a function'), 0)).toBe(
      '⚠️ **Something broke**\n```\nTypeError: x is not a function\n```',
    );
  });

  it('leaves the code block out when there is no error', () => {
    expect(formatAdminAlert('Something broke', undefined, 0)).toBe('⚠️ **Something broke**');
  });

  it('describes whatever was thrown: a string, an object, nothing at all', () => {
    expect(formatAdminAlert('s', 'plain text', 0)).toContain('```\nplain text\n```');
    expect(formatAdminAlert('s', { code: 50013 }, 0)).toContain('```\n{"code":50013}\n```');
    expect(formatAdminAlert('s', null, 0)).toContain('```\nnull\n```');
    const circular: any = {};
    circular.self = circular;
    expect(formatAdminAlert('s', circular, 0)).toContain('[object Object]');
  });

  it('says how many errors were not posted since the last alert', () => {
    expect(formatAdminAlert('s', undefined, 1)).toContain('_1 more error was not posted here since the last alert');
    expect(formatAdminAlert('s', undefined, 7)).toContain('_7 more errors were not posted here since the last alert');
  });

  it('keeps the message within what Discord accepts, whatever the error says', () => {
    const text = formatAdminAlert('summary '.repeat(500), new Error('e'.repeat(10000)), 12345);

    expect(text.length).toBeLessThan(2000);
    expect(text).toContain('…');
  });

  it('cannot be broken out of the code block, and keeps the summary on one line', () => {
    const text = formatAdminAlert('first\nsecond', new Error('``` @everyone'), 0);

    expect(text.split('```')).toHaveLength(3);
    expect(text.startsWith('⚠️ **first second**\n')).toBe(true);
  });
});

describe('AdminAlerts', () => {
  describe('attach', () => {
    it('creates the alert channel at the top level, hidden from everyone but the bot (and administrators)', async () => {
      const t = await setup();

      expect(t.guild.channels.create).toHaveBeenCalledTimes(1);
      expect(t.guild.channels.create).toHaveBeenCalledWith({
        name: ADMIN_ALERT_CHANNEL_NAME,
        type: ChannelType.GuildText,
        permissionOverwrites: [
          { id: 'guild-1-everyone', type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
          {
            id: 'bot-user',
            type: OverwriteType.Member,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
          },
        ],
      });
      expect(ADMIN_ALERT_CHANNEL_NAME).toBe('queuebot-alerts');
      expect(t.posted()).toEqual([]);
    });

    it('uses an existing channel instead of creating a second one, and makes it private again', async () => {
      const client = createFakeClient();
      const guild = createFakeGuild();
      const existing: any = guild.addChannel('existing');
      Object.assign(existing, {
        name: ADMIN_ALERT_CHANNEL_NAME,
        type: ChannelType.GuildText,
        parentId: null,
        permissionOverwrites: { set: jest.fn(async () => undefined) },
      });
      const alerts = new AdminAlerts();

      await alerts.attach(client as any, guild as any);
      alerts.alert('hello');
      await flushPromises();

      expect(guild.channels.create).not.toHaveBeenCalled();
      expect(existing.permissionOverwrites.set).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'guild-1-everyone', type: OverwriteType.Role }),
        expect.objectContaining({ id: 'bot-user', type: OverwriteType.Member }),
      ]);
      expect(existing.sentMessages).toHaveLength(1);
    });

    it('does not take a channel of that name inside a category for the alert channel', async () => {
      const client = createFakeClient();
      const guild = createFakeGuild();
      Object.assign(guild.addChannel('elsewhere'), {
        name: ADMIN_ALERT_CHANNEL_NAME,
        type: ChannelType.GuildText,
        parentId: 'some-category',
      });

      await new AdminAlerts().attach(client as any, guild as any);

      expect(guild.channels.create).toHaveBeenCalledTimes(1);
    });

    it('rejects when the channel cannot be created, and alerts stay silent', async () => {
      const client = createFakeClient();
      const guild = createFakeGuild();
      failAlways(guild.channels.create, new Error('Missing Permissions'));
      const alerts = new AdminAlerts();

      await expect(alerts.attach(client as any, guild as any)).rejects.toThrow('Missing Permissions');

      expect(() => alerts.alert('hello')).not.toThrow();
    });
  });

  describe('alert', () => {
    it('does nothing before attach and after detach', async () => {
      const unattached = new AdminAlerts();
      expect(() => unattached.alert('nobody listens', new Error('x'))).not.toThrow();

      const t = await setup();
      t.alerts.detach();
      t.alerts.alert('too late');
      await flushPromises();

      expect(t.posted()).toEqual([]);
    });

    it('posts the alert without pinging anybody', async () => {
      const t = await setup();

      t.alerts.alert('Unhandled promise rejection', new Error('boom'));
      await flushPromises();

      expect(t.channel.send).toHaveBeenCalledWith({
        content: '⚠️ **Unhandled promise rejection**\n```\nError: boom\n```',
        allowedMentions: { parse: [] },
      });
    });

    it('posts at most one message per minute and counts the rest', async () => {
      const t = await setup();

      for (let i = 1; i <= 5; i++) t.alerts.alert(`error ${i}`);
      await advanceTime(MINUTE - 1);
      t.alerts.alert('error 6');
      await flushPromises();

      expect(t.posted()).toEqual(['⚠️ **error 1**']);
    });

    it('says in the next message how many were left out, and starts counting again', async () => {
      const t = await setup();
      for (let i = 1; i <= 5; i++) t.alerts.alert(`error ${i}`);

      await advanceTime(MINUTE);
      t.alerts.alert('error 6');
      t.alerts.alert('error 7');
      await advanceTime(MINUTE);
      t.alerts.alert('error 8');
      await advanceTime(MINUTE);
      t.alerts.alert('error 9');
      await flushPromises();

      expect(t.posted()).toEqual([
        '⚠️ **error 1**',
        '⚠️ **error 6**\n_4 more errors were not posted here since the last alert (at most one alert per minute). ' +
          'See the logs._',
        '⚠️ **error 8**\n_1 more error was not posted here since the last alert (at most one alert per minute). ' +
          'See the logs._',
        '⚠️ **error 9**',
      ]);
      expect(ADMIN_ALERT_INTERVAL_MS).toBe(MINUTE);
    });

    it('sets no timer: nothing is left behind for a shutdown to wait for', async () => {
      const t = await setup();
      const timers = jest.getTimerCount();

      for (let i = 0; i < 10; i++) t.alerts.alert('error');
      await flushPromises();

      expect(jest.getTimerCount()).toBe(timers);
    });

    it('never throws or rejects when the message cannot be sent, and does not alert about that', async () => {
      const t = await setup();
      failAlways(t.channel.send, new Error('Unknown Channel'));
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => rejections.push(reason);
      process.on('unhandledRejection', onRejection);

      expect(() => t.alerts.alert('first', new Error('boom'))).not.toThrow();
      await advanceTime(MINUTE);
      expect(() => t.alerts.alert('second')).not.toThrow();
      await flushPromises();
      process.removeListener('unhandledRejection', onRejection);

      expect(rejections).toEqual([]);
      // One attempt per alert, no attempt to report the failed attempts.
      expect(t.channel.send).toHaveBeenCalledTimes(2);
      expect(console.error).toHaveBeenCalledWith('Could not post an admin alert:', 'Error: Unknown Channel');
    });

    it('never throws when sending fails on the spot', async () => {
      const t = await setup();
      t.channel.send.mockImplementation(() => {
        throw new Error('not even a promise');
      });

      expect(() => t.alerts.alert('first')).not.toThrow();
      await flushPromises();

      expect(t.channel.send).toHaveBeenCalledTimes(1);
    });

    it('survives an error object that cannot even be described', async () => {
      const t = await setup();
      const hostile = {
        toJSON() {
          throw new Error('no');
        },
        toString() {
          throw new Error('no');
        },
      };

      expect(() => t.alerts.alert('hostile', hostile)).not.toThrow();
      await flushPromises();

      expect(t.posted()).toEqual([]);
    });
  });

  it('alertAdmins goes to the alerts of the process, which do nothing until the bot attaches them', async () => {
    expect(() => alertAdmins('nobody listens')).not.toThrow();

    const client = createFakeClient();
    const guild = createFakeGuild();
    await adminAlerts.attach(client as any, guild as any);
    alertAdmins('now somebody does');
    await flushPromises();

    expect(guild.createdChannels[0].sentMessages).toHaveLength(1);
  });
});
