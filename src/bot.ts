import {
  ButtonInteraction,
  Client,
  GatewayIntentBits,
  Guild,
  ChatInputCommandInteraction,
  MessageFlags,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  Interaction,
} from 'discord.js';
import { config, validateEnvironment } from './config/environment';
import { connectToDatabase } from './config/database';
import { Gamemode } from './services/gamemode';
import { StartupResetService } from './services/startup_reset';
import { Mutex } from './utils/mutex';
import { GamemodeConfig } from './types';
import { deployCommands } from './commands/deploy';
import { commands } from './commands';
import { handleExportCommand } from './commands/export';
import { ALGORITHM_NAMES, MatchmakingAlgorithm } from './services/matchmaking';
import { PlayerService } from './services/players';
import { MatchHandler } from './services/match_handler';
import { Queue } from './services/queue';
import { TournamentBridge } from './services/tournament_bridge';
import { MatchState, getTeamName } from './types';
import { normaliseMatchIdInput } from './utils';
import { isClaimed } from './utils/interactions';
import { inlineMap, MAX_MAP_NAME, MAX_REASON, plainName, plural } from './utils/text';
import { adminAlerts } from './services/admin_alerts';
import { MAP_SELECTION_MODES, MapSelectionMode } from './services/map_selection';
import { InMemoryTournamentStore, TournamentStore } from './tournament/storage';
import {
  hasTournaments,
  isTournamentButton,
  isTournamentComponent,
  TournamentManager,
} from './tournament/service/manager';
import { TEXT } from './tournament/service/render';
import { RestoredBlock, restoreQueueBlocks } from './tournament/service/restore_block';
import type { TournamentImageRenderer } from './tournament/service/images';
import { testPlayerCommands, TOURNAMENT_COMMAND_NAMES } from './tournament/service/slash_commands';

/** The part of a match id that the name of its channel shows (`match-<these characters>`). */
const SHORT_MATCH_ID_LENGTH = 8;

/**
 * The commands that are deployed for administrators only (default_member_permissions): all of them except
 * /tournament_info, which the tournament council may use too (the tournament layer checks that itself).
 */
const ADMIN_COMMAND_NAMES: ReadonlySet<string> = new Set(
  [...commands, ...testPlayerCommands]
    .filter((command) => {
      const permissions = command.default_member_permissions;
      return permissions != null && (BigInt(permissions) & PermissionFlagsBits.Administrator) !== 0n;
    })
    .map((command) => command.name),
);

