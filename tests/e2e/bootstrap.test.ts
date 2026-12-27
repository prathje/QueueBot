/**
 * The bootstrap itself (src/bot.ts, src/index.ts): what `new QueueBot()` does in production - where it owns the
 * process - and what an embedded bot must not do. The production path runs against the emulated Discord too: the
 * only things replaced are the discord.js Client constructor, the database connection, the REST deployment of the
 * slash commands and process.exit.
 */
import * as djs from 'discord.js';
import { EmulatedClient, EmulatedDiscord, InMemoryDb } from '../emulator';
import { InMemoryTournamentStore } from '../../src/tournament/storage';

type BotModule = typeof import('../../src/bot');

const SIGNALS = ['SIGINT', 'SIGTERM', 'unhandledRejection', 'uncaughtException'] as const;
const ENV_KEYS = ['DISCORD_TOKEN', 'GUILD_ID', 'MONGODB_URI', 'RESULTS_WEBHOOK_URL'] as const;

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('bootstrap', () => {
  let discord: EmulatedDiscord;
  let db: InMemoryDb;
  /** What happened, in order: 'client', 'connectToDatabase', 'login <token>', 'deployCommands <application id>'. */
  let events: string[];
  let clientOptions: any[];
  let exit: jest.SpyInstance;
  let savedEnv: Record<string, string | undefined>;
  let savedListeners: Record<string, Function[]>;

  /** Loads src/bot (or another src module) into a fresh registry, with the four replacements described above. */
  function load<T = BotModule>(path = '../../src/bot'): T {
    let loaded!: T;
    jest.isolateModules(() => {
      jest.doMock('discord.js', () => ({
        ...djs,
        Client: function FakeClientConstructor(options: unknown) {
          events.push('client');
          clientOptions.push(options);
          const client = discord.connect();
          const login = client.login.bind(client);
          client.login = async (token?: string) => {
            events.push(`login ${token}`);
            return login(token);
          };
          return client;
        },
      }));
      jest.doMock('dotenv', () => {
        const config = () => ({ parsed: {} });
        return { __esModule: true, default: { config }, config };
      });
      jest.doMock('../../src/config/database', () => ({
        connectToDatabase: async () => {
          events.push('connectToDatabase');
        },
      }));
      jest.doMock('../../src/commands/deploy', () => ({
        deployCommands: async (applicationId: string) => {
          events.push(`deployCommands ${applicationId}`);
        },
      }));
      jest.doMock('../../src/models/Match', () => ({ Match: db.models.Match }));
      jest.doMock('../../src/models/MatchResult', () => ({ MatchResult: db.models.MatchResult }));
      jest.doMock('../../src/models/Player', () => ({ Player: db.models.Player }));
      jest.doMock('../../src/models/Rating', () => ({ Rating: db.models.Rating }));
      // The production bot stores its tournaments in MongoDB; here that store is the in-memory one, with the
      // init() the bot has to call before it uses it.
      jest.doMock('../../src/tournament/storage/mongo', () => ({
        MongoTournamentStore: class extends InMemoryTournamentStore {
          async init(): Promise<void> {
            events.push('tournamentStore.init');
          }
        },
      }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      loaded = require(path);
    });
    return loaded;
  }

  function addedListeners(signal: string): Function[] {
    return process.listeners(signal as NodeJS.Signals).filter((listener) => !savedListeners[signal].includes(listener));
  }

  /** Awaits something that needs (fake) time to pass. */
  async function drive<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    promise.then(
      () => (settled = true),
      () => (settled = true),
    );
    await settle();
    while (!settled) {
      await jest.advanceTimersByTimeAsync(100);
      await settle();
    }
    return promise;
  }

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] });
    for (const level of ['log', 'warn', 'error'] as const)
      jest.spyOn(console, level).mockImplementation(() => undefined);
    exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    discord = new EmulatedDiscord();
    db = new InMemoryDb();
    events = [];
    clientOptions = [];

    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.DISCORD_TOKEN = 'production-token';
    process.env.GUILD_ID = discord.guild.id;
    delete process.env.MONGODB_URI;
    delete process.env.RESULTS_WEBHOOK_URL;
    savedListeners = Object.fromEntries(SIGNALS.map((signal) => [signal, process.listeners(signal as NodeJS.Signals)]));
  });

  afterEach(() => {
    for (const signal of SIGNALS) {
      for (const listener of addedListeners(signal)) process.removeListener(signal, listener as () => void);
    }
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    jest.clearAllTimers();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('importing src/bot', () => {
    it('has no side effects: no client, no process handlers, no timers', () => {
      const { QueueBot, DEFAULT_GAMEMODE_CONFIGS } = load();

      expect(typeof QueueBot).toBe('function');
      expect(DEFAULT_GAMEMODE_CONFIGS.map((gamemode) => gamemode.id)).toEqual(['gctf', 'ctf', 'dm', 'ictf', 'test']);
      expect(events).toEqual([]);
      for (const signal of SIGNALS) expect(addedListeners(signal)).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('lets the teams ban maps in every queue with more than one map; a single map stays random', () => {
      const { DEFAULT_GAMEMODE_CONFIGS } = load();
      const modes: Record<string, string> = {};
      for (const gamemode of DEFAULT_GAMEMODE_CONFIGS) {
        for (const queue of gamemode.queues) {
          modes[queue.id] = queue.mapSelection?.mode ?? 'random';
          // test-2 is the documented exception: one map, on `ban`, for trying the selection out.
          if (queue.id !== 'test-2') expect(modes[queue.id]).toBe(queue.mapPool.length > 1 ? 'ban' : 'random');
        }
      }

      expect(modes).toEqual({
        gctf_1v1: 'ban',
        gctf_2v2: 'ban',
        gctf_3v3: 'ban',
        ctf_2v2: 'ban',
        ctf_3v3: 'random',
        ctf_4v4: 'random',
        ctf_5v5: 'random',
        dm_1v1: 'random',
        ictf_1v1: 'ban',
        ictf_2v2: 'random',
        'test-1': 'random',
        'test-2': 'ban',
      });
    });
  });

  describe('src/index.ts', () => {
    it('constructs the production bot and starts it', () => {
      const start = jest.fn(async () => undefined);
      const QueueBot = jest.fn(() => ({ start }));
      jest.isolateModules(() => {
        jest.doMock('../../src/bot', () => ({ QueueBot }));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../src/index');
      });
      jest.dontMock('../../src/bot');

      expect(QueueBot).toHaveBeenCalledTimes(1);
      expect(QueueBot).toHaveBeenCalledWith();
      expect(start).toHaveBeenCalledTimes(1);
    });
  });

  describe('the production bot (no options)', () => {
    it('creates its own client with the four intents and takes over the process signals', () => {
      const { QueueBot } = load();

      new QueueBot();

      expect(events).toEqual(['client']);
      expect(clientOptions).toEqual([
        {
          intents: [
            djs.GatewayIntentBits.Guilds,
            djs.GatewayIntentBits.GuildMessages,
            djs.GatewayIntentBits.GuildVoiceStates,
            djs.GatewayIntentBits.MessageContent,
          ],
        },
      ]);
      for (const signal of SIGNALS) expect(addedListeners(signal)).toHaveLength(1);
      // The hourly listener-count log.
      expect(jest.getTimerCount()).toBe(1);
    });

    it('validates the environment, connects to the database, logs in, deploys the commands and boots', async () => {
      const { QueueBot } = load();
      const bot = new QueueBot();

      await bot.start();

      expect(events).toEqual([
        'client',
        'connectToDatabase',
        'login production-token',
        `deployCommands ${discord.applicationId}`,
        // The indexes of the tournament store are built before the tournament layer uses it.
        'tournamentStore.init',
      ]);
      expect(bot.getGamemodes().map((gamemode) => gamemode.getId())).toEqual(['gctf', 'ctf', 'dm', 'ictf', 'test']);
      // The five gamemode categories and the alert channel.
      expect(discord.guild.channels.cache.filter((channel) => channel.parentId === null).size).toBe(6);
      expect(exit).not.toHaveBeenCalled();
    });

    it.each(['DISCORD_TOKEN', 'GUILD_ID'])('exits with code 1 when %s is missing', async (key) => {
      delete process.env[key];
      // In real life process.exit does not return.
      exit.mockImplementation(((code: number) => {
        throw Object.assign(new Error('process.exit'), { code });
      }) as never);
      const { QueueBot } = load();

      await expect(new QueueBot().start()).rejects.toMatchObject({ message: 'process.exit', code: 1 });

      expect(events).toEqual(['client']);
    });

    it('exits with code 1 when the initialisation after login fails', async () => {
      process.env.GUILD_ID = '42';
      const { QueueBot } = load();

      await new QueueBot().start().catch(() => undefined);

      expect(exit).toHaveBeenCalledWith(1);
      expect(discord.guild.channels.cache.size).toBe(0);
    });

    it.each(['SIGINT', 'SIGTERM'] as const)('shuts down gracefully on %s and exits with code 0', async (signal) => {
      const { QueueBot } = load();
      await new QueueBot().start();
      const client = discord.session as EmulatedClient;
      const [handler] = addedListeners(signal) as Array<() => Promise<void>>;

      await drive(handler());

      expect(client.destroyed).toBe(true);
      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
      const queueMessage = discord.guild.channels.cache.find((channel) => channel.name === 'dm-1v1') as any;
      expect(queueMessage.history[0].field('Status')).toBe('💤 Queue is currently sleeping');
      expect(jest.getTimerCount()).toBe(0);
    });

    it('shuts down once, however many signals come', async () => {
      const { QueueBot } = load();
      await new QueueBot().start();
      const press = (signal: NodeJS.Signals) => (addedListeners(signal)[0] as () => Promise<void>)();

      await drive(Promise.all([press('SIGTERM'), press('SIGTERM'), press('SIGINT')]).then(() => undefined));

      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
    });

    it('goes on after an exception that nobody caught, and does not report a log that is gone', () => {
      const { QueueBot } = load();
      new QueueBot();
      const [handler] = addedListeners('uncaughtException') as Array<(error: unknown) => void>;
      const error = new Error('thrown in a callback');

      handler(error);
      handler(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));

      expect(console.error).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith('Uncaught exception:', error);
      expect(exit).not.toHaveBeenCalled();
    });

    it('logs an unhandled promise rejection instead of crashing', () => {
      const { QueueBot } = load();
      new QueueBot();
      const [handler] = addedListeners('unhandledRejection') as Array<(reason: unknown) => void>;
      const reason = new Error('nobody caught this');

      handler(reason);

      expect(console.error).toHaveBeenCalledWith('Unhandled promise rejection:', reason);
    });

    it('also tells the administrators about it in the alert channel once the bot is up', async () => {
      const { QueueBot } = load();
      const bot = new QueueBot();
      await bot.start();
      const [handler] = addedListeners('unhandledRejection') as Array<(reason: unknown) => void>;

      handler(new Error('nobody caught this'));
      handler(new Error('nor this'));
      await new Promise<void>((resolve) => setImmediate(resolve));

      const alerts = discord.guild.channels.cache.find((channel) => channel.name === 'queuebot-alerts') as any;
      expect(alerts.history.map((message: any) => message.content)).toEqual([
        '⚠️ **Unhandled promise rejection**\n```\nError: nobody caught this\n```',
      ]);
    });
  });

  describe('an embedded bot (client passed in)', () => {
    const smallConfig = [
      {
        id: 'solo',
        pingRole: 'solo-lfg',
        displayName: 'Solo',
        queues: [
          {
            id: 'solo_1v1',
            displayName: 'Solo 1v1',
            mapPool: ['m'],
            playerCount: 2,
            matchmakingAlgorithm: 'random teams',
          },
        ],
      },
    ];

    function embedded(options: Record<string, unknown> = {}) {
      const { QueueBot } = load();
      const client = discord.connect();
      return {
        client,
        bot: new QueueBot({ client: client as unknown as djs.Client, gamemodeConfigs: smallConfig, ...options }),
      };
    }

    it('uses the given client and gamemodes and leaves the process alone', async () => {
      const { bot } = embedded({ deployCommands: false });

      await bot.start();

      // No client of its own, no database connection, no command deployment.
      expect(events).toEqual([]);
      for (const signal of SIGNALS) expect(addedListeners(signal)).toEqual([]);
      expect(bot.getGamemodes().map((gamemode) => gamemode.getId())).toEqual(['solo']);
      expect(discord.guild.channels.cache.map((channel) => channel.name)).toEqual([
        'queuebot-alerts',
        'Solo',
        'solo-results',
        'solo-lfg',
        'solo-leaderboard',
        'solo-1v1',
        'solo-weekly',
        'solo-weekly-council',
        'Weekly Lounge',
        'Weekly Council',
      ]);
    });

    it('deploys the commands unless told not to', async () => {
      const { bot } = embedded();

      await bot.start();

      expect(events).toEqual([`deployCommands ${discord.applicationId}`]);
    });

    it('takes the guild id from the options rather than from the environment', async () => {
      delete process.env.GUILD_ID;
      const { bot } = embedded({ deployCommands: false, guildId: discord.guild.id });

      await bot.start();

      expect(bot.getGamemodes()).toHaveLength(1);
      expect(exit).not.toHaveBeenCalled();
    });

    it('rejects from start() instead of exiting when the initialisation fails', async () => {
      const { bot } = embedded({ deployCommands: false, guildId: '42' });

      await expect(bot.start()).rejects.toMatchObject({ code: 10004, message: 'Unknown Guild' });

      expect(exit).not.toHaveBeenCalled();
    });

    it('rejects from start() instead of exiting when the login fails', async () => {
      const { client, bot } = embedded({ deployCommands: false });
      client.login = async () => {
        throw new Error('gateway unreachable');
      };

      await expect(bot.start()).rejects.toThrow('gateway unreachable');

      expect(exit).not.toHaveBeenCalled();
    });

    it('returns from shutdown() without exiting, with nothing left running', async () => {
      const { client, bot } = embedded({ deployCommands: false });
      await bot.start();

      await drive(bot.shutdown());

      expect(client.destroyed).toBe(true);
      expect(exit).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
      expect(client.listenerCount('interactionCreate')).toBe(1);
    });
  });
});
