/**
 * What the tournaments of all gamemodes share: ONE listener for every tournament button, the tick timer, and the
 * routing of the tournament slash commands to the TournamentService of the gamemode they are about.
 *
 * Buttons carry `t:<tournamentId>:<action>[:<arg>]`. The tournament id is the only thing a click is routed by
 * (not the channel it came from, not the message it sits on), and everything is checked again on the server side:
 * the tournament exists and is active, its phase allows the action, the user may do it.
 */
import {
  ButtonInteraction,
  CategoryChannel,
  ChatInputCommandInteraction,
  Client,
  Guild,
  GuildMember,
  Interaction,
  MessageFlags,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  StringSelectMenuInteraction,
  TextChannel,
  UserSelectMenuInteraction,
  VoiceState,
} from 'discord.js';
import { alertAdmins } from '../../services/admin_alerts';
import type { GamemodeConfig } from '../../types';
import { inlineName, plainName } from '../format';
import type { TournamentStore } from '../storage/types';
import type { TournamentPorts } from './ports';
import type { TournamentImageRenderer } from './images';
import { BUTTON_PREFIX } from './ids';
import { closesAt, graceMinutesOf } from './meta';
import { settingsOf, sizeText, TEXT } from './render';
import type { CouncilInteraction } from './council';
import { ButtonReply, Clock, SIM_ACTIONS, systemClock, TournamentService } from './service';
import { DEFAULT_SIMS } from './sims';
import { DEFAULT_TIMEZONE, discordTime, discordTimeWithRelative, parseLocalDateTime } from './time';
import { withTimeout } from '../../utils/timeout';
import { clickTime } from '../../utils';
import { claimInteraction } from '../../utils/interactions';
import { plural, safeCut } from '../../utils/text';

/** How often the due transitions are looked for. Deadlines are stored; the timer only decides how late they fire. */
export const TICK_INTERVAL_MS = 30 * 1000;
/**
 * How often the tick runs while no gamemode has an active tournament: there are no deadlines then, only the
 * permanent channels to look after (a deleted one is recreated, the council voice channel follows the text one).
 * The same while the only tournaments are days away and nothing happens (TournamentService.wantsFrequentTicks).
 * Creating or changing a tournament puts the timer back on TICK_INTERVAL_MS.
 */
export const IDLE_TICK_INTERVAL_MS = 5 * 60 * 1000;

export interface TournamentManagerOptions {
  client: Client;
  guild: Guild;
  store: TournamentStore;
  clock?: Clock;
  tickIntervalMs?: number;
  /** The interval while no tournament is active, see IDLE_TICK_INTERVAL_MS. */
  idleTickIntervalMs?: number;
  /** Draws the pictures of the status messages. Default: node-canvas, where it is installed. */
  images?: TournamentImageRenderer;
  /** See TournamentServiceOptions.testPlayers. */
  testPlayers?: boolean;
}

/** The shutdown waits this long for clicks and commands that are being worked on. */
export const SHUTDOWN_WAIT_MS = 10 * 1000;

export interface TournamentGamemode {
  config: GamemodeConfig;
  category: CategoryChannel;
  lfgChannel: TextChannel | null;
  /** What running a tournament of this gamemode needs from the rest of the bot, see ports.ts. */
  ports: TournamentPorts;
}

/** A gamemode with `tournament.enabled` off: nothing is done for it, but who asks is told so. */
export interface GamemodeWithoutTournaments {
  config: GamemodeConfig;
  categoryId: string;
}

/** Whether a gamemode has tournaments: only when its config says so. */
export const hasTournaments = ({ tournament }: GamemodeConfig): boolean => tournament?.enabled === true;

export interface ParsedButtonId {
  tournamentId: string;
  action: string;
  arg: string | undefined;
}

const TOURNAMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTION = /^[a-z][a-z0-9_]{0,31}$/;

/** Whether a custom id is meant for the tournament layer at all (whatever follows the prefix). */
export const isTournamentButton = (customId: unknown): customId is string =>
  typeof customId === 'string' && customId.startsWith(`${BUTTON_PREFIX}:`);