/** The gamemodes and queues the bot runs unless QueueBotOptions.gamemodeConfigs says otherwise. */
export const DEFAULT_GAMEMODE_CONFIGS: GamemodeConfig[] = [
  {
    id: 'gctf',
    pingRole: 'gctf-lfg',
    displayName: 'gCTF - Grenade Capture the Flag',
    tournament: {
      enabled: true,
      // Sign-up is for 2v2; with enough players at check-in the weekly is played 3v3.
      teamSizeMode: 'auto',
      weekly: {
        enabled: true,
        pollClose: { weekday: 'tuesday', time: '20:00' },
        // Friday after work; on the weekend from the morning to the late evening.
        slots: [
          { weekday: 'friday', time: '19:00' },
          { weekday: 'friday', time: '21:00' },
          ...(['saturday', 'sunday'] as const).flatMap((weekday) =>
            ['11:00', '14:00', '17:00', '19:00', '21:00'].map((time) => ({ weekday, time })),
          ),
        ],
      },
    },
    queues: [
      {
        id: 'gctf_1v1',
        displayName: 'gCTF 1v1',
        mapPool: ['ctf4_old', 'ctf3', 'ctf_blanyon', 'ctf_tantum'],
        playerCount: 2,
        matchmakingAlgorithm: MatchmakingAlgorithm.RANDOM_TEAMS,
        mapSelection: { mode: 'ban' },
      },
      {
        id: 'gctf_2v2',
        displayName: 'gCTF 2v2',
        mapPool: ['ctf3', 'ctf4_old', 'ctf_5_limited', 'ctf_tantum', 'ctf_mine', 'ctf_planet', 'ctf_ambiance'],
        playerCount: 4,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TOP_2,
        mapSelection: { mode: 'ban' },
      },
      {
        id: 'gctf_3v3',
        displayName: 'gCTF 3v3',
        mapPool: [
          'ctf_5_limited',
          'ctf_duskwood',
          'ctf_mars',
          'ctf_skylock',
          'ctf_chryochasm',
          'ctf_exeliar',
          'ctf_gartum',
        ],
        playerCount: 6,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TOP_4,
        mapSelection: { mode: 'ban' },
      },
    ],
  },
  {
    id: 'ctf',
    pingRole: 'ctf-lfg',
    displayName: 'Vanilla CTF',
    queues: [
      {
        id: 'ctf_2v2',
        displayName: 'CTF 2v2',
        mapPool: ['ctf1_left', 'ctf_aurochs'],
        playerCount: 4,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TOP_2,
        mapSelection: { mode: 'ban' },
      },
      {
        id: 'ctf_3v3',
        displayName: 'CTF 3v3',
        mapPool: ['ctf3'],
        playerCount: 6,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TOP_4,
      },
      {
        id: 'ctf_4v4',
        displayName: 'CTF 4v4',
        mapPool: ['ctf_infiltrate'],
        playerCount: 8,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TOP_4,
      },
      {
        id: 'ctf_5v5',
        displayName: 'CTF 5v5',
        mapPool: ['ctf2'],
        playerCount: 10,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS,
      },
    ],
  },
  {
    id: 'dm',
    pingRole: 'dm-lfg',
    displayName: 'Vanilla DM',
    queues: [
      {
        id: 'dm_1v1',
        displayName: 'DM 1v1',
        mapPool: ['dm1'],
        playerCount: 2,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS,
      },
    ],
  },
  {
    id: 'ictf',
    pingRole: 'ictf-lfg',
    displayName: 'iCTF - Instagib CTF',
    queues: [
      {
        id: 'ictf_1v1',
        displayName: 'iCTF 1v1',
        mapPool: ['ctf4_old', 'desertbattle', 'mini4old', 'desertcamp', 'ctf_nessness'],
        playerCount: 2,
        matchmakingAlgorithm: MatchmakingAlgorithm.RANDOM_TEAMS,
        mapSelection: { mode: 'ban' },
      },
      {
        id: 'ictf_2v2',
        displayName: 'iCTF 2v2',
        mapPool: ['ctf4_old'],
        playerCount: 4,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TOP_2,
      },
    ],
  },
  {
    id: 'test',
    pingRole: 'test-lfg',
    displayName: 'Test',
    // To try tournaments out on a trial server, add here: tournament: { enabled: true },
    queues: [
      {
        id: 'test-1',
        displayName: 'Test 1 Player',
        mapPool: ['ctf_test'],
        playerCount: 1,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS,
      },
      {
        id: 'test-2',
        displayName: 'Test 2 Players',
        mapPool: ['ctf_test'],
        playerCount: 2,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TEAMS,
        // The exception to the rule above: a single map, but on `ban`. There is nothing to ban until maps are
        // added with /queue_map_add, which is how the map selection is tried out.
        mapSelection: { mode: 'ban' },
      },
    ],
  },
];

/**
 * Everything is optional: `new QueueBot()` is the production bot.
 *
 * Passing a `client` makes the bot "embedded": the caller owns the process and the connections. An embedded bot does
 * not validate the environment, does not connect to MongoDB, registers no process signal handlers and never calls
 * process.exit; start() and shutdown() throw instead. This is what the end-to-end tests use, with an emulated client.
 */
export interface QueueBotOptions {
  /** The Discord client to use instead of creating one. It has to provide the guild through guilds.fetch(). */
  client?: Client;
  /** Defaults to DEFAULT_GAMEMODE_CONFIGS. */
  gamemodeConfigs?: GamemodeConfig[];
  /** Whether to register the slash commands with Discord (a REST call) on startup. Defaults to true. */
  deployCommands?: boolean;
  /** Defaults to GUILD_ID from the environment. */
  guildId?: string;
  /**
   * Where tournaments are stored. Defaults to MongoDB (MongoTournamentStore) for the production bot. An embedded
   * bot without one keeps its tournaments in memory: they work, but do not survive that bot object.
   */
  tournamentStore?: TournamentStore;
  /** Draws the pictures of the tournament messages. Defaults to node-canvas, or to text where that is missing. */
  tournamentImages?: TournamentImageRenderer;
}

