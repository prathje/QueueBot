/**
 * The whole bot, running in-process against an emulated Discord (./discord) and an in-memory database (./db),
 * driven by scripted players. A test reads like a transcript:
 *
 *   const world = await World.start();                       // boots the bot with two small test queues
 *   const [alice, bob] = world.players('alice', 'bob');
 *   const queue = world.channel('duel-1v1');
 *
 *   await alice.clickIn(queue, 'Join Queue');
 *   await bob.clickIn(queue, 'Join Queue');                  // -> the bot creates a match channel
 *   const match = world.channel(/^match-/);
 *   expect(alice.dms()[0].text).toContain('Match Found');
 *
 *   await alice.clickIn(match, 'Ready Up!');
 *   await bob.clickIn(match, 'Ready Up!');
 *   await world.advance(1000);                               // the match message is updated after a short delay
 *   await alice.clickIn(match, 'Red Wins');
 *   await bob.clickIn(match, 'Red Wins');
 *   expect(world.results()).toHaveLength(1);
 *
 *   await world.restartBot();                                // same guild, same database, fresh bot
 *   await world.dispose();                                   // in afterEach
 *
 * Time is fake (setTimeout, setInterval, Date): nothing happens "later" unless the test calls `world.advance(ms)`.
 * Math.random is seeded, so team and map selection are reproducible.
 *
 * Tournaments are stored in an in-memory TournamentStore (`world.tournamentStore`) over data that outlives the bot
 * (`world.tournamentData`), like a database: a restarted bot gets a new store object over the same data.
 *
 * Every boot loads src/ into a fresh module registry, so a restarted bot starts with empty module state (the
 * PlayerService singleton, the rating locks, ...) exactly like a new process; only the guild and the database
 * carry over. A stopped bot's timers are discarded, like those of a process that exited.
 */
import * as djs from 'discord.js';
import type { Client } from 'discord.js';
import type { QueueBot, QueueBotOptions } from '../../src/bot';
import type { GamemodeConfig } from '../../src/types';
import { InMemoryTournamentData, InMemoryTournamentStore } from '../../src/tournament/storage';
import { InMemoryDb } from './db';
import {
  CommandOptions,
  EmulatedButtonInteraction,
  EmulatedCategory,
  EmulatedChannel,
  EmulatedCommandInteraction,
  EmulatedDiscord,
  EmulatedFile,
  EmulatedInteraction,
  EmulatedMember,
  EmulatedMessage,
  EmulatedModal,
  EmulatedModalSubmitInteraction,
  EmulatedSelectInteraction,
  EmulatedUserSelectInteraction,
  EmulatedTextChannel,
  EmulatedUser,
  EmulatedVoiceChannel,
  Matcher,
  UserOptions,
} from './discord';
import { RecordingImages } from './images';
import { NotEmulatedError } from './strict';

type Doc = Record<string, any>;

/** A small gamemode with a 1v1 and a 2v2 queue: the default of World.start(). */
export const TEST_GAMEMODES: GamemodeConfig[] = [
  {
    id: 'duel',
    pingRole: 'duel-lfg',
    displayName: 'Duel Arena',
    queues: [
      {
        id: 'duel_1v1',
        displayName: 'Duel 1v1',
        mapPool: ['dm_one', 'dm_two'],
        playerCount: 2,
        matchmakingAlgorithm: 'random teams',
      },
      {
        id: 'duel_2v2',
        displayName: 'Duel 2v2',
        mapPool: ['ctf_one', 'ctf_two', 'ctf_three'],
        playerCount: 4,
        matchmakingAlgorithm: 'fair teams',
      },
    ],
  },
];

