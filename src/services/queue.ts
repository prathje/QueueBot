import {
  Client,
  Guild,
  CategoryChannel,
  TextChannel,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ButtonInteraction,
  Message,
  MessageFlags,
} from 'discord.js';
import { IQueue, IMatch, IMatchResult } from '../types';
import { PlayerService, PlayerTakenError, tournamentBlockJoinRefusal } from './players';
import { ALGORITHM_NAMES, MatchmakingService, MatchmakingAlgorithm } from './matchmaking';
import { MatchHandler, MatchEndEvent, MatchMapSelectionOptions } from './match_handler';
import { MapSelectionConfig, MapSelectionMode, resolveMapSelectionConfig } from './map_selection';
import { QueueBlock, queueBlockAutojoinRefusal, queueBlockJoinRefusal, readyMissBanNotice } from './queue_penalties';
import { Mutex } from '../utils/mutex';
import { MessageUpdater, repostIn } from '../utils/message_updater';
import { claimInteraction } from '../utils/interactions';
import { inlineMap, listed } from '../utils/text';
import { withTimeout } from '../utils/timeout';
import { shuffled } from '../utils';
import { alertAdmins } from './admin_alerts';

interface QueueConfig extends Omit<IQueue, 'players' | 'discordChannelId'> {}

/** A shutdown waits this long for matches that are being set up. */
const SETUP_WAIT_MS = 20 * 1000;

export class Queue {
  private client: Client;
  private guild: Guild;
  private category: CategoryChannel;
  private config: QueueConfig;
  private channel: TextChannel | null = null;
  private resultsChannel: TextChannel | null = null;
  private onMatchResult: ((matchResult: IMatchResult) => Promise<void>) | null = null;
  private queueMessage: Message | null = null;
  private messageUpdater: MessageUpdater | null = null;
  private playerService: PlayerService;
  private matchmakingService: MatchmakingService;
  private activeMatches: Map<string, MatchHandler> = new Map();
  private matchmakingMutex: Mutex;
  private interactionListener: ((interaction: any) => Promise<void>) | null = null;
  private disabled: boolean = false;
  /** The clicks on Join and Leave, one after the other. Held while a match is picked, not while one is being set up. */
  private readonly members = new Mutex();
  /** disable() and enable(), one after the other. */
  private readonly switching = new Mutex();
  /** The matches whose players are chosen and whose channels are being created, see checkForMatch. None rejects. */
  private readonly setups = new Set<Promise<void>>();
  /** Set first thing in shutdown(): from then on nobody joins this queue and it creates no more matches. */
  private shuttingDown: boolean = false;
  /** Per user: the LFG role updates of this queue that are running or waiting, see runRoleUpdate. */
  private roleUpdates: Map<string, Promise<void>> = new Map();
  private pingRole: string | null = null;
  /** The penalties of ended matches that are still being stored, see penalizeAfterMatch. Never rejects. */
  private pendingPenalties: Promise<void> = Promise.resolve();
  /** Per match that is being run: the place each of its players had in this queue when the match was made. */
  private placesBeforeMatch: Map<string, Map<string, number>> = new Map();
  /** Per match that ended in a ready timeout: the players who were ready, to be put back when it closes. */
  private readyPlayersToRequeue: Map<string, string[]> = new Map();
  /** The putting back of ready players that is still running, see requeueReadyPlayers. Never rejects. */
  private pendingRequeues: Promise<void> = Promise.resolve();
  /** How the matches of this queue get their map: the configured `mapSelection`, validated, with the defaults. */
  private mapSelection: MapSelectionConfig;

  constructor(
    client: Client,
    guild: Guild,
    category: CategoryChannel,
    config: QueueConfig,
    matchmakingMutex: Mutex,
    resultsChannel: TextChannel | null = null,
    onMatchResult: ((matchResult: IMatchResult) => Promise<void>) | null,
    pingRole: string | null = null,
  ) {
    this.client = client;
    this.guild = guild;
    this.category = category;
    this.config = config;
    // Throws on an invalid configuration: better no queue than one that fails with every match.
    this.mapSelection = resolveMapSelectionConfig(config.mapSelection);
    this.matchmakingMutex = matchmakingMutex;
    this.resultsChannel = resultsChannel;
    this.onMatchResult = onMatchResult || null;
    this.playerService = PlayerService.getInstance();
    this.matchmakingService = new MatchmakingService(config.gamemodeId);
    this.pingRole = pingRole;
  }

  async initialize(): Promise<void> {
    this.playerService.setQueueClosed(this.config.id, false);
    await this.ensureChannel();
    await this.setupQueueMessage();
    this.setupInteractionHandlers();

    // Register this queue to receive updates when players are removed
    this.playerService.registerQueueUpdateCallback(this.config.id, () => this.updateQueueMessage());
  }

  private async ensureChannel(): Promise<void> {
    try {
      let channel = this.guild.channels.cache.find(
        (ch) =>
          ch.name === this.config.displayName.toLowerCase().replace(/\s+/g, '-') &&
          ch.type === ChannelType.GuildText &&
          ch.parentId === this.category.id,
      ) as TextChannel;

      if (!channel) {
        channel = await this.guild.channels.create({
          name: this.config.displayName.toLowerCase().replace(/\s+/g, '-'),
          type: ChannelType.GuildText,
          parent: this.category.id,
        });
        console.log(`Created queue channel: ${this.config.displayName}`);
      }

      this.channel = channel;
    } catch (error) {
      console.error(`Error ensuring channel for queue ${this.config.id}:`, error);
      throw error;
    }
  }

  private async setupQueueMessage(): Promise<void> {
    if (!this.channel) return;

    try {
      const messages = await this.channel.messages.fetch({ limit: 10 });
      const existingMessage = messages.find((message) => this.isQueueMessage(message));

      if (existingMessage) {
        this.queueMessage = existingMessage;
        this.messageUpdater = this.updaterFor(existingMessage);
        await this.updateQueueMessage();
      } else {
        await this.createQueueMessage();
      }
    } catch (error) {
      console.error(`Error setting up queue message for ${this.config.id}:`, error);
    }
  }

  private isQueueMessage(message: Message): boolean {
    return (
      message.author.id === this.client.user?.id &&
      message.embeds.length > 0 &&
      (message.embeds[0].title?.includes('Queue') ?? false)
    );
  }

  private updaterFor(message: Message): MessageUpdater {
    return new MessageUpdater(message, undefined, (options) =>
      repostIn(this.channel!, options, (candidate) => this.isQueueMessage(candidate)),
    );
  }