export class QueueBot {
  private client: Client;
  private guild: Guild | null = null;
  private gamemodes: Map<string, Gamemode> = new Map();
  /** The tournament layer; null until it is up, and when it could not be brought up. */
  private tournaments: TournamentManager | null = null;
  /** 'starting' until the tournament layer is up (then it answers its buttons itself) or has failed to come up. */
  private tournamentLayer: 'starting' | 'up' | 'unavailable' = 'starting';
  /** The queue blocks that were put back at the start, see restoreTournamentBlocks. */
  private restoredBlocks: RestoredBlock[] = [];
  /** Per gamemode: what its tournaments use from the queue side, and the live tournament matches. */
  private readonly tournamentBridges = new Map<string, TournamentBridge>();
  private tournamentStore: TournamentStore | null;
  private readonly tournamentImages: TournamentImageRenderer | undefined;
  private globalMatchmakingMutex: Mutex = new Mutex();
  private readonly gamemodeConfigs: GamemodeConfig[];
  private readonly shouldDeployCommands: boolean;
  private readonly guildId: string;
  /** False for an embedded bot (see QueueBotOptions). */
  private readonly ownsProcess: boolean;
  /** Whether the bot can do what it is asked for. */
  private phase: 'starting' | 'up' | 'stopping' = 'starting';
  /** Set by the first shutdown(); every further one gets the same. */
  private stopped: Promise<void> | null = null;
  private listenerLogInterval: NodeJS.Timeout | null = null;
  /** Settles when the initialisation that follows the client's 'ready' event is done. */
  private readonly initialized: Promise<void>;
  private resolveInitialized!: () => void;
  private rejectInitialized!: (error: unknown) => void;

  constructor(options: QueueBotOptions = {}) {
    this.ownsProcess = options.client === undefined;
    this.gamemodeConfigs = options.gamemodeConfigs ?? DEFAULT_GAMEMODE_CONFIGS;
    this.shouldDeployCommands = options.deployCommands ?? true;
    this.guildId = options.guildId ?? config.discord.guildId;
    this.tournamentStore = options.tournamentStore ?? null;
    this.tournamentImages = options.tournamentImages;
    this.initialized = new Promise<void>((resolve, reject) => {
      this.resolveInitialized = resolve;
      this.rejectInitialized = reject;
    });
    // start() reports a failed initialisation; without a start() waiting for it, it must not be an unhandled rejection.
    this.initialized.catch(() => undefined);

    this.client =
      options.client ??
      new Client({
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.GuildVoiceStates,
          GatewayIntentBits.MessageContent,
        ],
      });

    // Increase max listeners to prevent memory leak warnings
    this.client.setMaxListeners(0);

    this.listenerLogInterval = setInterval(
      () => {
        const listenerCount = this.client.listenerCount('interactionCreate');
        console.log(`Current interactionCreate listeners: ${listenerCount}`);
      },
      60 * 60 * 1000,
    ); // Log every hour