export interface WorldOptions {
  /**
   * The gamemodes to run. 'default' runs the bot's own production list. Defaults to TEST_GAMEMODES. Tournaments are
   * switched on in all but the production list, unless `tournament.enabled` is false.
   */
  gamemodes?: GamemodeConfig[] | 'default';
  /** False: do not boot the bot in World.start(); call world.boot() yourself. */
  boot?: boolean;
  /** Seed of Math.random. */
  seed?: number;
  /** Where the fake clock starts. */
  now?: Date | string;
  /** False: let the bot's console output through. By default it is only collected in world.logs. */
  quiet?: boolean;
  /** Sets RESULTS_WEBHOOK_URL; the posts end up in world.webhookPosts. Without it any use of fetch() throws. */
  resultsWebhookUrl?: string;
  /** Sets TOURNAMENT_TEST_PLAYERS=1: administrators can use simulated players. */
  testPlayers?: boolean;
  /**
   * What draws the pictures of the tournament messages. Default: `world.images`, a fake that records what it is
   * asked to draw. 'none': the bot cannot draw and shows text. 'real': node-canvas (where it is installed).
   */
  tournamentImages?: 'fake' | 'none' | 'real';
}

/** What a user sees after clicking a button or running a slash command. */
export interface InteractionResult {
  interaction: EmulatedInteraction;
  /** False: there was no bot to receive the interaction. */
  delivered: boolean;
  /** False: the bot did not respond in time; Discord shows "This interaction failed". */
  acknowledged: boolean;
  /** True: the bot deferred and never followed up; Discord shows "thinking..." forever. */
  thinking: boolean;
  /** Whether the response is only visible to the user. Null if there was no response. */
  ephemeral: boolean | null;
  /** The response message, if any. */
  message: EmulatedMessage | null;
  /** The content of the response ('' if there is none). */
  content: string;
  /** Content and embeds of the response as one string. */
  text: string;
  /** The files attached to the response. */
  files: EmulatedFile[];
  followUps: EmulatedMessage[];
  /** The modal that was opened, if any. Fill it in with ScriptedPlayer.submit(). */
  modal: EmulatedModal | null;
  /** What the bot's interactionCreate listeners threw. In production these are unhandled promise rejections. */
  errors: unknown[];
}

export interface ActOptions {
  /**
   * Skip the checks for things a user cannot physically do: clicking a disabled button, acting in a channel they do
   * not see, running a command they have no permission for. (A crafted request can still do these.)
   */
  force?: boolean;
  /** How long (fake time) the bot's acknowledgement takes to get through, see EmulatedInteraction.ackDelayMs. */
  ackDelayMs?: number;
}

export interface SlashOptions extends ActOptions {
  /** The channel the command is run in. */
  in: EmulatedTextChannel;
  options?: CommandOptions;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stands in for chartjs-node-canvas, so that no native canvas is needed to "render" a rating chart. */
class FakeChartCanvas {
  async renderToBuffer(): Promise<Buffer> {
    return Buffer.from('emulated chart');
  }
}

const ENV_KEYS = [
  'DISCORD_TOKEN',
  'GUILD_ID',
  'MONGODB_URI',
  'RESULTS_WEBHOOK_URL',
  'TOURNAMENT_TEST_PLAYERS',
] as const;

export class ScriptedPlayer {
  constructor(
    private readonly world: World,
    readonly user: EmulatedUser,
  ) {}

  get id(): string {
    return this.user.id;
  }

  get name(): string {
    return this.user.username;
  }

  /** How the bot mentions this player in messages. */
  get mention(): string {
    return `<@${this.user.id}>`;
  }

  get member(): EmulatedMember | undefined {
    return this.world.discord.guild.memberList.get(this.user.id);
  }

  hasRole(name: string): boolean {
    return this.member?.hasRole(name) ?? false;
  }

  canSee(channel: EmulatedChannel): boolean {
    return this.world.discord.canView(this.user.id, channel);
  }

  /** The DMs the bot sent to this player that still exist, oldest first (in their current, possibly edited, state). */
  dms(): EmulatedMessage[] {
    return this.user.dm.history;
  }

  /** The player leaves the guild. */
  leaveGuild(): void {
    this.world.discord.removeMember(this.user.id);
  }

  /**
   * Clicks a button (see EmulatedMessage.findButton for how `button` is matched) and waits until the bot is done
   * with it. Throws if the bot did not respond properly: no acknowledgement, a "thinking..." that never resolves, or
   * a handler that threw. Use tryClick to inspect such an outcome instead.
   */
  async click(message: EmulatedMessage, button: Matcher, options: ActOptions = {}): Promise<InteractionResult> {
    return this.world.assertHandled(await this.tryClick(message, button, options), `${this.name} clicking ${button}`);
  }

