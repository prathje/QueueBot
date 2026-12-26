import { Client, GatewayIntentBits, Guild, ChatInputCommandInteraction, PermissionFlagsBits } from 'discord.js';
import { config, validateEnvironment } from './config/environment';
import { connectToDatabase } from './config/database';
import { Gamemode } from './services/gamemode';
import { StartupResetService } from './services/startup_reset';
import { Mutex } from './utils/mutex';
import { GamemodeConfig } from './types';
import { deployCommands } from './commands/deploy';
import { commands } from './commands';
import { handleExportCommand } from './commands/export';
import { MatchmakingAlgorithm } from './services/matchmaking';
import { PlayerService } from './services/players';

/** The commands that are deployed for administrators only (default_member_permissions): all of them so far. */
const ADMIN_COMMAND_NAMES: ReadonlySet<string> = new Set(
  commands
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
    queues: [
      {
        id: 'gctf_1v1',
        displayName: 'gCTF 1v1',
        mapPool: ['ctf4_old', 'ctf3', 'ctf_blanyon', 'ctf_tantum'],
        playerCount: 2,
        matchmakingAlgorithm: MatchmakingAlgorithm.RANDOM_TEAMS,
      },
      {
        id: 'gctf_2v2',
        displayName: 'gCTF 2v2',
        mapPool: ['ctf3', 'ctf4_old', 'ctf_5_limited', 'ctf_tantum', 'ctf_mine', 'ctf_planet', 'ctf_ambiance'],
        playerCount: 4,
        matchmakingAlgorithm: MatchmakingAlgorithm.FAIR_TOP_2,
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
}

export class QueueBot {
  private client: Client;
  private guild: Guild | null = null;
  private gamemodes: Map<string, Gamemode> = new Map();
  private globalMatchmakingMutex: Mutex = new Mutex();
  private readonly gamemodeConfigs: GamemodeConfig[];
  private readonly shouldDeployCommands: boolean;
  private readonly guildId: string;
  /** False for an embedded bot (see QueueBotOptions). */
  private readonly ownsProcess: boolean;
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

    this.client.on('interactionCreate', async (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      await this.handleSlashCommand(interaction);
    });

    this.client.on('error', (error) => {
      console.error('Discord client error:', error);
    });

    if (!this.ownsProcess) return;

    // Last resort: log a promise rejection that nobody handled instead of letting it take the process down.
    process.on('unhandledRejection', (reason) => {
      console.error('Unhandled promise rejection:', reason);
    });

    process.on('SIGINT', async () => {
      console.log('Received SIGINT, shutting down gracefully...');
      await this.shutdown();
    });

    process.on('SIGTERM', async () => {
      console.log('Received SIGTERM, shutting down gracefully...');
      await this.shutdown();
    });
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

      // Reset all matches and players on startup
      await StartupResetService.performStartupReset(this.guild);

      await this.initializeGamemodes();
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

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
      const { commandName, channelId } = interaction;

      // Discord only offers these commands to administrators, but a server can override that per command in its
      // integration settings. The bot does not rely on it: an admin command is for administrators, full stop.
      if (
        ADMIN_COMMAND_NAMES.has(commandName) &&
        !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
      ) {
        console.log(`Refused /${commandName} from ${interaction.user.id}: not an administrator`);
        await interaction.reply({
          content: 'You need to be an administrator to use this command.',
          ephemeral: true,
        });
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
          await interaction.reply({
            content: 'This command can only be used in a leaderboard channel.',
            ephemeral: true,
          });
          return;
        }

        if (!this.guild) {
          await interaction.reply({ content: 'Guild is not ready yet.', ephemeral: true });
          return;
        }

        await handleExportCommand(interaction, targetGamemode.getId(), this.guild);
        return;
      }

      // Not tied to a queue or gamemode: a queue ban applies to all of them.
      if (commandName === 'queue_unban') {
        const user = interaction.options.getUser('user', true);
        const cleared = await PlayerService.getInstance().clearQueuePenalties(user.id);
        console.log(
          `/queue_unban by ${interaction.user.id} for ${user.id}: ${cleared ? 'cleared' : 'nothing to clear'}`,
        );
        await interaction.reply({
          content: cleared
            ? `The queue ban of <@${user.id}> has been lifted and their missed ready-ups are forgotten.`
            : `<@${user.id}> has no queue ban and no missed ready-ups.`,
          ephemeral: true,
        });
        return;
      }

      if (
        commandName === 'queue_disable' ||
        commandName === 'queue_enable' ||
        commandName === 'queue_set_algorithm' ||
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
          await interaction.reply({
            content: 'This command can only be used in a queue channel.',
            ephemeral: true,
          });
          return;
        }

        if (commandName === 'queue_disable') {
          await targetQueue.disable();
          await interaction.reply({
            content: `Queue **${targetQueue.getDisplayName()}** has been disabled. All players have been removed.`,
            ephemeral: true,
          });
        } else if (commandName === 'queue_enable') {
          await targetQueue.enable();
          await interaction.reply({
            content: `Queue **${targetQueue.getDisplayName()}** has been enabled.`,
            ephemeral: true,
          });
        } else if (commandName === 'queue_set_algorithm') {
          const algorithmChoice = interaction.options.getString('algorithm', true);
          const algorithm = algorithmChoice as MatchmakingAlgorithm;
          const algorithmDisplayNames: Record<string, string> = {
            [MatchmakingAlgorithm.RANDOM_TEAMS]: 'Random Teams',
            [MatchmakingAlgorithm.FAIR_TEAMS]: 'Fairest',
            [MatchmakingAlgorithm.FAIR_TOP_2]: 'Fair (Top 2)',
            [MatchmakingAlgorithm.FAIR_TOP_3]: 'Fair (Top 3)',
            [MatchmakingAlgorithm.FAIR_TOP_4]: 'Fair (Top 4)',
          };
          const displayName = algorithmDisplayNames[algorithm] ?? algorithmChoice;

          await targetQueue.setAlgorithm(algorithm);
          await interaction.reply({
            content: `Queue **${targetQueue.getDisplayName()}** algorithm set to **${displayName}**.`,
            ephemeral: true,
          });
        } else if (commandName === 'queue_map_add') {
          const mapName = interaction.options.getString('map', true);
          const success = await targetQueue.addMap(mapName);
          if (success) {
            await interaction.reply({
              content: `Map **${mapName}** added to queue **${targetQueue.getDisplayName()}**.`,
              ephemeral: true,
            });
          } else {
            await interaction.reply({
              content: `Map **${mapName}** is already in the map pool for queue **${targetQueue.getDisplayName()}**.`,
              ephemeral: true,
            });
          }
        } else if (commandName === 'queue_map_remove') {
          const mapName = interaction.options.getString('map', true);
          const success = await targetQueue.removeMap(mapName);
          if (success) {
            await interaction.reply({
              content: `Map **${mapName}** removed from queue **${targetQueue.getDisplayName()}**.`,
              ephemeral: true,
            });
          } else {
            await interaction.reply({
              content: `Map **${mapName}** could not be removed **${targetQueue.getDisplayName()}**.`,
              ephemeral: true,
            });
          }
        }
      }
    } catch (error) {
      console.error('Error handling slash command:', error);
      await this.answerFailedCommand(interaction);
    }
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
  async shutdown(): Promise<void> {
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

      // Give a moment for the queue messages to be updated
      await new Promise((resolve) => setTimeout(resolve, 1000));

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