    this.setupEventHandlers();
  }

  private setupEventHandlers(): void {
    this.client.once('ready', async (client) => {
      console.log(`Bot logged in as ${client.user.tag}!`);
      await this.initializeBot();
    });

    // There from the first moment to the last: it takes the commands, and it answers whatever nobody else has taken.
    this.client.on('interactionCreate', async (interaction) => {
      // The other listeners say in this very tick what is theirs.
      await Promise.resolve();
      if (isClaimed(interaction)) return;
      if (interaction.isChatInputCommand()) await this.handleSlashCommand(interaction);
      else if (interaction.isMessageComponent() || interaction.isModalSubmit()) await this.answerUnclaimed(interaction);
    });

    this.client.on('error', (error) => {
      this.reportUnexpectedError('Discord client error', error);
    });

    if (!this.ownsProcess) return;

    // Last resort: log a promise rejection that nobody handled instead of letting it take the process down.
    process.on('unhandledRejection', (reason) => {
      this.reportUnexpectedError('Unhandled promise rejection', reason);
    });

    // The same for an exception that nobody caught, and on purpose without an exit: the state changes of the bot are made
    // in one step before anything is awaited, so one failed callback leaves nothing half done, while an exit would cancel
    // every running match, and nothing in this setup starts the bot again.
    process.on('uncaughtException', (error) => {
      // Nobody reads the log any more: reporting that would only raise the next one.
      if ((error as NodeJS.ErrnoException)?.code === 'EPIPE') return;
      this.reportUnexpectedError('Uncaught exception', error);
    });

    // A second signal changes nothing: the shutdown runs once.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.on(signal, async () => {
        console.log(`Received ${signal}, ${this.stopped ? 'already shutting down' : 'shutting down gracefully...'}`);
        await this.shutdown();
      });
    }
  }

  private async initializeBot(): Promise<void> {
    try {
      this.guild = await this.client.guilds.fetch(this.guildId);
      if (!this.guild) {
        throw new Error(`Guild with ID ${this.guildId} not found`);
      }

      console.log(`Connected to guild: ${this.guild.name}`);

      // Deploy slash commands using the client's application ID
      if (!this.client.application?.id) {
        throw new Error('Could not get application ID from client');
      }
      if (this.shouldDeployCommands) {
        await deployCommands(this.client.application.id);
      }

      // The private channel for alerts about unexpected errors. The bot runs without it if it cannot be set up.
      try {
        await adminAlerts.attach(this.client, this.guild);
      } catch (error) {
        console.error('Error setting up the admin alert channel, alerts are only logged:', error);
      }

      // Reset all matches and players on startup
      await StartupResetService.performStartupReset(this.guild);

      // Before the queues accept joins.
      await this.restoreTournamentBlocks();
      await this.initializeGamemodes();
      await this.initializeTournaments();
      if (this.phase === 'starting') this.phase = 'up';
      this.resolveInitialized();
    } catch (error) {
      console.error('Error initializing bot:', error);
      if (this.ownsProcess) {
        process.exit(1);
      }
      this.rejectInitialized(error);
    }
  }

  private async initializeGamemodes(): Promise<void> {
    for (const gamemodeConfig of this.gamemodeConfigs) {
      try {
        const gamemode = new Gamemode(this.client, this.guild!, gamemodeConfig, this.globalMatchmakingMutex);
        await gamemode.initialize();
        this.gamemodes.set(gamemodeConfig.id, gamemode);
        console.log(`Initialized gamemode: ${gamemodeConfig.displayName}`);
      } catch (error) {
        console.error(`Error initializing gamemode ${gamemodeConfig.id}:`, error);
      }
    }

    console.log('All gamemodes initialized successfully!');
  }

  /**
   * Brings the tournament layer up on top of the gamemodes. The queues do not depend on it: if it fails, the bot
   * runs without tournaments and the administrators are told.
   */
  private async initializeTournaments(): Promise<void> {
    try {
      const store = await this.openTournamentStore();
      const manager = new TournamentManager({
        client: this.client,
        guild: this.guild!,
        store,
        images: this.tournamentImages,
        testPlayers: config.tournament.testPlayers,
      });
      const gamemodes = this.getGamemodes().filter((gamemode) => gamemode.getCategory() !== null);
      const enabled = (gamemode: Gamemode): boolean => hasTournaments(gamemode.getConfig());
      await manager.initialize(
        gamemodes.filter(enabled).map((gamemode) => ({
          config: gamemode.getConfig(),
          category: gamemode.getCategory()!,
          lfgChannel: gamemode.getLfgChannel(),
          ports: this.tournamentBridgeFor(gamemode),
        })),
        gamemodes
          .filter((gamemode) => !enabled(gamemode))
          .map((gamemode) => ({ config: gamemode.getConfig(), categoryId: gamemode.getCategory()!.id })),
      );
      this.tournaments = manager;
      this.tournamentLayer = 'up';
      console.log('Tournament layer initialized');
    } catch (error) {
      console.error('Error initializing the tournament layer, the bot runs without tournaments:', error);
      adminAlerts.alert('TOURNAMENTS UNAVAILABLE: the tournament layer could not be started', error);
      this.tournamentLayer = 'unavailable';
    }
    // Nobody would ever lift the block of a tournament that is not looked after.
    for (const { tournamentId, gamemodeId } of this.restoredBlocks) {
      if (!this.tournaments?.getService(gamemodeId)) {
        PlayerService.getInstance().clearTournamentBlocksOf(tournamentId);
      }
    }
  }

  private async openTournamentStore(): Promise<TournamentStore> {
    if (this.tournamentStore) return this.tournamentStore;
    if (!this.ownsProcess) {
      console.log('No tournament store was given: tournaments are kept in memory only');
      return (this.tournamentStore = new InMemoryTournamentStore());
    }
    // Loaded here and not at the top: an embedded bot never touches mongoose.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { MongoTournamentStore } =
      require('./tournament/storage/mongo') as typeof import('./tournament/storage/mongo');
    const store = new MongoTournamentStore();
    // Builds the unique indexes the store's guarantees rest on.
    await store.init();
    return (this.tournamentStore = store);
  }

  /**
   * Keeps the players of the tournaments that are being played out of the queues from the first moment on: the
   * queues come up before the tournament layer does. Never throws, the queues do not depend on tournaments.
   */
  private async restoreTournamentBlocks(): Promise<void> {
    const failed = (what: string, error: unknown): void => {
      console.error(`Could not restore the queue block of ${what}:`, error);
      adminAlerts.alert(`TOURNAMENT PLAYERS NOT BLOCKED from the queues yet (${what})`, error);
    };
    try {
      this.restoredBlocks = await restoreQueueBlocks(
        await this.openTournamentStore(),
        this.gamemodeConfigs.filter(hasTournaments).map((gamemode) => gamemode.id),
        (playerIds, block) => PlayerService.getInstance().setTournamentBlock(playerIds, block),
        (gamemodeId, error) => failed(`gamemode ${gamemodeId}`, error),
      );
    } catch (error) {
      failed('the tournaments', error);
    }
  }

  /**
   * A button, menu or form that nothing listens for: while the bot starts or stops, for a gamemode that did not come up,
   * or of something that is over. Never throws.
   */
  private async answerUnclaimed(interaction: Extract<Interaction, { customId: string }>): Promise<void> {
    const ofTournament = isTournamentComponent(interaction) && isTournamentButton(interaction.customId);
    const content =
      this.phase !== 'up'
        ? this.notReadyText()
        : ofTournament
          ? this.withoutTournamentsText()
          : 'This does not work right now. If it is an old message, use the newest one; otherwise try again in a moment.';
    try {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    } catch (error) {
      console.error('Could not answer an interaction nobody was there for:', error);
    }
  }

  private notReadyText(): string {
    return this.phase === 'stopping' ? '⏳ The bot is restarting, try again in a moment.' : TEXT.startingUp;
  }

  private withoutTournamentsText(): string {
    return this.tournamentLayer === 'starting' ? TEXT.startingUp : 'Tournaments are not available right now.';
  }

  /** What a tournament of this gamemode uses from the queue side of the bot (matches, queue block, ratings). */
  private tournamentBridgeFor(gamemode: Gamemode): TournamentBridge {
    const bridge = new TournamentBridge({
      client: this.client,
      guild: this.guild!,
      gamemodeId: gamemode.getConfig().id,
      ratingService: gamemode.getRatingService(),
      resultsChannel: () => gamemode.getResultsChannel(),
      // Exactly what a queue match of the gamemode goes through: ratings, then the leaderboard.
      onMatchResult: (result) => gamemode.rateMatchResult(result),
      recomputeRatings: () => gamemode.recomputeRatings(),
    });
    this.tournamentBridges.set(gamemode.getConfig().id, bridge);
    return bridge;
  }

  /** The bridge between the tournaments of a gamemode and its queues (the tests look at the queue block). */
  getTournamentBridge(gamemodeId: string): TournamentBridge | undefined {
    return this.tournamentBridges.get(gamemodeId);
  }

  /** The tournament layer; null when it is not up. */
  getTournaments(): TournamentManager | null {
    return this.tournaments;
  }

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    // First of all, whatever the command does: Discord waits three seconds for a sign of life, and a queue or the database
    // may take longer than that.
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (error) {
      console.error(`Failed to ack /${interaction.commandName}:`, error);
      return;
    }
    const answer = async (content: string): Promise<void> => {
      await interaction.editReply({ content, allowedMentions: { parse: [] } });
    };
    try {
      const { commandName, channelId } = interaction;
      if (this.phase !== 'up') {
        await answer(this.notReadyText());
        return;
      }

      // Discord only offers these commands to administrators, but a server can override that per command in its
      // integration settings. The bot does not rely on it: an admin command is for administrators, full stop.
      if (
        ADMIN_COMMAND_NAMES.has(commandName) &&
        !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
      ) {
        console.log(`Refused /${commandName} from ${interaction.user.id}: not an administrator`);
        await answer('You need to be an administrator to use this command.');
        return;
      }

      if (commandName === 'export_matches' || commandName === 'export_players') {
        let targetGamemode = null;
        for (const gamemode of this.gamemodes.values()) {
          if (gamemode.getLeaderboardChannelId() === channelId) {
            targetGamemode = gamemode;
            break;
          }
        }

        if (!targetGamemode) {
          await answer('This command can only be used in a leaderboard channel.');
          return;
        }

        if (!this.guild) {
          await answer('Guild is not ready yet.');
          return;
        }

        await handleExportCommand(interaction, targetGamemode.getId(), this.guild);
        return;
      }

      if (TOURNAMENT_COMMAND_NAMES.has(commandName)) {
        if (!this.tournaments) {
          await answer(this.withoutTournamentsText());
          return;
        }
        await this.tournaments.handleCommand(interaction);
        return;
      }

      // Not tied to a channel either: the match is found by its id, in whatever gamemode it runs.
      if (commandName === 'match_force_result' || commandName === 'match_cancel') {
        await this.handleMatchCommand(interaction);
        return;
      }

      // Not tied to a queue or gamemode: a queue ban applies to all of them.
      if (commandName === 'queue_unban') {
        const user = interaction.options.getUser('user', true);
        const cleared = await PlayerService.getInstance().clearQueuePenalties(user.id);
        console.log(
          `/queue_unban by ${interaction.user.id} for ${user.id}: ${cleared ? 'cleared' : 'nothing to clear'}`,
        );
        await answer(
          cleared
            ? `The queue ban of <@${user.id}> has been lifted and their missed ready-ups are forgotten.`
            : `<@${user.id}> has no queue ban and no missed ready-ups.`,
        );
        return;
      }

      if (
        commandName === 'queue_disable' ||
        commandName === 'queue_enable' ||
        commandName === 'queue_set_algorithm' ||
        commandName === 'queue_set_map_selection' ||
        commandName === 'queue_map_add' ||
        commandName === 'queue_map_remove'
      ) {
        // Find the queue that matches this channel
        let targetQueue = null;
        for (const gamemode of this.gamemodes.values()) {
          const queue = gamemode.getQueueByChannelId(channelId!);
          if (queue) {
            targetQueue = queue;
            break;
          }
        }

        if (!targetQueue) {
          await answer('This command can only be used in a queue channel.');
          return;
        }

        if (commandName === 'queue_disable') {
          await targetQueue.disable();
          await answer(`Queue **${targetQueue.getDisplayName()}** has been disabled. All players have been removed.`);
        } else if (commandName === 'queue_enable') {
          await targetQueue.enable();
          await answer(`Queue **${targetQueue.getDisplayName()}** has been enabled.`);
        } else if (commandName === 'queue_set_algorithm') {
          const algorithmChoice = interaction.options.getString('algorithm', true);
          const algorithm = algorithmChoice as MatchmakingAlgorithm;
          const displayName = ALGORITHM_NAMES[algorithm] ?? plainName(algorithmChoice);

          await targetQueue.setAlgorithm(algorithm);
          await answer(`Queue **${targetQueue.getDisplayName()}** algorithm set to **${displayName}**.`);
        } else if (commandName === 'queue_set_map_selection') {
          const modeChoice = interaction.options.getString('mode', true);
          if (!MAP_SELECTION_MODES.includes(modeChoice as MapSelectionMode)) {
            await answer(`\`${plainName(modeChoice)}\` is not a map selection mode.`);
            return;
          }
          const mode = modeChoice as MapSelectionMode;
          const modeDescriptions: Record<MapSelectionMode, string> = {
            random: '**Random**: the map is picked when a match is created.',
            ban: '**Ban**: once everyone is ready, the teams take turns banning a map until one is left.',
            vote: '**Vote**: once everyone is ready, the players vote for the map.',
          };

          await targetQueue.setMapSelectionMode(mode);
          await answer(
            `Queue **${targetQueue.getDisplayName()}** map selection set to ${modeDescriptions[mode]} ` +
              'This applies to new matches and lasts until the bot restarts.',
          );
        } else if (commandName === 'queue_map_add') {
          const mapName = interaction.options.getString('map', true);
          if (mapName.length > MAX_MAP_NAME) {
            await answer(`The name of a map has at most ${MAX_MAP_NAME} characters. Nothing was changed.`);
            return;
          }
          const success = await targetQueue.addMap(mapName);
          if (success) {
            await answer(`Map **${inlineMap(mapName)}** added to queue **${targetQueue.getDisplayName()}**.`);
          } else {
            await answer(
              `Map **${inlineMap(mapName)}** is already in the map pool for queue **${targetQueue.getDisplayName()}**.`,
            );
          }
        } else if (commandName === 'queue_map_remove') {
          const mapName = interaction.options.getString('map', true);
          const success = await targetQueue.removeMap(mapName);
          if (success) {
            await answer(`Map **${inlineMap(mapName)}** removed from queue **${targetQueue.getDisplayName()}**.`);
          } else {
            await answer(
              `Map **${inlineMap(mapName)}** could not be removed from queue **${targetQueue.getDisplayName()}**.`,
            );
          }
        }
      }
    } catch (error) {
      console.error('Error handling slash command:', error);
      await this.answerFailedCommand(interaction);
    }
  }

  /**
   * The live queue matches (not yet closed) whose id is `input` or, for an input of at least the 8 characters that
   * the channel name shows, starts with it.
   */
  private findLiveMatches(input: string): Array<{ handler: MatchHandler; where: string }> {
    const wanted = normaliseMatchIdInput(input);
    if (wanted.length < SHORT_MATCH_ID_LENGTH) return [];

    const found: Array<{ handler: MatchHandler; where: string }> = [];
    for (const gamemode of this.gamemodes.values()) {
      for (const queue of gamemode.getAllQueues()) {
        for (const handler of queue.getActiveMatches()) {
          if (handler.getId().toLowerCase().startsWith(wanted)) found.push({ handler, where: queue.getDisplayName() });
        }
      }
    }
    // Tournament matches: the same commands decide them (a forced result is reported to the tournament; a cancel
    // makes the tournament start the game again with a new match).
    for (const bridge of this.tournamentBridges.values()) {
      for (const handler of bridge.getLiveMatches()) {
        if (handler.getId().toLowerCase().startsWith(wanted)) found.push({ handler, where: 'tournament' });
      }
    }
    return found;
  }

  /**
   * /match_force_result and /match_cancel: an administrator decides a running queue match, through
   * MatchHandler.forceResult / forceCancel (which tell the players in the match channel). A forced result is an
   * ordinary completed match (ratings included); a forced cancel carries no queue cooldown or penalty.
   */
  private async handleMatchCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const input = interaction.options.getString('match', true);
    const reason = interaction.options.getString('reason')?.trim().slice(0, MAX_REASON) || undefined;
    const shown = plainName(normaliseMatchIdInput(input) || input, 64);

    if (normaliseMatchIdInput(input).length < SHORT_MATCH_ID_LENGTH) {
      await interaction.editReply({
        content:
          `\`${shown}\` is not a match id. Use the ${SHORT_MATCH_ID_LENGTH} characters in the name of the match ` +
          'channel (`match-xxxxxxxx`) or the full id.',
      });
      return;
    }

    const found = this.findLiveMatches(input);
    if (found.length === 0) {
      await interaction.editReply({
        content: `There is no running match with the id \`${shown}\`. It may be over already, or the id is wrong.`,
      });
      return;
    }
    if (found.length > 1) {
      await interaction.editReply({
        content: `\`${shown}\` fits ${found.length} running matches. Please use the full match id.`,
      });
      return;
    }

    const { handler, where } = found[0];
    const shortId = handler.getId().slice(0, SHORT_MATCH_ID_LENGTH);
    const label = `Match \`${shortId}\` (${where})`;
    const state = handler.getState();
    if (state !== MatchState.READY_UP && state !== MatchState.MAP_SELECTION && state !== MatchState.IN_PROGRESS) {
      const outcome = handler.getMatch().outcome;
      await interaction.editReply({
        content:
          state === MatchState.COMPLETED || state === MatchState.CANCELLED || state === MatchState.CLOSED
            ? `${label} is already over (${outcome ?? state}); nothing was changed.`
            : `${label} is still being set up; try again in a moment.`,
      });
      return;
    }

    if (interaction.commandName === 'match_force_result') {
      const winningTeam = interaction.options.getString('team', true) === 'red' ? 1 : 2;
      console.log(
        `/match_force_result by ${interaction.user.id}: match ${handler.getId()}, team ${winningTeam}` +
          (reason ? `, reason: ${reason}` : ''),
      );
      const forced = await handler.forceResult(winningTeam, reason, interaction.user.id);
      const told = handler.wasResultAnnounced()
        ? 'The players were told in the match channel.'
        : '⚠️ The message to the players could not be posted in the match channel: please tell them yourself.';
      await interaction.editReply({
        content: forced
          ? `${label}: the result has been set, **${getTeamName(winningTeam)}** wins. ${told}`
          : `${label} is already over; nothing was changed.`,
      });
      return;
    }

    console.log(
      `/match_cancel by ${interaction.user.id}: match ${handler.getId()}` + (reason ? `, reason: ${reason}` : ''),
    );
    // The match channel is gone at once, so whoever should read the reason gets it by DM.
    await handler.forceCancel(reason ?? 'Cancelled by an administrator', { tellPlayers: reason !== undefined });
    const players = handler.getMatch().players.length;
    const told = handler.playersToldReason();
    const reasonTold =
      reason === undefined
        ? ''
        : told === players
          ? ' The players got the reason by DM.'
          : ` ⚠️ ${told} of ${plural(players, 'player')} got the reason by DM; the others take no messages from the bot.`;
    // Another end of the match may have got in first (the deciding vote, a timeout): then that outcome stands.
    const outcome = handler.getMatch().outcome;
    await interaction.editReply({
      content:
        outcome === 'cancelled'
          ? `${label} has been cancelled and closed. ` +
            (handler.getMatch().tournamentId
              ? 'If the game still has to be played, the tournament starts it again with a new match in a moment; ' +
                'its players stay out of the queues until the tournament is over for them.'
              : 'Its players can queue again right away.') +
            reasonTold
          : `${label} was already over (${outcome ?? 'closed'}); it has only been closed.`,
    });
  }

  /**
   * Tells the user that their command failed. Never throws: the command may already have been answered or deferred
   * when it failed (a second reply() throws), and the interaction may be gone altogether.
   */
  private async answerFailedCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const content = 'An error occurred while executing the command.';
    try {
      if (interaction.replied) {
        await interaction.followUp({ content, ephemeral: true });
      } else if (interaction.deferred) {
        await interaction.editReply({ content });
      } else {
        await interaction.reply({ content, ephemeral: true });
      }
    } catch (replyError) {
      console.error('Could not tell the user that the slash command failed:', replyError);
    }
  }

  /**
   * Logs an error nobody handled and tells the administrators in the alert channel (see AdminAlerts: at most one
   * message per minute). Never throws - this is what the process-level unhandledRejection handler calls.
   */
  reportUnexpectedError(what: string, error: unknown): void {
    try {
      console.error(`${what}:`, error);
    } catch {
      // Logging must not take the handler down either.
    }
    adminAlerts.alert(what, error);
  }

  /** The gamemodes that came up, in the order of the configuration. Empty until start() has resolved. */
  getGamemodes(): Gamemode[] {
    return Array.from(this.gamemodes.values());
  }

  /**
   * Logs in and resolves once the bot is fully initialised (channels, leaderboards and queues are up).
   *
   * The production bot exits the process when anything in here fails; an embedded bot throws instead.
   */
  async start(): Promise<void> {
    try {
      if (this.ownsProcess) {
        validateEnvironment();
        await connectToDatabase();
      }
      await this.client.login(config.discord.token);
    } catch (error) {
      console.error('Error starting bot:', error);
      if (this.ownsProcess) {
        process.exit(1);
      }
      throw error;
    }

    await this.initialized;
  }

  /**
   * Shuts the queues down (cancelling their active matches) and disconnects the client.
   *
   * The production bot exits the process afterwards; an embedded bot returns, or throws if the shutdown failed.
   */
  shutdown(): Promise<void> {
    this.phase = 'stopping';
    return (this.stopped ??= this.stop());
  }

  private async stop(): Promise<void> {
    try {
      console.log('Shutting down bot...');

      if (this.listenerLogInterval) {
        clearInterval(this.listenerLogInterval);
        this.listenerLogInterval = null;
      }

      // Shutdown all gamemodes and queues (this will cancel active matches)
      console.log('Shutting down queues and cancelling active matches...');
      for (const gamemode of this.gamemodes.values()) {
        await gamemode.shutdown();
      }

      // Tournaments are not cancelled by a shutdown: they are in the store and continue after the next start.
      if (this.tournaments) {
        await this.tournaments.shutdown();
        this.tournaments = null;
      }

      // Give a moment for the queue messages to be updated
      await new Promise((resolve) => setTimeout(resolve, 1000));

      adminAlerts.detach();
      this.client.destroy();
      console.log('Bot shutdown complete');
      if (this.ownsProcess) {
        process.exit(0);
      }
    } catch (error) {
      console.error('Error during shutdown:', error);
      if (this.ownsProcess) {
        process.exit(1);
      }
      throw error;
    }
  }
}