  /** Like click, but returns the outcome whatever it is. */
  async tryClick(message: EmulatedMessage, button: Matcher, options: ActOptions = {}): Promise<InteractionResult> {
    const target = message.button(button);
    if (!options.force) {
      const channel = message.channel;
      if (message.deleted || channel.deleted) {
        throw new Error(`${this.name} cannot click "${target.label}": the message no longer exists`);
      }
      if (!(channel instanceof EmulatedTextChannel)) throw new NotEmulatedError('buttons in DMs');
      if (!this.canSee(channel)) {
        throw new Error(`${this.name} cannot click "${target.label}": they do not see #${channel.name}`);
      }
      if (target.disabled) throw new Error(`${this.name} cannot click "${target.label}": the button is disabled`);
    }
    const interaction = new EmulatedButtonInteraction(this.world.discord, this.user, message, target.customId);
    interaction.ackDelayMs = options.ackDelayMs ?? 0;
    return this.world.interact(interaction);
  }

  /** Clicks the button on the newest message of the channel that has one like it. */
  async clickIn(channel: EmulatedTextChannel, button: Matcher, options: ActOptions = {}): Promise<InteractionResult> {
    return this.click(this.messageWithButton(channel, button), button, options);
  }

  async tryClickIn(
    channel: EmulatedTextChannel,
    button: Matcher,
    options: ActOptions = {},
  ): Promise<InteractionResult> {
    return this.tryClick(this.messageWithButton(channel, button), button, options);
  }

  private messageWithButton(channel: EmulatedTextChannel, button: Matcher): EmulatedMessage {
    const message = channel.messageWithButton(button);
    if (!message) {
      const available = channel.history.flatMap((m) => m.buttons.map((b) => `"${b.label}"`)).join(', ') || 'none';
      throw new Error(`No message in #${channel.name} has a button ${button}. Buttons there: ${available}`);
    }
    return message;
  }

  /**
   * Picks options of a select menu, by value or by (part of) the label, and waits for the bot. `menu` may be left out
   * if the message has only one.
   */
  async select(
    message: EmulatedMessage,
    picks: Matcher | Matcher[],
    options: ActOptions & { menu?: Matcher } = {},
  ): Promise<InteractionResult> {
    return this.world.assertHandled(await this.trySelect(message, picks, options), `${this.name} selecting ${picks}`);
  }

  async trySelect(
    message: EmulatedMessage,
    picks: Matcher | Matcher[],
    options: ActOptions & { menu?: Matcher } = {},
  ): Promise<InteractionResult> {
    const menu = message.select(options.menu);
    const values = (Array.isArray(picks) ? picks : [picks]).map((pick) => {
      const found =
        typeof pick === 'string'
          ? (menu.options.find((option) => option.value === pick) ??
            menu.options.find((option) => option.label === pick) ??
            menu.options.find((option) => option.label.toLowerCase().includes(pick.toLowerCase())))
          : menu.options.find((option) => pick.test(option.label) || pick.test(option.value));
      if (!found) {
        const available = menu.options.map((option) => `"${option.label}" (${option.value})`).join(', ');
        throw new Error(`No option ${pick} in the select menu. Options: ${available}`);
      }
      return found.value;
    });
    if (!options.force) {
      if (message.deleted || message.channel.deleted) throw new Error(`${this.name}: the message no longer exists`);
      if (menu.disabled) throw new Error(`${this.name} cannot use the select menu: it is disabled`);
      if (values.length < menu.min || values.length > menu.max) {
        throw new Error(`${this.name} has to pick ${menu.min} to ${menu.max} options, not ${values.length}`);
      }
    }
    return this.sendSelect(message, menu.customId, values, options);
  }