  private async createQueueMessage(): Promise<void> {
    if (!this.channel) return;

    const embed = this.createQueueEmbed();
    const row = this.createQueueButtons();

    try {
      this.queueMessage = await this.channel.send({
        embeds: [embed],
        components: [row],
      });
      this.messageUpdater = this.updaterFor(this.queueMessage);
    } catch (error) {
      console.error(`Error creating queue message for ${this.config.id}:`, error);
    }
  }

  /** Shows the state of the queue in its message (debounced). Never throws: joins and matches do not depend on it. */
  private async updateQueueMessage(): Promise<void> {
    if (!this.messageUpdater) return;
    try {
      this.messageUpdater.update({ embeds: [this.createQueueEmbed()], components: [this.createQueueButtons()] });
    } catch (error) {
      console.error(`Error updating the message of queue ${this.config.id}:`, error);
    }
  }

  private mapPoolText(): string {
    return `**Map Pool:** ${listed(this.config.mapPool.map(inlineMap), 3500)}`;
  }

  private createQueueEmbed(): EmbedBuilder {
    const playersInQueue = this.playerService.getPlayersInQueue(this.config.id);

    const embed = new EmbedBuilder()
      .setTitle(`${this.config.displayName} Queue`)
      .setDescription(this.mapPoolText())
      .setTimestamp();

    if (this.disabled) {
      embed
        .addFields(
          { name: 'Status', value: '🚫 **Queue Disabled**', inline: true },
          {
            name: 'Algorithm',
            value:
              ALGORITHM_NAMES[this.config.matchmakingAlgorithm as MatchmakingAlgorithm] ??
              this.config.matchmakingAlgorithm,
            inline: true,
          },
        )
        .setColor(0xff6b6b); // Red color for disabled
    } else {
      embed
        .addFields(
          { name: 'Players in Queue', value: `${playersInQueue.length}/${this.config.playerCount}`, inline: true },
          {
            name: 'Algorithm',
            value:
              ALGORITHM_NAMES[this.config.matchmakingAlgorithm as MatchmakingAlgorithm] ??
              this.config.matchmakingAlgorithm,
            inline: true,
          },
        )
        .setColor(0x00ae86); // Green color for enabled
    }

    // Only a queue whose players ban or vote the map says so; a random map is what queues always had.
    if (this.mapSelection.mode !== 'random') {
      embed.addFields({
        name: 'Map Selection',
        value: this.mapSelection.mode === 'ban' ? 'Map bans' : 'Map vote',
        inline: true,
      });
    }

    return embed;
  }

  private createQueueButtons(): ActionRowBuilder<ButtonBuilder> {
    const joinButton = new ButtonBuilder()
      .setCustomId(`join_queue_${this.config.id}`)
      .setLabel('Join Queue')
      .setStyle(ButtonStyle.Success)
      .setDisabled(this.disabled);

    const leaveButton = new ButtonBuilder()
      .setCustomId(`leave_queue_${this.config.id}`)
      .setLabel('Leave Queue')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(this.disabled);

    const refreshButton = new ButtonBuilder()
      .setCustomId(`refresh_queue_${this.config.id}`)
      .setLabel('🔄 Refresh')
      .setStyle(ButtonStyle.Secondary);

    const pingRoleAddButton = new ButtonBuilder()
      .setCustomId(`ping_role_add_${this.config.id}`)
      .setLabel('🔥 Enable LFG')
      .setStyle(ButtonStyle.Secondary);

    const pingRoleRemoveButton = new ButtonBuilder()
      .setCustomId(`ping_role_remove_${this.config.id}`)
      .setLabel('😴 Disable LFG')
      .setStyle(ButtonStyle.Secondary);

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(joinButton, leaveButton);
    // Without a ping role there is nothing the LFG buttons could give or take.
    if (this.pingRole) {
      row.addComponents(pingRoleAddButton, pingRoleRemoveButton);
    }
    /* row.addComponents(refreshButton); */
    return row;
  }

  private setupInteractionHandlers(): void {
    this.interactionListener = async (interaction) => {
      if (!interaction.isButton()) return;

      const { customId } = interaction;

      // Map customId → handler. Match BEFORE acking so we don't defer on buttons that aren't ours.
      let handler: (() => Promise<void>) | null = null;
      // The LFG buttons do not touch the queue: they must not wait for joins and leaves, nor hold those up.
      let isRoleUpdate = false;
      if (customId === `join_queue_${this.config.id}`) {
        handler = () => this.handleJoinQueue(interaction);
      } else if (customId === `leave_queue_${this.config.id}`) {
        handler = () => this.handleLeaveQueue(interaction);
      } else if (customId === `refresh_queue_${this.config.id}`) {
        handler = () => this.handleRefreshQueue(interaction);
      } else if (customId === `ping_role_add_${this.config.id}`) {
        handler = () => this.handlePingRoleAdd(interaction);
        isRoleUpdate = true;
      } else if (customId === `ping_role_remove_${this.config.id}`) {
        handler = () => this.handlePingRoleRemove(interaction);
        isRoleUpdate = true;
      }
      if (!handler) return;
      claimInteraction(interaction);

      // Ack within Discord's 3s window BEFORE the mutex: others may be waiting for it, and the handlers do database work before they answer. Handlers use editReply.
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      } catch (error) {
        console.error('Failed to ack interaction:', error);
        return;
      }

      try {
        if (isRoleUpdate) {
          await this.runRoleUpdate(interaction.user.id, handler);
        } else {
          await this.members.runExclusive(handler);
        }
      } catch (error) {
        // The handlers catch their own errors; this only keeps a bug in one of them from becoming an unhandled
        // rejection of the event listener.
        console.error(`Error handling interaction ${customId}:`, error);
      }
    };