/** `t:<tournamentId>:<action>[:<arg>]` taken apart; null for anything that does not have exactly that shape. */
export function parseButtonId(customId: string): ParsedButtonId | null {
  if (!isTournamentButton(customId) || customId.length > 100) return null;
  const [, tournamentId, action, ...rest] = customId.split(':');
  if (!tournamentId || !action || !TOURNAMENT_ID.test(tournamentId) || !ACTION.test(action)) return null;
  return { tournamentId, action, arg: rest.length > 0 ? rest.join(':') : undefined };
}

/** Buttons, menus and forms: what the tournament layer handles, going by the prefix of the custom id. */
export const isTournamentComponent = (
  interaction: Interaction,
): interaction is
  | ButtonInteraction
  | StringSelectMenuInteraction
  | UserSelectMenuInteraction
  | ModalSubmitInteraction =>
  interaction.isButton() ||
  interaction.isStringSelectMenu() ||
  interaction.isUserSelectMenu() ||
  interaction.isModalSubmit();

export class TournamentManager {
  private readonly client: Client;
  private readonly guild: Guild;
  private readonly store: TournamentStore;
  private readonly clock: Clock;
  private readonly tickIntervalMs: number;
  private readonly idleTickIntervalMs: number;
  /** True from initialize() to shutdown(): the timer is only armed in between. */
  private running = false;
  /** Whether the armed timer is the short one (a tournament is active). */
  private timerIsFast = false;
  private readonly services = new Map<string, TournamentService>();
  private off: readonly GamemodeWithoutTournaments[] = [];
  private listener: ((interaction: Interaction) => Promise<void>) | null = null;
  private voiceListener: ((before: VoiceState, after: VoiceState) => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** The tick that is running, so that a slow one is not overtaken by the next. */
  private ticking: Promise<void> | null = null;
  private readonly images: TournamentImageRenderer | undefined;
  private readonly testPlayers: boolean;
  /** Clicks and commands that are being worked on. */
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(options: TournamentManagerOptions) {
    this.client = options.client;
    this.guild = options.guild;
    this.store = options.store;
    this.clock = options.clock ?? systemClock;
    this.images = options.images;
    this.testPlayers = options.testPlayers === true;
    this.tickIntervalMs = options.tickIntervalMs ?? TICK_INTERVAL_MS;
    this.idleTickIntervalMs = Math.max(this.tickIntervalMs, options.idleTickIntervalMs ?? IDLE_TICK_INTERVAL_MS);
  }

  /**
   * Brings the tournament layer up: the permanent channels of every gamemode that has tournaments, then one tick right away (which
   * loads the stored tournaments, re-attaches to their status messages and does what became due while the bot was
   * down), then the listener and the timer. A gamemode whose channels cannot be set up is left out and reported.
   * `off`: the gamemodes without tournaments. Whatever is left of earlier ones (channels, stored tournaments) is not
   * touched.
   */
  async initialize(gamemodes: TournamentGamemode[], off: GamemodeWithoutTournaments[] = []): Promise<void> {
    this.off = off;
    for (const { config } of off) {
      if (!config.tournament?.weekly?.enabled) continue;
      const problem = `WEEKLY TOURNAMENT OFF for gamemode ${config.id}: weekly.enabled needs tournament.enabled as well`;
      console.warn(problem);
      alertAdmins(problem);
    }
    for (const gamemode of gamemodes) {
      const service = new TournamentService({
        client: this.client,
        guild: this.guild,
        category: gamemode.category,
        gamemode: gamemode.config,
        lfgChannel: gamemode.lfgChannel,
        store: this.store,
        clock: this.clock,
        ports: gamemode.ports,
        images: this.images,
        testPlayers: this.testPlayers,
        // A tournament appeared (created, or found in the store) or was changed: back to the short interval.
        onActive: () => this.schedule(),
      });
      try {
        await service.initialize();
        this.services.set(gamemode.config.id, service);
      } catch (error) {
        console.error(`Error setting up the tournament channels of gamemode ${gamemode.config.id}:`, error);
        alertAdmins(
          `TOURNAMENTS UNAVAILABLE for gamemode ${gamemode.config.id}: its channels could not be set up`,
          error,
        );
      }
    }

    await this.tick();

    this.listener = (interaction) => this.track(this.onInteraction(interaction));
    this.client.on('interactionCreate', this.listener);
    // Who joins the lounge while their match is running is moved to it at once (the tick would do it, too).
    this.voiceListener = (before, after) => {
      const { channelId } = after;
      if (!channelId || channelId === before.channelId || after.guild.id !== this.guild.id) return;
      for (const service of this.services.values()) service.joinedVoice(after.id, channelId);
    };
    this.client.on('voiceStateUpdate', this.voiceListener);
    this.running = true;
    this.schedule();
  }

  /** Whether any gamemode has something the tick has to watch closely. */
  private needsFastTicks(): boolean {
    return [...this.services.values()].some((service) => service.wantsFrequentTicks());
  }

  /**
   * (Re)arms the one timer for the next tick: after TICK_INTERVAL_MS while a tournament is active, after
   * IDLE_TICK_INTERVAL_MS otherwise. A timer that is already armed is kept unless it is the long one and a
   * tournament has appeared. The tick re-arms it when it is done, so ticks never pile up.
   */
  private schedule(): void {
    if (!this.running) return;
    const fast = this.needsFastTicks();
    if (this.timer) {
      if (!fast || this.timerIsFast) return;
      clearTimeout(this.timer);
    }
    this.timerIsFast = fast;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.tick().then(() => this.schedule());
      },
      fast ? this.tickIntervalMs : this.idleTickIntervalMs,
    );
  }

  /** Lets the shutdown wait for this piece of work. */
  private async track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(work);
    }
  }

  /**
   * Stops the timer and the listener, waits (not forever) for the clicks and commands that are being worked on, and
   * stops the services. The tournaments stay as they are in the store.
   */
  async shutdown(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.listener) {
      this.client.removeListener('interactionCreate', this.listener);
      this.listener = null;
    }
    if (this.voiceListener) {
      this.client.removeListener('voiceStateUpdate', this.voiceListener);
      this.voiceListener = null;
    }
    try {
      await withTimeout(
        Promise.allSettled([...this.inFlight, ...(this.ticking ? [this.ticking] : [])]),
        SHUTDOWN_WAIT_MS,
        'finishing the clicks and commands of the tournaments',
      );
    } catch (error) {
      console.error('The tournament layer stops although something is still running:', error);
    }
    for (const service of this.services.values()) await service.shutdown();
  }

  getService(gamemodeId: string): TournamentService | undefined {
    return this.services.get(gamemodeId);
  }

  getServices(): TournamentService[] {
    return [...this.services.values()];
  }

  /**
   * One tick of every gamemode. Each gamemode ticks on its own (a slow one does not hold up the others). Never
   * throws. A tick that is still running is not doubled.
   */
  async tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = (async () => {
      await Promise.all(
        [...this.services.values()].map(async (service) => {
          try {
            await service.tick();
          } catch (error) {
            console.error(`Tournament tick failed for gamemode ${service.gamemodeId}:`, error);
          }
        }),
      );
    })();
    try {
      await this.ticking;
    } finally {
      this.ticking = null;
    }
  }

  /**
   * THE council check for code outside the services: whether the user is an administrator or can see the council
   * channel of that gamemode right now.
   */
  async isCouncil(who: { user: { id: string } } | GuildMember | string, gamemodeId: string): Promise<boolean> {
    const service = this.services.get(gamemodeId);
    return service ? service.isCouncil(who) : false;
  }

  // --- buttons -----------------------------------------------------------------------------------------------------

  private async onInteraction(interaction: Interaction): Promise<void> {
    if (!isTournamentComponent(interaction)) return;
    if (!isTournamentButton(interaction.customId)) return;
    claimInteraction(interaction);
    const parsed = parseButtonId(interaction.customId);
    // The place in the order of the clicks is taken before anything is awaited, see Clicks.
    const service =
      this.getServices().find((candidate) => candidate.getActive()?.record.id === parsed?.tournamentId) ??
      this.getServices().find((candidate) => parsed !== null && candidate.knowsPoll(parsed.tournamentId));
    // A form can only be the first answer to a click, so nothing is awaited before it.
    if (parsed?.action === 'cf' && interaction.isButton()) {
      for (const candidate of this.services.values()) {
        const modal = candidate.modalFor(interaction, parsed.tournamentId, parsed.arg);
        if (!modal) continue;
        try {
          await interaction.showModal(modal);
        } catch (error) {
          console.error('Could not show a tournament form:', error);
        }
        return;
      }
    }
    const form = parsed && interaction.isButton() ? service?.formFor(interaction, parsed) : null;
    if (form && interaction.isButton()) {
      try {
        await interaction.showModal(form);
      } catch (error) {
        console.error('Could not show a tournament form:', error);
      }
      return;
    }
    const clickedAt = clickTime(interaction.createdTimestamp, this.clock.now());
    const place = service?.clicks.arrive(clickedAt) ?? null;

    // Acknowledge within Discord's three seconds before anything else; everything after it answers with editReply:
    // with a new message only the user sees, or on the menu the click came from.
    const inPlace = parsed !== null && this.isMenu(interaction, parsed);
    try {
      if (inPlace) await interaction.deferUpdate();
      else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (error) {
      console.error('Failed to ack tournament interaction:', error);
      place?.done();
      return;
    }

    let reply: ButtonReply;
    try {
      await place?.turn;
      // Whatever needs the lock asks for it right here, before the call returns.
      const answer = this.handleButton(interaction, parsed, service, clickedAt);
      place?.leave();
      reply = await answer;
    } catch (error) {
      console.error(`Error handling tournament button ${String(interaction.customId).slice(0, 100)}:`, error);
      reply = TEXT.failed;
    } finally {
      place?.done();
    }
    try {
      await interaction.editReply(
        typeof reply === 'string'
          ? { content: reply, ...(inPlace ? { components: [] } : {}), allowedMentions: { parse: [] } }
          : { content: reply.content, components: reply.components, allowedMentions: { parse: [] } },
      );
    } catch (error) {
      console.error('Could not answer a tournament interaction:', error);
    }
  }

  /**
   * Whether the click comes from a menu that only this user sees and that is theirs. Anything else gets a new answer: a
   * made-up click must not make the bot edit a message everybody sees.
   */
  private isMenu(interaction: CouncilInteraction, { tournamentId, action, arg }: ParsedButtonId): boolean {
    if (!interaction.message?.flags.has(MessageFlags.Ephemeral)) return false;
    if (action === 'c_log') return true;
    if (this.getServices().some((service) => service.editsPanel(action))) return true;
    if (action !== 'cf') return false;
    return this.getServices().some((service) => service.ownsMenu(interaction.user.id, tournamentId, arg));
  }

  private async handleButton(
    interaction: CouncilInteraction,
    parsed: ParsedButtonId | null,
    known: TournamentService | undefined,
    clickedAt: number,
  ): Promise<ButtonReply> {
    // The channel says it without the database; a message elsewhere is looked up below.
    const here = known ? undefined : this.offIn(interaction.channelId);
    if (here) return TEXT.notEnabled(here.config.displayName);
    if (!parsed) return TEXT.malformed;
    const { tournamentId, action, arg } = parsed;

    let service = known;
    if (!service) {
      // Not a tournament a service is working on: finished, cancelled, of a gamemode that is gone, or made up.
      const loaded = await this.store.load(tournamentId);
      if (!loaded) return TEXT.unknownTournament;
      const off = this.off.find(({ config }) => config.id === loaded.record.gamemodeId);
      if (off) return TEXT.notEnabled(off.config.displayName);
      service = this.services.get(loaded.record.gamemodeId);
      if (loaded.record.status !== 'active' && !service?.worksWhenOver(action)) {
        return TEXT.over(loaded.record.name, loaded.record.status);
      }
      if (!service) return TEXT.unknownTournament;
    }
    return service.handleButton({ interaction, tournamentId, arg, clickedAt }, action);
  }

  /** The gamemode without tournaments that a channel belongs to. */
  private offIn(channelId: string | null): GamemodeWithoutTournaments | undefined {
    const parentId = channelId ? this.guild.channels.cache.get(channelId)?.parentId : null;
    return parentId ? this.off.find(({ categoryId }) => categoryId === parentId) : undefined;
  }

  // --- slash commands ----------------------------------------------------------------------------------------------

  /** The service a command is about: the `gamemode` option, else the gamemode whose category the channel is in. */
  private resolveService(interaction: ChatInputCommandInteraction): TournamentService | string {
    const known = [...this.services.keys()].map((id) => `\`${id}\``).join(', ') || 'none';
    const wanted = interaction.options.getString('gamemode')?.trim().toLowerCase();
    if (wanted) {
      const service = [...this.services.values()].find((candidate) => candidate.gamemodeId.toLowerCase() === wanted);
      const off = this.off.find(({ config }) => config.id.toLowerCase() === wanted);
      if (off) return TEXT.notEnabled(off.config.displayName);
      return service ?? `There is no gamemode \`${inlineName(wanted, 40)}\`. Gamemodes: ${known}.`;
    }
    const here = this.offIn(interaction.channelId);
    if (here) return TEXT.notEnabled(here.config.displayName);
    const channel = interaction.channelId ? this.guild.channels.cache.get(interaction.channelId) : undefined;
    const service = channel?.parentId
      ? this.getServices().find((candidate) => candidate.categoryId === channel.parentId)
      : undefined;
    return (
      service ??
      `Use this command in a channel of the gamemode (for example its weekly channel), or name it with the ` +
        `\`gamemode\` option. Gamemodes: ${known}.`
    );
  }

  /** Handles /tournament_create, /tournament_cancel and /tournament_info. The caller catches what this throws. */
  async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    return this.track(this.runCommand(interaction));
  }

  private async runCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const answer = (content: string) => interaction.editReply({ content, allowedMentions: { parse: [] } });

    const service = this.resolveService(interaction);
    if (typeof service === 'string') {
      await answer(service);
      return;
    }
    const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;

    switch (interaction.commandName) {
      case 'tournament_info': {
        if (!isAdmin && !(await service.isCouncil(interaction))) {
          await answer(TEXT.councilOnly);
          return;
        }
        await answer(safeCut(await service.info(), 1900));
        return;
      }
      case 'tournament_log':
      case 'tournament_undo': {
        if (!isAdmin && !(await service.isCouncil(interaction))) {
          await answer(TEXT.councilOnly);
          return;
        }
        const panel =
          interaction.commandName === 'tournament_log'
            ? await service.councilLog((interaction.options.getInteger('page') ?? 1) - 1)
            : await service.councilUndo(interaction.user.id, interaction.options.getString('event', true), isAdmin);
        if (typeof panel === 'string') await answer(panel);
        else await interaction.editReply({ ...panel, allowedMentions: { parse: [] } });
        return;
      }
      case 'tournament_create': {
        if (!isAdmin) {
          await answer('You need to be an administrator to use this command.');
          return;
        }
        const gamemode = service.getGamemode();
        const timezone = gamemode.tournament?.timezone ?? DEFAULT_TIMEZONE;
        const typed = interaction.options.getString('start', true);
        const start = parseLocalDateTime(typed, timezone);
        if (!start.ok) {
          await answer(`${start.error} (The time is read as ${timezone} time.)`);
          return;
        }
        const name = interaction.options.getString('name') ?? undefined;
        const teamSize = interaction.options.getInteger('team_size') ?? undefined;
        const typedMode = interaction.options.getString('team_size_mode');
        const teamSizeMode = typedMode === 'auto' || typedMode === 'fixed' ? typedMode : undefined;
        const rated = interaction.options.getBoolean('rated') ?? undefined;
        const checkinMinutes = interaction.options.getInteger('checkin_minutes') ?? undefined;
        const graceMinutes = interaction.options.getInteger('grace_minutes') ?? undefined;
        const created = await service.create({
          kind: 'manual',
          startAt: start.at,
          timezone,
          createdBy: interaction.user.id,
          ...(name !== undefined ? { name } : {}),
          ...(teamSize !== undefined ? { teamSize } : {}),
          ...(teamSizeMode !== undefined ? { teamSizeMode } : {}),
          ...(rated !== undefined ? { rated } : {}),
          ...(checkinMinutes !== undefined ? { checkinMinutes } : {}),
          ...(graceMinutes !== undefined ? { graceMinutes } : {}),
        });
        if (!created.ok) {
          await answer(created.error);
          return;
        }
        const { record, meta } = created.value;
        const settings = settingsOf(record);
        await answer(
          [
            `Created **${inlineName(record.name, 100)}** for ${gamemode.displayName}: registration is open in ` +
              `<#${meta.channels.weeklyChannelId}>.`,
            `**Start:** ${discordTimeWithRelative(meta.startAt)} — you typed \`${plainName(typed, 40)}\`, read as ` +
              `${timezone} time. This line shows it in your own time zone: check that it is what you meant.` +
              (start.ambiguous
                ? ' That hour exists twice on this day (the clocks go back); the earlier one was taken.'
                : ''),
            `**Check-in:** ${discordTime(meta.checkinOpensAt, 'f')} (${plural(meta.checkinMinutes, 'minute')} before) to ` +
              `${discordTime(closesAt(meta), 't')} (${plural(graceMinutesOf(meta), 'minute')} after); then the teams are ` +
              'drawn and the first matches start.',
            `${sizeText(settings, meta)}, at least ${plural(settings.minTeams, 'team')}, ` +
              `${settings.rated ? 'rated' : '**unrated** (a test)'}.`,
          ].join('\n'),
        );
        return;
      }
      case 'tournament_cancel': {
        if (!isAdmin) {
          await answer('You need to be an administrator to use this command.');
          return;
        }
        const reason = interaction.options.getString('reason', true);
        const cancelled = await service.cancel({ by: interaction.user.id, reason });
        if (!cancelled.ok) {
          await answer(cancelled.error);
          return;
        }
        await answer(
          `**${inlineName(cancelled.value.record.name, 100)}** has been cancelled. It is announced in ` +
            `<#${cancelled.value.meta.channels.weeklyChannelId}> and the players who signed up are told by DM.`,
        );
        return;
      }
      case 'tournament_council': {
        if (!isAdmin) {
          await answer('You need to be an administrator to use this command.');
          return;
        }
        const what = interaction.options.getSubcommand();
        if (what === 'list') await answer(await service.listCouncil());
        else if (what === 'add' || what === 'remove') {
          await answer(
            await service.changeCouncil(what, interaction.user.id, interaction.options.getUser('user', true).id),
          );
        } else await answer('The bot does not know this tournament command.');
        return;
      }
      case 'tournament_close_poll': {
        if (!isAdmin) {
          await answer('You need to be an administrator to use this command.');
          return;
        }
        const panel = await service.askToClosePoll();
        if (typeof panel === 'string') await answer(panel);
        else await interaction.editReply({ ...panel, allowedMentions: { parse: [] } });
        return;
      }
      case 'tournament_start_now': {
        if (!isAdmin) {
          await answer('You need to be an administrator to use this command.');
          return;
        }
        const minutes = interaction.options.getInteger('minutes') ?? 5;
        const moved = await service.startNow({ by: interaction.user.id, minutes });
        if (!moved.ok) {
          await answer(moved.error);
          return;
        }
        await answer(
          `**${inlineName(moved.value.record.name, 100)}** now starts ${discordTimeWithRelative(moved.value.meta.startAt)}. ` +
            `Check-in is open in <#${moved.value.meta.channels.weeklyChannelId}>: everybody who wants to play has to ` +
            `press **Check in** before ${discordTime(closesAt(moved.value.meta), 't')}, when the teams are drawn and the ` +
            'first matches start.',
        );
        return;
      }
      case 'tournament_test_fill': {
        if (!isAdmin) {
          await answer('You need to be an administrator to use this command.');
          return;
        }
        const { options } = interaction;
        await answer(
          await service.fillWithSims({
            count: options.getInteger('count', true),
            premade: options.getBoolean('premade') ?? false,
            options: {
              gameSeconds: options.getInteger('game_seconds') ?? DEFAULT_SIMS.gameSeconds,
              scores: options.getBoolean('scores') ?? DEFAULT_SIMS.scores,
              decisions: options.getBoolean('decisions') ?? DEFAULT_SIMS.decisions,
            },
          }),
        );
        return;
      }
      case 'tournament_test_sim': {
        if (!isAdmin) {
          await answer('You need to be an administrator to use this command.');
          return;
        }
        const action = SIM_ACTIONS.find((known) => known === interaction.options.getString('action', true));
        await answer(
          action
            ? await service.directSim(action, interaction.options.getInteger('sim'))
            : 'The bot does not know this tournament command.',
        );
        return;
      }
      default:
        await answer('The bot does not know this tournament command.');
    }
  }
}