  /** A crafted request: any values for any custom id. */
  async sendSelect(
    message: EmulatedMessage,
    customId: string,
    values: string[],
    options: ActOptions = {},
  ): Promise<InteractionResult> {
    const interaction = new EmulatedSelectInteraction(this.world.discord, this.user, message, customId, values);
    interaction.ackDelayMs = options.ackDelayMs ?? 0;
    return this.world.interact(interaction);
  }

  /** Picks a member in the menu of the message that offers all of them. */
  async selectUser(message: EmulatedMessage, picked: { id: string }): Promise<InteractionResult> {
    const [customId, ...more] = message.userSelects;
    if (!customId || more.length > 0) throw new Error(`Expected one user menu, found ${message.userSelects.length}`);
    return this.world.assertHandled(
      await this.sendUserSelect(message, customId, [picked.id]),
      `${this.name} picking a member`,
    );
  }

  /** A crafted request: any ids for any custom id. */
  async sendUserSelect(message: EmulatedMessage, customId: string, ids: string[]): Promise<InteractionResult> {
    return this.world.interact(
      new EmulatedUserSelectInteraction(this.world.discord, this.user, message, customId, ids),
    );
  }

  /** A crafted request: a click on a button with any custom id. */
  async sendClick(message: EmulatedMessage, customId: string, options: ActOptions = {}): Promise<InteractionResult> {
    const interaction = new EmulatedButtonInteraction(this.world.discord, this.user, message, customId);
    interaction.ackDelayMs = options.ackDelayMs ?? 0;
    return this.world.interact(interaction);
  }

  /**
   * Fills in the modal that `opened` showed and submits it. The fields are named by their custom id; those that are
   * left out keep the value they were shown with. Throws where the Discord client would not send it.
   */
  async submit(opened: InteractionResult, values: Record<string, string> = {}): Promise<InteractionResult> {
    return this.world.assertHandled(await this.trySubmit(opened, values), `${this.name} submitting a modal`);
  }

  async trySubmit(opened: InteractionResult, values: Record<string, string> = {}): Promise<InteractionResult> {
    const { modal, interaction } = opened;
    if (!modal) throw new Error(`${this.name} was not shown a modal, but: ${opened.text || 'nothing'}`);
    const unknown = Object.keys(values).filter((name) => !modal.inputs.some((input) => input.customId === name));
    if (unknown.length > 0) {
      const known = modal.inputs.map((input) => input.customId).join(', ');
      throw new Error(`The modal has no field ${unknown.join(', ')}. Fields: ${known}`);
    }
    const filled: Record<string, string> = {};
    for (const input of modal.inputs) {
      const value = values[input.customId] ?? input.value;
      if (input.required && value === '') throw new Error(`The field ${input.customId} has to be filled in`);
      if (value !== '' && (value.length < input.minLength || value.length > input.maxLength)) {
        throw new Error(`The field ${input.customId} takes ${input.minLength} to ${input.maxLength} characters`);
      }
      filled[input.customId] = value;
    }
    const message = 'message' in interaction ? (interaction.message as EmulatedMessage) : null;
    return this.sendModal(interaction.channel, modal.customId, filled, message);
  }

  /** A crafted request: a submitted modal with any custom id and fields. */
  async sendModal(
    channel: EmulatedTextChannel,
    customId: string,
    values: Record<string, string>,
    message: EmulatedMessage | null = null,
  ): Promise<InteractionResult> {
    return this.world.interact(
      new EmulatedModalSubmitInteraction(this.world.discord, this.user, channel, customId, values, message),
    );
  }

  /** The voice channel the player is in, if any. */
  get voiceChannel(): EmulatedVoiceChannel | null {
    return (this.world.discord.guild.voiceStates.cache.get(this.id)?.channel as EmulatedVoiceChannel) ?? null;
  }

  /** Joins a voice channel (or switches to it) and lets the bot react. Throws if the player may not join it. */
  async joinVoice(channel: EmulatedVoiceChannel): Promise<void> {
    this.world.discord.joinVoice(this.id, channel);
    await this.world.settle();
  }

  async leaveVoice(): Promise<void> {
    this.world.discord.leaveVoice(this.id);
    await this.world.settle();
  }