    this.client.on('interactionCreate', this.interactionListener);
  }

  /**
   * Runs an LFG role handler outside the queue's mutex, so that a slow role update (Discord being slow or rate
   * limiting the role endpoint) does not keep anybody from joining or leaving. The clicks of one user still run
   * one after the other: a double click must see the role the first click has set.
   */
  private async runRoleUpdate(userId: string, handler: () => Promise<void>): Promise<void> {
    const previous = this.roleUpdates.get(userId) ?? Promise.resolve();
    const current = previous.then(handler);
    // The chain itself never rejects, so that one failed update does not fail the clicks queued behind it.
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    this.roleUpdates.set(userId, settled);
    try {
      await current;
    } finally {
      if (this.roleUpdates.get(userId) === settled) this.roleUpdates.delete(userId);
    }
  }

  private cleanupInteractionHandlers(): void {
    if (this.interactionListener) {
      this.client.removeListener('interactionCreate', this.interactionListener);
      this.interactionListener = null;
      console.log(`Cleaned up interaction listeners for queue ${this.config.displayName}`);
    }
  }

  /**
   * Answers a click that the listener has already deferred. Never throws: used for the error texts of the catch
   * blocks, and for confirmations of something that has already happened (the player is in the queue whether or not
   * the confirmation can be delivered, so what follows it must still run).
   */
  private async answer(interaction: ButtonInteraction, content: string): Promise<void> {
    try {
      await interaction.editReply({ content });
    } catch (error) {
      console.error(`Error answering a click in queue ${this.config.id}:`, error);
    }
  }

  // The button handlers below run behind the listener's deferReply (ephemeral), so they answer with editReply.
  private async handleJoinQueue(interaction: ButtonInteraction): Promise<void> {
    try {
      const { user } = interaction;

      if (this.disabled) {
        await interaction.editReply({ content: 'This queue is currently disabled.' });
        return;
      }

      const player = await this.playerService.getOrCreatePlayer(user.id, user.username);

      // Checked after the await above, and again by everything that could still create a match (checkForMatch).
      if (this.shuttingDown) {
        await interaction.editReply({ content: 'The bot is restarting. Please join again once it is back up.' });
        return;
      }

      if (this.playerService.isPlayerInMatch(user.id)) {
        const player = await this.playerService.getPlayer(user.id);
        console.log(
          `Player ${user.username} (${user.id}) tried to join queue but is in match: ${player?.currentMatch}`,
        );
        await interaction.editReply({ content: 'You are already in a match!' });
        return;
      }

      // Somebody who plays a tournament is not in a queue until the tournament is over for them.
      const tournament = this.playerService.getTournamentBlock(user.id);
      if (tournament) {
        console.log(`Player ${user.username} (${user.id}) tried to join queue ${this.config.id} during a tournament`);
        await interaction.editReply({ content: tournamentBlockJoinRefusal(tournament) });
        return;
      }

      // A penalty keeps the player out of every queue of every gamemode (the player was loaded above).
      const block = this.playerService.getQueueBlock(user.id);
      if (block) {
        console.log(`Player ${user.username} (${user.id}) tried to join queue ${this.config.id} but is blocked`);
        await interaction.editReply({ content: queueBlockJoinRefusal(block) });
        return;
      }

      if (this.playerService.isPlayerInQueue(user.id, this.config.id)) {
        await interaction.editReply({ content: 'You are already in this queue!' });
        return;
      }

      try {
        await this.playerService.addPlayerToQueue(user.id, this.config.id);
      } catch (error) {
        // Loading the player takes a while: the queue may have been disabled, or another one have found them a match.
        const why = this.disabled
          ? 'This queue is currently disabled.'
          : this.playerService.isPlayerInMatch(user.id)
            ? 'You are already in a match!'
            : null;
        if (!why) throw error;
        await interaction.editReply({ content: why });
        return;
      }
      await this.answer(interaction, `You joined the ${this.config.displayName} queue!`);

      await this.updateQueueMessage();
      // Only the picking is waited for: the next click does not wait until the channels of the match are there.
      await this.pickMatch();
    } catch (error) {
      console.error('Error handling join queue:', error);
      await this.answer(interaction, 'An error occurred while joining the queue.');
    }
  }

  private async handleLeaveQueue(interaction: ButtonInteraction): Promise<void> {
    try {
      const { user } = interaction;

      if (!this.playerService.isPlayerInQueue(user.id, this.config.id)) {
        await interaction.editReply({ content: 'You are not in this queue!' });
        return;
      }

      await this.playerService.removePlayerFromQueue(user.id, this.config.id);
      await this.answer(interaction, `You left the ${this.config.displayName} queue!`);

      await this.updateQueueMessage();
    } catch (error) {
      console.error('Error handling leave queue:', error);
      await this.answer(interaction, 'An error occurred while leaving the queue.');
    }
  }

  private async handleRefreshQueue(interaction: ButtonInteraction): Promise<void> {
    try {
      await this.answer(interaction, '🔄 Refreshed!');

      await this.updateQueueMessage();
    } catch (error) {
      console.error('Error handling queue refresh:', error);
      await this.answer(interaction, 'An error occurred while refreshing the queue.');
    }
  }

  private async handlePingRoleAdd(interaction: ButtonInteraction): Promise<void> {
    try {
      if (!this.pingRole) {
        await interaction.editReply({ content: 'No role defined' });
        return;
      }

      const role = this.guild.roles.cache.find((r) => r.name === this.pingRole);

      if (!role) {
        await interaction.editReply({ content: 'Role not found!' });
        return;
      }

      const interactionUser = await this.guild.members.fetch(interaction.user.id);

      if (!interactionUser) {
        await interaction.editReply({ content: 'User not found!' });
        return;
      }

      // Check if user already has the role
      if (interactionUser.roles.cache.has(role.id)) {
        await interaction.editReply({ content: 'You already have LFG notifications enabled!' });
        return;
      }

      // Add the role first, then reply on success
      await interactionUser.roles.add(role);

      await this.answer(interaction, '🚀 Notifications Enabled!');
    } catch (error) {
      console.error('Error handling ping role add:', error);
      await this.answer(interaction, 'An error occurred while adding the LFG role.');
    }
  }

  private async handlePingRoleRemove(interaction: ButtonInteraction): Promise<void> {
    try {
      if (!this.pingRole) {
        await interaction.editReply({ content: 'No role defined' });
        return;
      }

      const role = this.guild.roles.cache.find((r) => r.name === this.pingRole);

      if (!role) {
        await interaction.editReply({ content: 'Role not found!' });
        return;
      }

      const interactionUser = await this.guild.members.fetch(interaction.user.id);

      if (!interactionUser) {
        await interaction.editReply({ content: 'User not found!' });
        return;
      }

      // Check if user doesn't have the role
      if (!interactionUser.roles.cache.has(role.id)) {
        await interaction.editReply({ content: "You don't have LFG notifications enabled!" });
        return;
      }

      // Remove the role first, then reply on success
      await interactionUser.roles.remove(role);

      await this.answer(interaction, '👀 Notifications Disabled!');
    } catch (error) {
      console.error('Error handling ping role remove:', error);
      await this.answer(interaction, 'An error occurred while removing the LFG role.');
    }
  }

  private async addSinglePlayerProgrammatically(playerId: string): Promise<boolean> {
    try {
      // The queued players have already been sent away; nobody is put back now.
      if (this.shuttingDown) {
        console.log(`Player ${playerId} tried to auto-join queue ${this.config.id} but it is shutting down`);
        return false;
      }

      // A disabled queue never produces a match, so nobody may end up waiting in it.
      if (this.disabled) {
        console.log(`Player ${playerId} tried to auto-join queue ${this.config.id} but it is disabled`);
        return false;
      }

      // Check if player is already in a match
      if (this.playerService.isPlayerInMatch(playerId)) {
        console.log(`Player ${playerId} tried to auto-join queue but is in match`);
        return false;
      }

      // A player whose tournament started while their queue match was still running is not put back.
      if (this.playerService.getTournamentBlock(playerId)) {
        console.log(`Player ${playerId} was not auto-joined into queue ${this.config.id}: they play a tournament`);
        return false;
      }

      // Check if player is already in this queue
      if (this.playerService.isPlayerInQueue(playerId, this.config.id)) {
        console.log(`Player ${playerId} is already in queue ${this.config.id}`);
        return false;
      }

      // Add player to queue
      await this.playerService.addPlayerToQueue(playerId, this.config.id);
      console.log(`Player ${playerId} programmatically joined queue ${this.config.id}`);

      return true;
    } catch (error) {
      console.error(`Error adding player ${playerId} to queue programmatically:`, error);
      return false;
    }
  }

  private async addPlayersToQueue(playerIds: string[]): Promise<{ successful: string[]; failed: string[] }> {
    const successful: string[] = [];
    const failed: string[] = [];

    // A match that is closed by the shutdown (or closes during it) must not put its players back into the queue.
    if (this.shuttingDown) {
      console.log(`Queue ${this.config.id} is shutting down: ${playerIds.length} players were not auto-joined`);
      return { successful, failed: [...playerIds] };
    }

    console.log(`Processing batch autojoin for ${playerIds.length} players in queue ${this.config.id}`);

    // A penalty of the match these players come from must be in place before anybody is put back, and the players
    // who get their old place back (ready when the others were not) get it before anybody is added behind them.
    await this.pendingPenalties;
    await this.pendingRequeues;

    // The players who are not put back because the queue is disabled (it can also get disabled part-way through).
    const refusedByDisabledQueue: string[] = [];
    // The players who are not put back because they are blocked from the queues: auto-join is no way around that.
    const refusedByBlock: Array<{ playerId: string; block: QueueBlock }> = [];

    // Add players one by one in shuffled order
    for (const playerId of playerIds) {
      if (this.disabled) {
        refusedByDisabledQueue.push(playerId);
        failed.push(playerId);
        continue;
      }

      const block = this.playerService.getQueueBlock(playerId);
      if (block) {
        refusedByBlock.push({ playerId, block });
        failed.push(playerId);
        continue;
      }

      const success = await this.addSinglePlayerProgrammatically(playerId);
      if (success) {
        successful.push(playerId);
        // we directly process the queue to avoid that players in the queue are not included despite them waiting.
        await this.updateQueueMessage();
        await this.pickMatch();
      } else {
        failed.push(playerId);
      }
    }

    // Update queue display and check for matches only once after all additions
    if (successful.length > 0) {
      console.log(
        `Successfully added ${successful.length} players to queue ${this.config.id}, ${failed.length} failed`,
      );
    }

    if (refusedByDisabledQueue.length > 0) {
      console.log(
        `Queue ${this.config.id} is disabled: ${refusedByDisabledQueue.length} players were not auto-joined ` +
          `(${refusedByDisabledQueue.join(', ')})`,
      );
      await this.notifyPlayersOfRefusedAutojoin(refusedByDisabledQueue);
    }

    if (refusedByBlock.length > 0) {
      console.log(
        `${refusedByBlock.length} players were not auto-joined into queue ${this.config.id} because they are ` +
          `blocked from the queues (${refusedByBlock.map(({ playerId }) => playerId).join(', ')})`,
      );
      await this.notifyPlayersOfBlockedAutojoin(refusedByBlock);
    }

    return { successful, failed };
  }

  /**
   * Best effort: tells players who asked to be put back into this queue that it did not happen because they are
   * blocked from the queues, and until when. Never throws.
   */
  private async notifyPlayersOfBlockedAutojoin(refused: Array<{ playerId: string; block: QueueBlock }>): Promise<void> {
    await Promise.all(
      refused.map(async ({ playerId, block }) => {
        try {
          const user = await this.client.users.fetch(playerId);
          await user.send({ content: queueBlockAutojoinRefusal(block, this.config.displayName) });
        } catch (dmError) {
          // DMs may be disabled or the user unreachable.
          console.error(
            `Could not tell player ${playerId} that the auto-join into queue ${this.config.id} was skipped:`,
            dmError instanceof Error ? dmError.message : String(dmError),
          );
        }
      }),
    );
  }

  /**
   * Puts the players who were ready when the ready timeout cancelled their match back into this queue, at the place
   * they had when the match was made: ahead of everybody who joined after them. Called when the match closes (the
   * players are released by then). It is no way around anything: nobody is put back into a queue that is disabled
   * or shutting down, and nobody who is blocked from the queues or in another match already. The players are told
   * by DM, best effort. Never rejects.
   */
  private requeueReadyPlayers(matchId: string): Promise<void> {
    const readyPlayers = this.readyPlayersToRequeue.get(matchId) ?? [];
    const places = this.placesBeforeMatch.get(matchId) ?? new Map<string, number>();
    this.readyPlayersToRequeue.delete(matchId);
    this.placesBeforeMatch.delete(matchId);
    if (readyPlayers.length === 0) return this.pendingRequeues;

    const requeue = async (): Promise<void> => {
      await this.pendingPenalties;
      if (this.shuttingDown) {
        console.log(`Queue ${this.config.id} is shutting down: the ready players of match ${matchId} are not put back`);
        return;
      }

      // Who waited longest goes first; a player without a known place goes to the end like a new join.
      const inOrder = [...readyPlayers].sort(
        (a, b) => (places.get(a) ?? Number.MAX_SAFE_INTEGER) - (places.get(b) ?? Number.MAX_SAFE_INTEGER),
      );
      const requeued: string[] = [];
      const refusedByDisabledQueue: string[] = [];
      const refusedByBlock: Array<{ playerId: string; block: QueueBlock }> = [];
      for (const playerId of inOrder) {
        try {
          if (this.shuttingDown) break;
          if (this.disabled) {
            refusedByDisabledQueue.push(playerId);
            continue;
          }
          const block = this.playerService.getQueueBlock(playerId);
          if (block) {
            refusedByBlock.push({ playerId, block });
            continue;
          }
          if (
            this.playerService.isPlayerInMatch(playerId) ||
            this.playerService.isPlayerInQueue(playerId, this.config.id) ||
            this.playerService.getTournamentBlock(playerId)
          ) {
            continue;
          }
          await this.playerService.addPlayerToQueue(playerId, this.config.id, places.get(playerId));
          requeued.push(playerId);
          await this.updateQueueMessage();
          await this.pickMatch();
        } catch (error) {
          console.error(`Error putting player ${playerId} back into queue ${this.config.id}:`, error);
        }
      }

      console.log(
        `Match ${matchId} timed out in the ready-up: put ${requeued.length} of its ${readyPlayers.length} ready ` +
          `players back into queue ${this.config.id}`,
      );
      await this.notifyPlayers(
        requeued,
        `Your match was cancelled because not everyone readied up in time. You were ready, so you are back in ` +
          `the **${this.config.displayName}** queue, at the place you had.`,
        'they are back in the queue',
      );
      if (refusedByDisabledQueue.length > 0) await this.notifyPlayersOfRefusedAutojoin(refusedByDisabledQueue);
      if (refusedByBlock.length > 0) await this.notifyPlayersOfBlockedAutojoin(refusedByBlock);
    };
    this.pendingRequeues = this.pendingRequeues.then(requeue).catch((error) => {
      console.error(`Error putting the ready players of match ${matchId} back into queue ${this.config.id}:`, error);
    });
    return this.pendingRequeues;
  }

  /** Best effort: sends every given player the same DM. Never throws. */
  private async notifyPlayers(playerIds: string[], content: string, what: string): Promise<void> {
    await Promise.all(
      playerIds.map(async (playerId) => {
        try {
          const user = await this.client.users.fetch(playerId);
          await user.send({ content });
        } catch (dmError) {
          // DMs may be disabled or the user unreachable.
          console.error(
            `Could not tell player ${playerId} of queue ${this.config.id} that ${what}:`,
            dmError instanceof Error ? dmError.message : String(dmError),
          );
        }
      }),
    );
  }

  /**
   * The queue penalties that follow from how a match of this queue ended (called through onMatchEnd, while the
   * players are still held in the match):
   * - ready timeout: the players who had not readied up are banned from all queues (PlayerService.penalizeReadyMiss);
   *   those who were ready get nothing.
   * - cancel vote and vote timeout: every player of the match gets a short cooldown before they can queue again
   *   (PlayerService.applyCancelCooldown), which also keeps the auto-join of that match from putting them back.
   * A match that was force-cancelled (admin, shutdown, failed setup) and a completed match carry no penalty.
   *
   * This lives here and not in MatchHandler on purpose: a match that is run by something else than a queue (a
   * tournament) has no queue penalties. Never rejects; the returned promise is also what the auto-join waits for.
   */
  private penalizeAfterMatch(match: IMatch, event: MatchEndEvent): Promise<void> {
    const endedAt = Date.now();
    if (event.reason === 'ready_timeout' && match.tournamentId == null && match.encounterId == null) {
      // Those who were ready did nothing wrong: they go back into the queue when the match closes.
      const notReady = new Set(event.notReadyPlayers ?? []);
      this.readyPlayersToRequeue.set(
        match.id,
        match.players.filter((playerId) => !notReady.has(playerId)),
      );
    }
    const apply = async (): Promise<void> => {
      // Belt and braces: a queue never runs a tournament match.
      if (match.tournamentId != null || match.encounterId != null) return;

      if (event.reason === 'ready_timeout') {
        for (const playerId of event.notReadyPlayers ?? []) {
          try {
            const block = await this.playerService.penalizeReadyMiss(playerId, endedAt);
            console.log(
              `Player ${playerId} did not ready up for match ${match.id}: ` +
                `banned from the queues until ${block ? block.until.toISOString() : 'n/a (unknown player)'}`,
            );
            // Only the ban this miss brought: a longer block of another kind that stays in place is not announced.
            if (block && block.reason === 'ready_miss') void this.notifyPlayerOfReadyMissBan(playerId, block, endedAt);
          } catch (error) {
            console.error(`Error penalizing player ${playerId} for missing the ready-up of match ${match.id}:`, error);
          }
        }
      } else if (event.reason === 'cancel_vote' || event.reason === 'vote_timeout') {
        for (const playerId of match.players) {
          try {
            await this.playerService.applyCancelCooldown(playerId, endedAt);
          } catch (error) {
            console.error(`Error applying the cancel cooldown of match ${match.id} to player ${playerId}:`, error);
          }
        }
        console.log(`Match ${match.id} was cancelled (${event.reason}): its players are on a queue cooldown`);
      }
    };
    this.pendingPenalties = this.pendingPenalties.then(apply).catch((error) => {
      console.error(`Error applying the queue penalties of match ${match.id}:`, error);
    });
    return this.pendingPenalties;
  }

  /**
   * Best effort: tells a player by DM that the ready-up ban was applied, for how long and when it ends. Not awaited
   * by the penalties (a slow DM must not hold up the next match) and never throws. The one-minute cooldown after a
   * cancelled match is not announced: the players have just seen the match being cancelled.
   */
  private async notifyPlayerOfReadyMissBan(playerId: string, block: QueueBlock, appliedAt: number): Promise<void> {
    try {
      const user = await this.client.users.fetch(playerId);
      await user.send({ content: readyMissBanNotice(block, appliedAt) });
    } catch (dmError) {
      // DMs may be disabled or the user unreachable.
      console.error(
        `Could not tell player ${playerId} about their ready-up ban:`,
        dmError instanceof Error ? dmError.message : String(dmError),
      );
    }
  }

  /**
   * Best effort: tells players who asked to be put back into this queue that it did not happen because the queue is
   * disabled - their match channel, where they clicked auto-join, is already gone. Never throws.
   */
  private async notifyPlayersOfRefusedAutojoin(playerIds: string[]): Promise<void> {
    const message =
      `The **${this.config.displayName}** queue is currently disabled, so you were not put back into it ` +
      `automatically. Please join again once it is enabled.`;

    await Promise.all(
      playerIds.map(async (playerId) => {
        try {
          const user = await this.client.users.fetch(playerId);
          await user.send({ content: message });
        } catch (dmError) {
          // DMs may be disabled or the user unreachable.
          console.error(
            `Could not tell player ${playerId} that the auto-join into queue ${this.config.id} was refused:`,
            dmError instanceof Error ? dmError.message : String(dmError),
          );
        }
      }),
    );
  }

  /** Makes a match if enough players wait, and resolves when it is set up (or there is none). Never rejects. */
  async checkForMatch(): Promise<void> {
    const setup = await this.pickMatch();
    if (setup) await setup.done;
  }

  /**
   * Makes a match if enough players wait. Resolves as soon as its players are chosen; `done` when its channels are there
   * as well (or it was rolled back).
   *
   * A player is never put into two matches, whatever queues they wait in: choosing the players and marking them as being
   * in the match (which also takes them out of all their queues) happens under the one mutex that all queues share, and
   * nobody who is marked is chosen. Setting the match up takes several requests to Discord and needs no lock: its players
   * are taken already, and nobody else is touched by it.
   */
  private async pickMatch(): Promise<{ done: Promise<void> } | null> {
    for (;;) {
      // Don't process matches if the queue is disabled or shutting down
      if (this.disabled || this.shuttingDown) return null;
      try {
        const picked = await this.matchmakingMutex.runExclusive(() => this.pickPlayers());
        if (picked === null) return null;
        // Without the player who was taken the rest may still be enough for a match. This ends: who was taken is not
        // chosen again.
        if (picked !== 'again') return { done: picked.done };
      } catch (error) {
        console.error('Error checking for match:', error);
        return null;
      }
    }
  }

  /** Under the matchmaking mutex. 'again': a match was dropped because one of its players was taken meanwhile. */
  private async pickPlayers(): Promise<{ done: Promise<void> } | 'again' | null> {
    // The shutdown may have started while this call was waiting for the mutex.
    if (this.shuttingDown || this.disabled) return null;

    const queueData: IQueue = {
      ...this.config,
      players: this.playerService.getPlayersInQueue(this.config.id).filter((id) => !this.isTakenElsewhere(id)),
      discordChannelId: this.channel?.id,
      disabled: this.disabled,
      mapSelection: this.mapSelection,
    };

    const match = await this.matchmakingService.processQueue(queueData);
    if (!match) return null;

    // Choosing the players took a while (ratings, recent maps). Whoever was taken by a tournament or another
    // match in the meantime, or has left, cannot play this one; nobody has been touched yet, so the others simply stay where
    // they are in the queue.
    if (
      match.players.some((id) => this.isTakenElsewhere(id) || !this.playerService.isPlayerInQueue(id, this.config.id))
    ) {
      console.log(`Match ${match.id} dropped: one of its players was taken while it was being put together`);
      return 'again';
    }
    console.log(`Match created: ${match.id}`);

    // Everything from marking the players up to a fully set up match is undone together: if any step fails,
    // nobody stays marked as being in a match that has no handler.
    try {
      // Remembered for the players who get their place back if the others do not ready up.
      const places = new Map<string, number>();
      for (const playerId of match.players) {
        const place = this.playerService.getQueuePlace(playerId, this.config.id);
        if (place !== null) places.set(playerId, place);
      }
      this.placesBeforeMatch.set(match.id, places);
      const allPlaces = await this.queuePlacesOf(match.players);

      // The players leave all their queues (which get notified) and are marked as being in this match.
      try {
        await this.playerService.onPlayersFoundMatch(match.players, match.id);
      } catch (error) {
        if (!(error instanceof PlayerTakenError)) throw error;
        // Another match was faster: that one stands, and the others wait on.
        console.error(`MATCH DROPPED in queue ${this.config.id}: ${error.message}`);
        await this.putBackInQueues(match, allPlaces);
        return 'again';
      }
      // Marking takes a while too: a tournament that starts right now wins, and the others wait on.
      if (match.players.some((id) => this.playerService.getTournamentBlock(id) !== null)) {
        console.log(`Match ${match.id} dropped: a tournament started with one of its players`);
        await this.putBackInQueues(match, allPlaces);
        return 'again';
      }
    } catch (error) {
      return { done: this.trackSetup(this.rollbackFailedMatch(null, match, error)) };
    }
    return { done: this.trackSetup(this.setUpMatch(match)) };
  }

  /** The shutdown waits for it. */
  private trackSetup(work: Promise<void>): Promise<void> {
    const done: Promise<void> = work.finally(() => this.setups.delete(done));
    this.setups.add(done);
    return done;
  }

  /** Creates the channels of a match whose players are chosen and marked. Never rejects: a failure is rolled back. */
  private async setUpMatch(match: IMatch): Promise<void> {
    let matchHandler: MatchHandler | null = null;
    try {
      const mapSelection = await this.mapSelectionFor(match);

      matchHandler = new MatchHandler({
        client: this.client,
        guild: this.guild,
        category: this.category,
        match,
        resultsChannel: this.resultsChannel,
        onPlayersJoinQueue: async (playerIds: string[], queueId: string) => {
          // Callback to handle players joining queue (for autojoin)
          if (queueId === this.config.id) {
            const shuffledPlayerIds = shuffled(playerIds);
            const result = await this.addPlayersToQueue(shuffledPlayerIds);
            // Return true if any succeeded
            return result.successful.length > 0;
          }
          return false;
        },
        onMatchClose: (matchId: string) => {
          // Callback to handle match cleanup
          this.removeMatch(matchId);
          // Not awaited by the handler; the auto-join that follows waits for it (see addPlayersToQueue).
          void this.requeueReadyPlayers(matchId);
        },
        onMatchResult: this.onMatchResult,
        onMatchEnd: (event: MatchEndEvent) => this.penalizeAfterMatch(match, event),
        options: { mapSelection },
      });
      // The match gets saved in the db and its channels are created in here.
      await matchHandler.initialize();
      this.activeMatches.set(match.id, matchHandler);
      void this.updateQueueMessage();
    } catch (error) {
      await this.rollbackFailedMatch(matchHandler, match, error);
    }
  }

  /** Playing a tournament or in another match: not somebody to make a match with, whatever the queue says. */
  private isTakenElsewhere(playerId: string): boolean {
    return this.playerService.getTournamentBlock(playerId) !== null || this.playerService.isPlayerInMatch(playerId);
  }

  /** The place of each player in every queue they wait in. */
  private async queuePlacesOf(playerIds: readonly string[]): Promise<Map<string, Map<string, number>>> {
    const all = new Map<string, Map<string, number>>();
    for (const playerId of playerIds) {
      const places = new Map<string, number>();
      for (const queueId of (await this.playerService.getPlayer(playerId))?.currentQueues ?? []) {
        const place = this.playerService.getQueuePlace(playerId, queueId);
        if (place !== null) places.set(queueId, place);
      }
      all.set(playerId, places);
    }
    return all;
  }

  /**
   * Undoes the marking of a match that is dropped before it was set up: its players are free again, and who does not
   * play a tournament or another match gets their places in the queues back. Never throws.
   */
  private async putBackInQueues(match: IMatch, places: Map<string, Map<string, number>>): Promise<void> {
    this.placesBeforeMatch.delete(match.id);
    for (const playerId of match.players) {
      try {
        await this.playerService.clearPlayerMatch(playerId, match.id);
      } catch (error) {
        console.error(`Error releasing player ${playerId} from the dropped match ${match.id}:`, error);
        this.playerService.forgetPlayerMatch(playerId, match.id);
      }
      if (this.isTakenElsewhere(playerId)) continue;
      for (const [queueId, place] of places.get(playerId) ?? []) {
        try {
          await this.playerService.addPlayerToQueue(playerId, queueId, place);
        } catch (error) {
          console.error(`Error putting player ${playerId} back into queue ${queueId}:`, error);
        }
      }
    }
    await this.updateQueueMessage();
  }

  /**
   * Undoes a match that could not be set up (e.g. Discord refused to create a channel, or the players could not all
   * be marked as being in the match), so that its players are not locked in a match that does not exist until the
   * next restart. `matchHandler` is null when the failure happened before a handler existed.
   *
   * forceCancel does the work for the handler: it deletes whatever channels the handler managed to create, removes
   * its interaction listener and marks the Match document as cancelled/closed. Every player of the would-be match
   * is then released (only if still marked for this very match) and told by DM to rejoin.
   *
   * The players are NOT put back into the queue: they were already removed from all their queues, and a failure
   * that persists (such as Discord's limit of 50 channels per category) would just repeat in a loop.
   */
  private async rollbackFailedMatch(matchHandler: MatchHandler | null, match: IMatch, error: unknown): Promise<void> {
    console.error(
      `MATCH CREATION FAILED: could not set up match ${match.id} in queue ${this.config.id}, rolling it back. ` +
        `Its ${match.players.length} players (${match.players.join(', ')}) are removed from their queues and ` +
        `have to rejoin:`,
      error,
    );
    alertAdmins(
      `MATCH CREATION FAILED: a match in the ${this.config.displayName} queue could not be set up. Its ` +
        `${match.players.length} players were removed from the queue and have to rejoin.`,
      error,
    );

    if (matchHandler) {
      try {
        await matchHandler.forceCancel('The match could not be set up');
      } catch (cancelError) {
        console.error(`Error cancelling match ${match.id} during rollback:`, cancelError);
      }
    }

    // Belt and braces: whatever happened above, nobody may stay locked in this match.
    for (const playerId of match.players) {
      try {
        await this.playerService.clearPlayerMatch(playerId, match.id);
      } catch (clearError) {
        console.error(`Error releasing player ${playerId} from match ${match.id}:`, clearError);
        // The match does not exist whatever the database says: do not keep the player locked in it.
        this.playerService.forgetPlayerMatch(playerId, match.id);
      }
    }

    this.activeMatches.delete(match.id);
    this.placesBeforeMatch.delete(match.id);
    this.readyPlayersToRequeue.delete(match.id);

    try {
      await this.notifyPlayersOfFailedMatch(match);
      await this.updateQueueMessage();
    } catch (notifyError) {
      console.error(`Error finishing the rollback of match ${match.id}:`, notifyError);
    }
  }

  /** Best effort: tells every player of a match that could not be created to rejoin. Never throws. */
  private async notifyPlayersOfFailedMatch(match: IMatch): Promise<void> {
    const message =
      `Sorry, your match in the **${this.config.displayName}** queue could not be created. ` +
      `You have been removed from the queue — please rejoin to get a new match.`;

    await Promise.all(
      match.players.map(async (playerId) => {
        try {
          // Setup can fail before a player was taken out of the queue; they are still waiting and need no DM.
          if (this.playerService.isPlayerInQueue(playerId, this.config.id)) return;

          const user = await this.client.users.fetch(playerId);
          await user.send({ content: message });
        } catch (dmError) {
          // DMs may be disabled or the user unreachable.
          console.error(
            `Could not tell player ${playerId} that match ${match.id} failed:`,
            dmError instanceof Error ? dmError.message : String(dmError),
          );
        }
      }),
    );
  }

  getActiveMatches(): MatchHandler[] {
    return Array.from(this.activeMatches.values());
  }

  removeMatch(matchId: string): void {
    this.activeMatches.delete(matchId);
  }

  getId(): string {
    return this.config.id;
  }

  getDisplayName(): string {
    return this.config.displayName;
  }

  getChannel(): TextChannel | null {
    return this.channel;
  }

  disable(): Promise<void> {
    return this.switching.runExclusive(() => this.close());
  }

  private async close(): Promise<void> {
    console.log(`Disabling queue: ${this.config.displayName}`);
    this.disabled = true;
    // From this moment on nobody gets in, not even a join that has passed its checks and waits for the database; so
    // whoever is in the queue now is everybody who has to be taken out.
    this.playerService.setQueueClosed(this.config.id, true);

    // Remove all players from the queue
    const playersInQueue = this.playerService.getPlayersInQueue(this.config.id);
    for (const playerId of playersInQueue) {
      await this.playerService.removePlayerFromQueue(playerId, this.config.id);
    }

    // Update the queue message to show disabled state
    await this.updateQueueMessage();
    console.log(`Queue ${this.config.displayName} disabled, removed ${playersInQueue.length} players`);
  }

  async enable(): Promise<void> {
    await this.switching.runExclusive(async () => {
      console.log(`Enabling queue: ${this.config.displayName}`);
      this.disabled = false;
      this.playerService.setQueueClosed(this.config.id, false);

      // Update the queue message to show enabled state
      await this.updateQueueMessage();
      console.log(`Queue ${this.config.displayName} enabled`);
      // Whoever could not be taken out when it was disabled may be enough for a match.
      await this.pickMatch();
    });
  }

  isDisabled(): boolean {
    return this.disabled;
  }

  async setAlgorithm(algorithm: MatchmakingAlgorithm): Promise<void> {
    console.log(`Setting algorithm for queue ${this.config.displayName} to: ${algorithm}`);
    this.config.matchmakingAlgorithm = algorithm;
    // Update the queue message to reflect the new algorithm
    await this.updateQueueMessage();
    console.log(`Queue ${this.config.displayName} algorithm updated to ${algorithm}`);
  }

  getMapSelectionMode(): MapSelectionMode {
    return this.mapSelection.mode;
  }

  /**
   * Changes how the next matches of this queue get their map. Like setAlgorithm it is not stored anywhere: after a
   * restart the queue is back on its configured mode. Matches that are already running keep theirs.
   */
  async setMapSelectionMode(mode: MapSelectionMode): Promise<void> {
    console.log(`Setting map selection for queue ${this.config.displayName} to: ${mode}`);
    this.mapSelection = resolveMapSelectionConfig({ ...this.mapSelection, mode });
    // Update the queue message to reflect the new mode
    await this.updateQueueMessage();
    console.log(`Queue ${this.config.displayName} map selection updated to ${mode}`);
  }

  /**
   * The map selection options of one match: the queue's configuration as it is right now (a later change of the
   * mode must not reach a running match), plus the lower rated team if the first ban depends on it.
   */
  private async mapSelectionFor(match: IMatch): Promise<MatchMapSelectionOptions> {
    const selection: MatchMapSelectionOptions = { ...this.mapSelection };
    if (selection.mode === 'ban' && selection.firstBan === 'lowerRated' && !match.map) {
      try {
        selection.lowerRatedTeam = await this.matchmakingService.lowerRatedTeam(match.teams);
      } catch (error) {
        console.error(`Error finding the lower rated team of match ${match.id}:`, error);
      }
    }
    return selection;
  }

  async addMap(mapName: string): Promise<boolean> {
    if (this.config.mapPool.includes(mapName)) {
      console.log(`Map ${mapName} already exists in queue ${this.config.displayName}`);
      return false;
    }
    console.log(`Adding map ${mapName} to queue ${this.config.displayName}`);
    this.config.mapPool.push(mapName);
    await this.updateQueueMessage();
    console.log(`Map ${mapName} added to queue ${this.config.displayName}`);
    return true;
  }

  async removeMap(mapName: string): Promise<boolean> {
    const index = this.config.mapPool.indexOf(mapName);
    if (index === -1) {
      console.log(`Map ${mapName} not found in queue ${this.config.displayName}`);
      return false;
    }
    if (this.config.mapPool.length <= 1) {
      console.log(`Cannot remove map ${mapName} from queue ${this.config.displayName} - at least one map is required`);
      return false;
    }
    console.log(`Removing map ${mapName} from queue ${this.config.displayName}`);
    this.config.mapPool.splice(index, 1);
    await this.updateQueueMessage();
    console.log(`Map ${mapName} removed from queue ${this.config.displayName}`);
    return true;
  }

  async shutdown(): Promise<void> {
    try {
      // First of all: from here on no click joins the queue, no auto-join puts anyone back and no match is created.
      // Otherwise a match could be created while the steps below wait for Discord, and outlive the bot.
      this.shuttingDown = true;

      console.log(`Shutting down queue: ${this.config.displayName}`);

      // Remove and notify any queued players first — startup_reset will wipe
      // them on next boot, but doing it here gives them an explicit DM
      // so they know to re-join once the bot is back.
      await this.removeAndNotifyQueuedPlayers();

      // Unregister from player service updates
      this.playerService.unregisterQueueUpdateCallback(this.config.id);

      // Clean up event listeners
      this.cleanupInteractionHandlers();

      // Clean up message updater
      if (this.messageUpdater) {
        const updater = this.messageUpdater;
        this.messageUpdater = null;
        updater.destroy();
        // An edit that is under way must not come after the last one below; the message may have been posted anew.
        await updater.settled();
        this.queueMessage = updater.getMessage();
      }

      // Cancel all active matches in this queue
      await this.cancelActiveMatches();

      // A join that was already past its checks when the shutdown started may have added its player meanwhile.
      await this.removeAndNotifyQueuedPlayers();

      if (this.queueMessage) {
        const shutdownEmbed = new EmbedBuilder()
          .setTitle(`${this.config.displayName} Queue`)
          .setDescription(this.mapPoolText())
          .addFields(
            { name: 'Status', value: '💤 Queue is currently sleeping', inline: true },
            { name: 'Info', value: 'Bot is restarting or shutting down', inline: true },
          )
          .setColor(0xff6b6b)
          .setTimestamp();

        // Create disabled buttons
        const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId('disabled_join')
            .setLabel('Join Queue')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true),
          new ButtonBuilder()
            .setCustomId('disabled_leave')
            .setLabel('Leave Queue')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true),
        );

        await this.queueMessage.edit({
          embeds: [shutdownEmbed],
          components: [disabledRow],
        });

        console.log(`Queue ${this.config.displayName} marked as sleeping`);
      }
    } catch (error) {
      console.error(`Error shutting down queue ${this.config.displayName}:`, error);
    }
  }

  /**
   * Takes everybody out of the queue and then tells them by DM. The players are removed before the (slow) DMs so
   * that the queue is empty for whatever still happens during the shutdown.
   */
  private async removeAndNotifyQueuedPlayers(): Promise<void> {
    const playersInQueue = this.playerService.getPlayersInQueue(this.config.id);
    if (playersInQueue.length === 0) return;

    for (const playerId of playersInQueue) {
      try {
        await this.playerService.removePlayerFromQueue(playerId, this.config.id);
      } catch (error) {
        console.error(`Error removing player ${playerId} from queue ${this.config.id}:`, error);
      }
    }

    const message =
      `The bot is restarting — you've been removed from the **${this.config.displayName}** queue. ` +
      `Please re-join once it's back up.`;

    for (const playerId of playersInQueue) {
      try {
        const user = await this.client.users.fetch(playerId);
        await user.send({ content: message });
      } catch (error) {
        // DMs may be disabled or the user unreachable — log and move on so
        // shutdown can still proceed for the rest of the queue.
        console.error(`Error DMing player ${playerId} about ${this.config.displayName} restart:`, error);
      }
    }
  }

  /**
   * Cancels the matches of this queue until none is left: a match that was being set up when the shutdown started
   * only shows up in activeMatches once its setup is through, so matchmaking and setups are waited for before every look
   * (not forever: what a setup leaves behind is cleaned up by the next start).
   */
  private async cancelActiveMatches(): Promise<void> {
    try {
      let cancelled = 0;
      for (;;) {
        // Nobody is chosen any more once this is through; the setups that are under way are.
        await this.matchmakingMutex.runExclusive(async () => {});
        try {
          await withTimeout(Promise.all(this.setups), SETUP_WAIT_MS, 'setting up the last matches');
        } catch (error) {
          console.error(`Queue ${this.config.displayName} shuts down while a match is still being set up:`, error);
          this.setups.clear();
        }

        const matchHandlers = Array.from(this.activeMatches.values());
        if (matchHandlers.length === 0) break;

        console.log(`Cancelling ${matchHandlers.length} active matches in queue ${this.config.displayName}`);

        for (const matchHandler of matchHandlers) {
          try {
            await matchHandler.forceCancel('Queue shutdown - bot is restarting');
            cancelled++;
          } catch (error) {
            console.error(`Error cancelling match ${matchHandler.getId()}:`, error);
          }
          // Also after a failure: every match is tried once, the loop must come to an end.
          this.removeMatch(matchHandler.getId());
        }
      }

      if (cancelled > 0) {
        console.log(`Cancelled all active matches in queue ${this.config.displayName}`);
      }
    } catch (error) {
      console.error(`Error cancelling active matches in queue ${this.config.displayName}:`, error);
    }
  }
}