  /** Runs a slash command; throws if the bot did not respond properly (see click). */
  async slash(command: string, options: SlashOptions): Promise<InteractionResult> {
    return this.world.assertHandled(await this.trySlash(command, options), `${this.name} running /${command}`);
  }

  async trySlash(command: string, options: SlashOptions): Promise<InteractionResult> {
    const values = options.options ?? {};
    if (!options.force) {
      if (!this.canSee(options.in)) {
        throw new Error(`${this.name} cannot run /${command}: they do not see #${options.in.name}`);
      }
      this.world.discord.validateCommand(this.user.id, command, values);
    }
    const interaction = new EmulatedCommandInteraction(this.world.discord, this.user, options.in, command, values);
    return this.world.interact(interaction);
  }
}

export class World {
  readonly discord: EmulatedDiscord;
  readonly db: InMemoryDb;
  /** The stored tournaments: the "database" behind `tournamentStore`. It survives restarts of the bot. */
  readonly tournamentData = new InMemoryTournamentData();
  /**
   * The store the running (or last) bot uses, for inspecting tournaments and for injecting failures
   * (`failNext`, `pause`). Every boot gets a new store object over `tournamentData`, without the injected failures.
   */
  tournamentStore = new InMemoryTournamentStore(this.tournamentData);
  /** Stands in for the canvas and records what it was asked to draw, see WorldOptions.tournamentImages. */
  readonly images = new RecordingImages();
  private tournamentImages: NonNullable<WorldOptions['tournamentImages']> = 'fake';
  /** The running bot, null while it is down. */
  bot: QueueBot | null = null;
  /** What the bot wrote to the console, per level; each entry is one call, formatted as a string. */
  readonly logs: { log: string[]; warn: string[]; error: string[] } = { log: [], warn: [], error: [] };
  /** The bodies posted to the results webhook (only with WorldOptions.resultsWebhookUrl). */
  readonly webhookPosts: Doc[] = [];
  private readonly gamemodes: GamemodeConfig[] | null;
  private readonly scriptedPlayers = new Map<string, ScriptedPlayer>();
  private readonly savedEnv: Record<string, string | undefined> = {};
  private random: () => number;
  private disposed = false;

  /** Creates a world and (unless `boot: false`) boots the bot in it. */
  static async start(options: WorldOptions = {}): Promise<World> {
    const world = new World(options);
    if (options.boot !== false) await world.boot();
    return world;
  }

  constructor(options: WorldOptions = {}) {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'],
      now: new Date(options.now ?? '2026-01-10T12:00:00.000Z'),
    });

    this.random = seededRandom(options.seed ?? 1);
    jest.spyOn(Math, 'random').mockImplementation(() => this.random());

    for (const level of ['log', 'warn', 'error'] as const) {
      const original = console[level].bind(console);
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        this.logs[level].push(
          args.map((arg) => (arg instanceof Error ? (arg.stack ?? arg.message) : String(arg))).join(' '),
        );
        if (options.quiet === false) original(...args);
      });
    }

    // Tournaments are off unless a gamemode says so (in production); a test world has them unless its config says no.
    this.gamemodes =
      options.gamemodes === 'default'
        ? null
        : (options.gamemodes ?? TEST_GAMEMODES).map((mode) => ({
            ...mode,
            tournament: { enabled: true, ...mode.tournament },
          }));
    this.tournamentImages = options.tournamentImages ?? 'fake';
    this.images.enabled = this.tournamentImages !== 'none';
    this.discord = new EmulatedDiscord();
    this.db = new InMemoryDb();

    // The bot reads its configuration from the environment when src/config/environment is loaded (at every boot).
    // dotenv is replaced, so a developer's .env never leaks into a test.
    for (const key of ENV_KEYS) this.savedEnv[key] = process.env[key];
    process.env.DISCORD_TOKEN = 'emulated-token';
    process.env.GUILD_ID = this.discord.guild.id;
    delete process.env.MONGODB_URI;
    if (options.resultsWebhookUrl) process.env.RESULTS_WEBHOOK_URL = options.resultsWebhookUrl;
    else delete process.env.RESULTS_WEBHOOK_URL;
    if (options.testPlayers) process.env.TOURNAMENT_TEST_PLAYERS = '1';
    else delete process.env.TOURNAMENT_TEST_PLAYERS;

    jest.spyOn(globalThis, 'fetch').mockImplementation((async (url: unknown, init?: { body?: string }) => {
      if (!options.resultsWebhookUrl || String(url) !== options.resultsWebhookUrl) {
        throw new NotEmulatedError(`fetch(${String(url)})`);
      }
      this.webhookPosts.push(JSON.parse(init?.body ?? 'null'));
      return { ok: true, status: 200, statusText: 'OK' };
    }) as unknown as typeof fetch);
  }

  // --- the bot's life cycle ----------------------------------------------------------------------------------------

  /** Loads src/ into a fresh module registry, wired to the emulated Discord and the in-memory database. */
  private loadBot(): { QueueBot: new (options: QueueBotOptions) => QueueBot; commands: Array<{ toJSON(): Doc }> } {
    const models = this.db.models;
    let loaded!: ReturnType<World['loadBot']>;
    jest.isolateModules(() => {
      // The bot shares the emulator's copy of discord.js (builders, enums); loading a second copy is slow.
      jest.doMock('discord.js', () => djs);
      jest.doMock('dotenv', () => {
        const config = () => ({ parsed: {} });
        return { __esModule: true, default: { config }, config };
      });
      jest.doMock('../../src/config/database', () => ({
        connectToDatabase: async () => {
          throw new NotEmulatedError('connectToDatabase (an embedded bot does not connect)');
        },
        disconnectFromDatabase: async () => undefined,
      }));
      jest.doMock('../../src/models/Match', () => ({ Match: models.Match }));
      jest.doMock('../../src/models/MatchResult', () => ({ MatchResult: models.MatchResult }));
      jest.doMock('../../src/models/Player', () => ({ Player: models.Player }));
      jest.doMock('../../src/models/Rating', () => ({ Rating: models.Rating }));
      jest.doMock('chartjs-node-canvas', () => ({ ChartJSNodeCanvas: FakeChartCanvas }), { virtual: true });

      /* eslint-disable @typescript-eslint/no-require-imports */
      const { QueueBot: Bot } = require('../../src/bot');
      const { commandsToDeploy } = require('../../src/commands');
      /* eslint-enable @typescript-eslint/no-require-imports */
      loaded = { QueueBot: Bot, commands: commandsToDeploy() };
    });
    return loaded;
  }

  /** Starts a new bot instance against the guild and the database as they are. */
  async boot(options: { prepareTournamentStore?: (store: InMemoryTournamentStore) => void } = {}): Promise<void> {
    if (this.bot) throw new Error('The bot is already running');
    const { QueueBot: Bot, commands } = this.loadBot();

    // Slash commands are registered with Discord, where they outlive the bot. The emulator does not go through the
    // REST deployment (deployCommands: false) and takes the definitions straight from src/commands instead.
    this.discord.commands = commands.map((command) => command.toJSON());

    const client = this.discord.connect() as unknown as Client;
    this.tournamentStore = new InMemoryTournamentStore(this.tournamentData);
    // For failures and gates that have to be in place before the bot's first read.
    options.prepareTournamentStore?.(this.tournamentStore);
    const bot = new Bot({
      client,
      deployCommands: false,
      tournamentStore: this.tournamentStore,
      ...(this.tournamentImages === 'real' ? {} : { tournamentImages: this.images }),
      ...(this.gamemodes ? { gamemodeConfigs: structuredClone(this.gamemodes) } : {}),
    });
    await this.drive(bot.start());
    this.bot = bot;
    await this.settle();
  }

  /**
   * Graceful shutdown (what SIGINT/SIGTERM trigger), after which the process is gone.
   *
   * Returns how many timers the bot still had pending when its shutdown() resolved. In production the process exits
   * at that point, so they never fire; but anything other than 0 means shutdown() left work behind.
   */
  async shutdownBot(): Promise<{ leftoverTimers: number }> {
    if (!this.bot) throw new Error('The bot is not running');
    try {
      await this.drive(this.bot.shutdown());
      return { leftoverTimers: jest.getTimerCount() };
    } finally {
      this.processExit();
    }
  }

  /** The process dies on the spot (crash, SIGKILL, power loss): nothing is cleaned up. */
  async killBot(): Promise<void> {
    if (!this.bot) throw new Error('The bot is not running');
    await this.settle();
    this.processExit();
  }

  /** Stops the bot (gracefully, or with `kill: true` abruptly) and boots a fresh one. */
  async restartBot(options: { kill?: boolean } = {}): Promise<void> {
    if (options.kill) await this.killBot();
    else await this.shutdownBot();
    await this.boot();
  }

  private processExit(): void {
    this.bot = null;
    this.discord.disconnect();
    // Whatever the old process had scheduled dies with it. Clearing the timers also resets jest's fake clock to
    // where it started, so the time is put back: a restart must not travel back in time.
    const now = Date.now();
    jest.clearAllTimers();
    jest.setSystemTime(now);
  }

  /** Undoes everything the world changed globally. Call it in afterEach. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.settle();
    this.processExit();
    for (const key of ENV_KEYS) {
      if (this.savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = this.savedEnv[key];
    }
    jest.restoreAllMocks();
    jest.useRealTimers();
  }

  // --- time --------------------------------------------------------------------------------------------------------

  /** Lets everything that is already runnable run: pending promise chains, but no timers. */
  async settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /** Moves the fake clock forward, firing the timers on the way, and lets what they started settle. */
  async advance(ms: number): Promise<void> {
    await jest.advanceTimersByTimeAsync(ms);
    await this.settle();
  }

  /** Awaits something that needs time to pass (like the bot's shutdown), advancing the clock until it settles. */
  async drive<T>(promise: Promise<T>, limitMs: number = 10 * 60 * 1000): Promise<T> {
    let settled = false;
    const done = () => {
      settled = true;
    };
    promise.then(done, done);
    await this.settle();
    for (let waited = 0; !settled; waited += 100) {
      if (waited >= limitMs) throw new Error(`Still pending after ${limitMs} ms of fake time`);
      await this.advance(100);
    }
    return promise;
  }

  /** Replaces the random source, e.g. `world.setRandom(() => 0)` to always pick the first map. */
  setRandom(random: () => number): void {
    this.random = random;
  }

  // --- people ------------------------------------------------------------------------------------------------------

  /** The player with this name, created (as a member of the guild) on first use. */
  player(name: string, options: UserOptions = {}): ScriptedPlayer {
    let player = this.scriptedPlayers.get(name);
    if (!player) {
      player = new ScriptedPlayer(this, this.discord.addUser(name, options));
      this.scriptedPlayers.set(name, player);
    } else if (Object.keys(options).length > 0) {
      throw new Error(`Player ${name} already exists; options only apply when the player is created`);
    }
    return player;
  }

  players(...names: string[]): ScriptedPlayer[] {
    return names.map((name) => this.player(name));
  }

  /** A player with the Administrator permission. */
  admin(name: string = 'admin'): ScriptedPlayer {
    return this.scriptedPlayers.get(name) ?? this.player(name, { admin: true });
  }

  /** The player with this user id (for ids found in documents and messages). */
  playerById(id: string): ScriptedPlayer {
    const player = [...this.scriptedPlayers.values()].find((candidate) => candidate.id === id);
    if (!player) throw new Error(`No scripted player has the id ${id}`);
    return player;
  }

  // --- the guild ---------------------------------------------------------------------------------------------------

  /** Every channel that exists, in creation order; optionally only those under a category. */
  channels(under?: string | EmulatedCategory): EmulatedChannel[] {
    const all = [...this.discord.guild.channels.cache.values()];
    if (under === undefined) return all;
    const category = typeof under === 'string' ? this.category(under) : under;
    return all.filter((channel) => channel.parentId === category.id);
  }

  /** The channels under a category, in creation order. */
  channelsUnder(category: string | EmulatedCategory): EmulatedChannel[] {
    return this.channels(category);
  }

  category(name: string): EmulatedCategory {
    const found = this.channels().filter(
      (c): c is EmulatedCategory => c instanceof EmulatedCategory && c.name === name,
    );
    if (found.length !== 1) throw new Error(`Expected one category "${name}", found ${found.length}`);
    return found[0];
  }

  private find<T extends EmulatedChannel>(
    kind: new (...args: any[]) => T,
    name: Matcher,
    under?: string | EmulatedCategory,
  ): T[] {
    const matches = (channel: EmulatedChannel) =>
      typeof name === 'string' ? channel.name === name : name.test(channel.name);
    return this.channels(under).filter((channel): channel is T => channel instanceof kind && matches(channel));
  }

  private single<T extends EmulatedChannel>(found: T[], what: string, name: Matcher): T {
    if (found.length !== 1) {
      const names = this.channels()
        .map((channel) => channel.name)
        .join(', ');
      throw new Error(`Expected one ${what} ${name}, found ${found.length}. Channels: ${names}`);
    }
    return found[0];
  }

  /** The one text channel with this name (or matching this pattern), optionally under a category. */
  channel(name: Matcher, under?: string | EmulatedCategory): EmulatedTextChannel {
    return this.single(this.find(EmulatedTextChannel, name, under), 'text channel', name);
  }

  /** All text channels matching, in creation order. */
  textChannels(name: Matcher, under?: string | EmulatedCategory): EmulatedTextChannel[] {
    return this.find(EmulatedTextChannel, name, under);
  }

  voiceChannel(name: Matcher, under?: string | EmulatedCategory): EmulatedVoiceChannel {
    return this.single(this.find(EmulatedVoiceChannel, name, under), 'voice channel', name);
  }

  voiceChannels(name: Matcher = /./, under?: string | EmulatedCategory): EmulatedVoiceChannel[] {
    return this.find(EmulatedVoiceChannel, name, under);
  }

  // --- the database ------------------------------------------------------------------------------------------------

  /** The stored MatchResult documents, oldest first. */
  results(filter: Doc = {}): Doc[] {
    return this.db.docs('MatchResult', filter);
  }

  /** The stored Match documents, oldest first. */
  matches(filter: Doc = {}): Doc[] {
    return this.db.docs('Match', filter);
  }

  /** The stored Rating rows, oldest first. */
  ratings(filter: Doc = {}): Doc[] {
    return this.db.docs('Rating', filter);
  }

  /** The stored Player document of a scripted player, if there is one. */
  playerDoc(player: ScriptedPlayer): Doc | undefined {
    return this.db.docs('Player', { discordId: player.id })[0];
  }

  // --- interactions ------------------------------------------------------------------------------------------------

  /** Delivers an interaction to the bot, waits for it to be handled and reports what the user sees. */
  async interact(interaction: EmulatedInteraction): Promise<InteractionResult> {
    const delivered = await this.discord.dispatch(interaction);
    await this.settle();
    const message = interaction.response;
    return {
      interaction,
      delivered,
      acknowledged: interaction.acknowledgedBy !== null,
      thinking: interaction.acknowledgedBy === 'deferReply' && message === null,
      ephemeral: interaction.ephemeral,
      message,
      content: message?.content ?? '',
      text: message?.text ?? '',
      files: message?.files ?? [],
      followUps: interaction.followUps,
      modal: interaction.modal,
      errors: interaction.listenerErrors,
    };
  }

  /** Throws unless the bot responded to the interaction the way a user expects. */
  assertHandled(result: InteractionResult, what: string): InteractionResult {
    if (!result.delivered) throw new Error(`${what}: the bot is not running, the interaction failed`);
    if (result.errors.length > 0) {
      const first = result.errors[0];
      throw new Error(
        `${what}: an interactionCreate listener rejected: ${first instanceof Error ? first.stack : first}`,
      );
    }
    if (!result.acknowledged) throw new Error(`${what}: the bot did not acknowledge the interaction`);
    if (result.thinking) throw new Error(`${what}: the bot deferred the reply and never sent one`);
    return result;
  }
}
