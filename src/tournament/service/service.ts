/**
 * The tournaments of ONE gamemode in Discord: creation, registration, the status message, the move into check-in,
 * cancellation. One instance per gamemode (like Gamemode and Queue), because everything it holds is per gamemode:
 * the category and the permanent channels, the one tournament that can be active, and the lock that puts all
 * changes of that tournament in a row. What spans the gamemodes (the one button listener, the tick timer, the
 * routing of slash commands) is the TournamentManager.
 *
 * Where state lives: in the TournamentStore, and only there. `active` below is a copy of what was last read or
 * written, used to render; every change loads the tournament again, changes its meta and writes it back under the
 * store's optimistic `metaVersion` (`mutate`). Nothing that matters is kept in memory only, and no timer decides
 * anything: `tick()` compares the stored deadlines with the clock and does what is due. Every step of the tick is
 * idempotent, so it is also what a restart runs, and what finishes a step that failed half-way.
 */
import { ButtonInteraction, CategoryChannel, Client, Guild, GuildMember, Message, TextChannel } from 'discord.js';
import { v4 as uuidv4 } from 'uuid';
import { alertAdmins } from '../../services/admin_alerts';
import type { GamemodeConfig } from '../../types';
import { MessageUpdater } from '../../utils/message_updater';
import { Mutex } from '../../utils/mutex';
import { cancelTournament } from '../commands';
import { plainName } from '../format';
import { replay } from '../reducer';
import { validateSettingsPatch } from '../settings';
import type { TournamentKind, TournamentRecord, TournamentStore } from '../storage/types';
import type { SettingsPatch, TournamentConfig, TournamentEvent } from '../types';
import {
  createMatchCategory,
  ensurePermanentChannels,
  fetchMember,
  isCouncilMember,
  PermanentChannels,
  removeMatchCategory,
  syncCouncilVoice,
} from './channels';
import { activeEnrolments, applyEnrolment, EnrolmentResult, markNotified, pendingNotices } from './enrolment';
import {
  DEFAULT_CHECKIN_MINUTES,
  MAX_CHECKIN_MINUTES,
  MAX_NAME_LENGTH,
  MAX_START_AHEAD_MS,
  MAX_TEAM_SIZE,
} from './limits';
import {
  AnnouncementKind,
  AnnouncementState,
  MetaVersionError,
  newMeta,
  parseMeta,
  ServiceMeta,
  toStoredMeta,
  TournamentChannelIds,
} from './meta';
import {
  cancelledAnnouncement,
  capacityRulesOf,
  checkinAnnouncement,
  createdAnnouncement,
  plural,
  renderStatus,
  rosterOf,
  settingsOf,
  signUpOpen,
  TEXT,
} from './render';
import { DEFAULT_TIMEZONE, discordTime, discordTimeWithRelative, formatLocalDateTime, isValidTimeZone } from './time';

export interface Clock {
  /** Epoch milliseconds. */
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** A tournament as the service holds it: the stored record and its meta in the current layout. */
export interface TournamentSnapshot {
  record: TournamentRecord;
  meta: ServiceMeta;
}

export interface TournamentServiceOptions {
  client: Client;
  guild: Guild;
  /** The gamemode's category: the permanent tournament channels are created in it. */
  category: CategoryChannel;
  gamemode: GamemodeConfig;
  /** `<gamemodeId>-lfg`, null for a gamemode without a ping role. */
  lfgChannel: TextChannel | null;
  store: TournamentStore;
  clock?: Clock;
  /** Called when the gamemode gets an active tournament (the manager then ticks at the short interval). */
  onActive?: () => void;
}

export interface CreateTournamentInput {
  kind: TournamentKind;
  /** Manual tournaments only; a weekly one is named "<short name> Weekly #N". */
  name?: string;
  /** Epoch milliseconds. */
  startAt: number;
  teamSize?: number;
  rated?: boolean;
  checkinMinutes?: number;
  /** The time zone the start was given in (only shown, `startAt` is absolute). */
  timezone?: string;
  /** User id of the administrator, or 'system'. */
  createdBy: string;
}

export type ServiceResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** What a button does. Later stages add their own with `registerAction`. */
export interface ButtonAction {
  /** Only the council (see isCouncil) may press it. */
  councilOnly?: boolean;
  /** Does the work and returns the answer to the (already deferred) click. */
  run(context: ButtonContext): Promise<string>;
}

export interface ButtonContext {
  interaction: ButtonInteraction;
  tournamentId: string;
  /** What follows the action in the custom id, if anything. */
  arg: string | undefined;
}

/**
 * A player who was moved between the list and the waitlist by somebody else is told by DM once their new status
 * has lasted this long. Somebody signing up and withdrawing in a hurry moves others to and fro; they hear nothing.
 */
export const NOTICE_SETTLE_MS = 60 * 1000;
/** How often a write is tried again when somebody else changed the meta in between. */
const MAX_WRITE_ATTEMPTS = 6;
/** After this many failed attempts an announcement is given up (and the administrators are told). */
const MAX_ANNOUNCEMENT_ATTEMPTS = 5;

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;
const errorCode = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

class TournamentGoneError extends Error {
  constructor(id: string) {
    super(`tournament ${id} does not exist`);
    this.name = 'TournamentGoneError';
  }
}

/** The name of a gamemode in tournament names: `tournament.shortName`, else the display name up to " - ". */
export function shortNameOf(gamemode: GamemodeConfig): string {
  return gamemode.tournament?.shortName ?? gamemode.displayName.split(' - ')[0].trim();
}

export const weeklyTournamentName = (gamemode: GamemodeConfig, number: number): string =>
  `${shortNameOf(gamemode)} Weekly #${number}`;

/**
 * The team size of a tournament that is created without one: `tournament.teamSize` of the gamemode if set; else 2
 * when the gamemode has a 2v2 queue (the size most gamemodes play); else the team size of its largest queue.
 */
export function defaultTeamSize(gamemode: GamemodeConfig): number {
  if (gamemode.tournament?.teamSize !== undefined) return gamemode.tournament.teamSize;
  const sizes = gamemode.queues.map((queue) => Math.max(1, Math.floor(queue.playerCount / 2)));
  if (sizes.includes(2)) return 2;
  return sizes.length > 0 ? Math.max(...sizes) : 2;
}

function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'tournament';
}

export class TournamentService {
  private readonly client: Client;
  private readonly guild: Guild;
  private readonly category: CategoryChannel;
  private readonly gamemode: GamemodeConfig;
  private readonly lfgChannel: TextChannel | null;
  private readonly store: TournamentStore;
  private readonly clock: Clock;
  private readonly onActive: (() => void) | null;
  /** Everything that reads-then-writes a tournament of this gamemode runs under this lock, one after the other. */
  private readonly lock = new Mutex();
  private permanent: PermanentChannels | null = null;
  /** The active tournament as last read from or written to the store. A copy for rendering, never the truth. */
  private active: TournamentSnapshot | null = null;
  private statusMessage: Message | null = null;
  private updater: MessageUpdater | null = null;
  /** What the status message was last set to, so that it is only edited when something changed. */
  private lastRendered: string | null = null;
  /** A status message that is posted but not stored yet, see ensureStatusMessage. */
  private unsavedStatusMessage: { tournamentId: string; message: Message } | null = null;
  private readonly actions = new Map<string, ButtonAction>();
  /** Failed attempts per announcement and channel, see MAX_ANNOUNCEMENT_ATTEMPTS. Only spares retries. */
  private readonly announcementFailures = new Map<string, number>();
  /** Tournaments the administrators were already told about (a meta from a newer bot, a start that is due). */
  private readonly reported = new Set<string>();
  private stopped = false;
  /** The last tick threw: whether there is a tournament to watch is not known, so the next tick comes soon. */
  private tickFailed = false;

  constructor(options: TournamentServiceOptions) {
    this.client = options.client;
    this.guild = options.guild;
    this.category = options.category;
    this.gamemode = options.gamemode;
    this.lfgChannel = options.lfgChannel;
    this.store = options.store;
    this.clock = options.clock ?? systemClock;
    this.onActive = options.onActive ?? null;

    this.actions.set('enrol', { run: (context) => this.handleSignUp(context, 'enrol') });
    this.actions.set('withdraw', { run: (context) => this.handleSignUp(context, 'withdraw') });
    this.actions.set('refresh', { run: (context) => this.handleRefresh(context) });
  }

  get gamemodeId(): string {
    return this.gamemode.id;
  }

  get categoryId(): string {
    return this.category.id;
  }

  getGamemode(): GamemodeConfig {
    return this.gamemode;
  }

  /** The permanent channels; null before initialize(). */
  getChannels(): PermanentChannels | null {
    return this.permanent;
  }

  /** The active tournament as the service last saw it (see `active`), null when there is none. */
  getActive(): TournamentSnapshot | null {
    return this.active;
  }

  /**
   * Whether the tick has deadlines to watch for this gamemode: it has an active tournament, or the last tick failed
   * (so that is not known). Without that the manager ticks rarely, see IDLE_TICK_INTERVAL_MS.
   */
  wantsFrequentTicks(): boolean {
    return this.active !== null || this.tickFailed;
  }

  /** Ensures the permanent channels. The manager runs tick() right after, which picks the stored tournament up. */
  async initialize(): Promise<void> {
    this.permanent = await ensurePermanentChannels(this.client, this.guild, this.category, this.gamemode.id);
  }

  /** Stops rendering; the tournament itself is untouched and continues after the next start. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.updater) {
      await this.updater.forceUpdate();
      this.updater.destroy();
      this.updater = null;
    }
  }

  // --- the council -------------------------------------------------------------------------------------------------

  /**
   * Whether somebody belongs to the council of this gamemode right now: an administrator, or whoever can see the
   * council text channel. Takes an interaction, a member or a user id.
   */
  async isCouncil(who: { user: { id: string } } | GuildMember | string): Promise<boolean> {
    const userId = typeof who === 'string' ? who : who.user.id;
    const member = await fetchMember(this.guild, userId);
    const channel = this.permanent ? this.guild.channels.cache.get(this.permanent.council.id) : null;
    return isCouncilMember(channel, member);
  }

  // --- buttons -----------------------------------------------------------------------------------------------------

  /** Adds (or replaces) what a button `t:<tournamentId>:<name>[:<arg>]` does. The seam for the later stages. */
  registerAction(name: string, action: ButtonAction): void {
    this.actions.set(name, action);
  }

  /** Runs the action of a click that was already deferred and returns the answer. Never throws. */
  async handleButton(context: ButtonContext, actionName: string): Promise<string> {
    const action = this.actions.get(actionName);
    if (!action) return TEXT.unknownAction;
    try {
      if (action.councilOnly && !(await this.isCouncil(context.interaction))) return TEXT.councilOnly;
      return await action.run(context);
    } catch (error) {
      console.error(`Error handling tournament button ${actionName} (${this.gamemode.id}):`, error);
      return TEXT.failed;
    }
  }

  private async handleSignUp(context: ButtonContext, type: 'enrol' | 'withdraw'): Promise<string> {
    const { interaction, tournamentId } = context;
    const playerId = interaction.user.id;
    let outcome: { refusal: string } | { result: EnrolmentResult; snapshot: TournamentSnapshot };
    try {
      // Nothing is awaited before the lock is asked for: the clicks are handled in the order they arrived, so an
      // Enrol followed at once by a Withdraw ends withdrawn.
      outcome = await this.lock.runExclusive(async () => {
        // Somebody who is not (or no longer) in the guild cannot play. Withdrawing is always fine.
        if (type === 'enrol' && !(await fetchMember(this.guild, playerId))) return { refusal: TEXT.notMember };
        return this.signUp(tournamentId, type, playerId);
      });
    } catch (error) {
      if (error instanceof TournamentGoneError) return TEXT.unknownTournament;
      // Nothing is promised that is not stored. The write may or may not have arrived: show what the store has.
      console.error(`Could not store ${type} of ${playerId} for tournament ${tournamentId}:`, error);
      void this.refresh().catch(() => undefined);
      return TEXT.notStored;
    }
    if ('refusal' in outcome) return outcome.refusal;

    const { result, snapshot } = outcome;
    const { record, meta } = snapshot;
    this.render();
    const view = rosterOf(record, meta);
    switch (result.outcome) {
      case 'enrolled':
        void this.dm(playerId, TEXT.enrolled(record.name));
        return TEXT.enrolled(record.name);
      case 'waitlisted':
        void this.dm(playerId, TEXT.waitlisted(record.name, result.waitlistPosition, view));
        return TEXT.waitlisted(record.name, result.waitlistPosition, view);
      case 'alreadySignedUp':
        return result.enrolment?.status === 'enrolled'
          ? TEXT.alreadyEnrolled(record.name)
          : TEXT.alreadyWaitlisted(record.name, result.waitlistPosition, view);
      case 'withdrawn':
        return TEXT.withdrawn(record.name);
      case 'notSignedUp':
        return TEXT.notSignedUp;
      case 'barred':
        return TEXT.barred;
      case 'tooManySignUps':
        return TEXT.tooManySignUps;
      default:
        return TEXT.failed;
    }
  }

  /** One sign-up or withdrawal, under the lock: checked against what the store has now, and stored. */
  private async signUp(
    tournamentId: string,
    type: 'enrol' | 'withdraw',
    playerId: string,
  ): Promise<{ refusal: string } | { result: EnrolmentResult; snapshot: TournamentSnapshot }> {
    const now = this.clock.now();
    // `change` can run more than once; what it found out last is what was stored.
    const found: { refusal: string | null; result: EnrolmentResult | null } = { refusal: null, result: null };
    const snapshot = await this.mutate(tournamentId, (meta, record) => {
      found.refusal = null;
      found.result = null;
      if (record.status !== 'active' || meta.phase === 'cancelled' || meta.phase === 'completed') {
        found.refusal = TEXT.over(record.name, record.status === 'active' ? meta.phase : record.status);
        return null;
      }
      if (!signUpOpen(meta, now)) {
        found.refusal = meta.phase === 'running' ? TEXT.notOpen(record.name, meta.phase) : TEXT.closed(record.name);
        return null;
      }
      const result = applyEnrolment(meta, { type, playerId, at: now }, capacityRulesOf(record));
      found.result = result;
      if (!result.changed) return null;
      // The player reads their new status in the answer to the click: no DM about it later.
      const roster = markNotified(result.roster, [playerId]);
      return { ...meta, enrolments: roster.enrolments, nextSeq: roster.nextSeq };
    });
    if (found.refusal !== null || found.result === null) return { refusal: found.refusal ?? TEXT.failed };
    return { result: found.result, snapshot };
  }

  private async handleRefresh(context: ButtonContext): Promise<string> {
    const found = await this.refresh(context.tournamentId);
    if (!found) return TEXT.unknownTournament;
    if (found.record.status !== 'active') return TEXT.over(found.record.name, found.record.status);
    return TEXT.refreshed;
  }

  /**
   * Reads the tournament again, makes sure its status message exists (recreating it if it was deleted) and shows
   * what the store has. Without an id: the active tournament of the gamemode.
   */
  async refresh(tournamentId?: string): Promise<TournamentSnapshot | null> {
    return this.lock.runExclusive(async () => {
      const id = tournamentId ?? this.active?.record.id;
      if (!id) return null;
      const loaded = await this.store.load(id);
      if (!loaded) return null;
      let snapshot: TournamentSnapshot = { record: loaded.record, meta: parseMeta(loaded.record.meta) };
      if (loaded.record.status !== 'active') return snapshot;
      this.remember(snapshot);
      snapshot = await this.ensureStatusMessage(snapshot);
      this.render();
      return snapshot;
    });
  }

  // --- creating and cancelling -------------------------------------------------------------------------------------

  /**
   * Creates a tournament of this gamemode and opens its registration. Refused while the gamemode has an active
   * tournament, when the start is not in the future, or when a value is out of range.
   */
  async create(input: CreateTournamentInput): Promise<ServiceResult<TournamentSnapshot>> {
    return this.lock.runExclusive(async () => {
      const now = this.clock.now();
      const fail = (error: string): ServiceResult<TournamentSnapshot> => ({ ok: false, error });
      if (!this.permanent) return fail('The tournament channels of this gamemode are not set up.');

      if (!Number.isFinite(input.startAt)) return fail('The start is not a point in time.');
      if (input.startAt <= now) {
        return fail(`The start has to be in the future; ${discordTime(input.startAt)} has passed.`);
      }
      if (input.startAt - now > MAX_START_AHEAD_MS) {
        return fail(`${discordTime(input.startAt)} is more than a year away. Is the year right?`);
      }

      const teamSize = input.teamSize ?? defaultTeamSize(this.gamemode);
      if (!Number.isInteger(teamSize) || teamSize < 1 || teamSize > MAX_TEAM_SIZE) {
        return fail(`The team size has to be a whole number from 1 to ${MAX_TEAM_SIZE}.`);
      }
      const checkinMinutes =
        input.checkinMinutes ?? this.gamemode.tournament?.checkinMinutes ?? DEFAULT_CHECKIN_MINUTES;
      if (!Number.isInteger(checkinMinutes) || checkinMinutes < 1 || checkinMinutes > MAX_CHECKIN_MINUTES) {
        return fail(`The check-in time has to be a whole number of minutes from 1 to ${MAX_CHECKIN_MINUTES}.`);
      }
      const timezone = input.timezone ?? this.gamemode.tournament?.timezone ?? DEFAULT_TIMEZONE;
      if (!isValidTimeZone(timezone)) return fail(`\`${timezone}\` is not a time zone the bot knows.`);

      const base: SettingsPatch = { teamSize, rated: input.rated ?? true };
      const issues = validateSettingsPatch(base);
      if (issues.length > 0) return fail(`These settings do not work: ${issues.join('; ')}.`);

      const storageFailed = (error: unknown): ServiceResult<TournamentSnapshot> => {
        console.error(`Could not create a tournament for gamemode ${this.gamemode.id}:`, error);
        return fail(
          '⚠️ The tournament could not be created (the storage failed). Nothing was announced; please try again.',
        );
      };
      let existing: TournamentRecord | null;
      try {
        existing = await this.store.findActiveByGamemode(this.gamemode.id);
      } catch (error) {
        return storageFailed(error);
      }
      if (existing) {
        return fail(
          `This gamemode already has an active tournament: **${plainName(existing.name, MAX_NAME_LENGTH)}** ` +
            `(${existing.phase}). Cancel it with /tournament_cancel before creating another one.`,
        );
      }

      let name: string;
      let slug: string;
      let number: number | undefined;
      if (input.kind === 'weekly') {
        try {
          number = await this.store.nextWeeklyNumber(this.gamemode.id, { consume: true });
        } catch (error) {
          return storageFailed(error);
        }
        name = weeklyTournamentName(this.gamemode, number);
        slug = `${this.gamemode.id}-weekly-${number}`;
      } else {
        const typed = input.name === undefined ? '' : plainName(input.name, MAX_NAME_LENGTH + 1);
        if (input.name !== undefined && (typed === '?' || Array.from(typed).length > MAX_NAME_LENGTH)) {
          return fail(`The name has to have 1 to ${MAX_NAME_LENGTH} visible characters.`);
        }
        name = typed || `${shortNameOf(this.gamemode)} Tournament`;
        slug = `${this.gamemode.id}-${slugify(name)}`;
      }

      const id = uuidv4();
      const config: TournamentConfig = {
        id,
        name,
        seed: Math.floor(Math.random() * 0x100000000),
        ...(this.gamemode.tournament?.settings ? { gamemodeSettings: this.gamemode.tournament.settings } : {}),
        settings: { base },
      };
      const meta = newMeta({
        startAt: input.startAt,
        checkinMinutes,
        timezone,
        createdBy: input.createdBy,
        channels: this.channelIds(null),
      });
      let created: Awaited<ReturnType<TournamentStore['create']>>;
      try {
        created = await this.store.create({
          id,
          gamemodeId: this.gamemode.id,
          name,
          slug,
          kind: input.kind,
          ...(number !== undefined ? { number } : {}),
          config,
          meta: toStoredMeta(meta),
          createdAt: now,
          phase: meta.phase,
        });
      } catch (error) {
        return storageFailed(error);
      }
      if (!created.ok) {
        return fail(
          created.error.code === 'duplicate' && created.error.field === 'slug'
            ? 'Another active tournament already has this name. Pick another one.'
            : `The tournament could not be created (${created.error.code}).`,
        );
      }
      console.log(
        `Tournament created: ${name} (${id}, ${this.gamemode.id}, ${input.kind}), start ` +
          `${formatLocalDateTime(input.startAt, timezone)} ${timezone}, by ${input.createdBy}`,
      );

      this.remember({ record: created.value, meta });
      // Status message, announcement, and check-in if it is due already: all of that is the tick.
      await this.runTick();
      return { ok: true, value: this.active ?? { record: created.value, meta } };
    });
  }

  /**
   * Cancels the active tournament of the gamemode: says so in the weekly channel (and the LFG channel), tells the
   * signed-up players by DM (best effort) and closes it in the store.
   */
  async cancel(input: { by: string; reason: string }): Promise<ServiceResult<TournamentSnapshot>> {
    return this.lock.runExclusive(async () => {
      const now = this.clock.now();
      const reason = plainName(input.reason, 300);
      let record: TournamentRecord | null;
      let snapshot: TournamentSnapshot;
      try {
        record = await this.store.findActiveByGamemode(this.gamemode.id);
        if (!record) return { ok: false, error: 'This gamemode has no active tournament.' };
        // The decision is stored first. Everything after it is finishing work that the tick repeats until it is
        // done.
        snapshot = await this.mutate(record.id, (meta) => {
          if (meta.phase === 'cancelled' || meta.phase === 'completed') return null;
          return { ...meta, phase: 'cancelled', cancellation: { at: now, by: input.by, reason } };
        });
      } catch (error) {
        console.error(`Could not cancel the tournament of gamemode ${this.gamemode.id}:`, error);
        return { ok: false, error: '⚠️ The tournament could not be cancelled (the storage failed). Please try again.' };
      }
      console.log(`Tournament cancelled: ${record.name} (${record.id}) by ${input.by}: ${reason}`);
      try {
        return { ok: true, value: await this.finishCancellation(snapshot) };
      } catch (error) {
        // The cancellation stands (it is stored); the tick finishes what is left.
        console.error(`Could not finish the cancellation of tournament ${record.id}:`, error);
        alertAdmins(`TOURNAMENT CANCELLATION NOT FINISHED: ${record.name}, the next tick tries again`, error);
        return { ok: true, value: snapshot };
      }
    });
  }

  /**
   * The rest of a cancellation whose decision is stored (`meta.phase === 'cancelled'`): final status message,
   * announcements, DMs, the match category, and at last the status in the store. Each step is skipped when it is
   * done already, so the tick can call this as often as it takes.
   */
  private async finishCancellation(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    let current = await this.ensureStatusMessage(snapshot);
    await this.renderNow(current);
    current = await this.postAnnouncements(current);
    const announced = current.meta.announcements.cancelled;
    if (announced?.weeklyMessageId === undefined || announced?.lfgMessageId === undefined) {
      // Discord refused a post. The tournament is not closed before the cancellation is announced (or the posts
      // are given up after a few attempts): once it is closed, no tick looks at it again.
      throw new Error('the cancellation is not announced yet');
    }

    if (current.meta.cancellation && !current.meta.cancellation.playersNotified) {
      // At most once: the flag is stored before the DMs go out.
      const players = activeEnrolments(current.meta).map((enrolment) => enrolment.playerId);
      current = await this.mutate(current.record.id, (meta) =>
        meta.cancellation && !meta.cancellation.playersNotified
          ? { ...meta, cancellation: { ...meta.cancellation, playersNotified: true } }
          : null,
      );
      const text = TEXT.cancelledDm(current.record.name, current.meta.cancellation?.reason ?? '');
      for (const playerId of players) await this.dm(playerId, text);
    }

    if (current.meta.channels.matchCategoryId) current = await this.removeMatchCategory(current);

    // The core's own event, so the log says who cancelled and why; with it the status and the cached phase.
    const loaded = await this.store.load(current.record.id);
    if (!loaded) throw new TournamentGoneError(current.record.id);
    if (loaded.record.status === 'active') {
      const now = this.clock.now();
      let events: TournamentEvent[] = [];
      const cancellation = current.meta.cancellation;
      const command = cancelTournament(
        replay(loaded.record.config, loaded.events),
        { reason: cancellation?.reason },
        { now, actor: cancellation?.by ?? 'system', role: 'council' },
      );
      if (command.ok) events = command.events;
      const appended = await this.store.appendEvents(current.record.id, loaded.events.length, events, {
        status: 'cancelled',
        phase: 'cancelled',
        updatedAt: now,
      });
      if (!appended.ok) throw new Error(`could not close tournament ${current.record.id}: ${appended.error.code}`);
    }
    this.detach();
    return {
      record: { ...current.record, status: 'cancelled', phase: 'cancelled' },
      meta: current.meta,
    };
  }

  // --- the match category (stage 2 uses it) ------------------------------------------------------------------------

  /** The temporary category for the match channels of a tournament, created on first use; its id is stored. */
  async ensureMatchCategory(tournamentId: string): Promise<CategoryChannel> {
    return this.lock.runExclusive(async () => {
      const loaded = await this.store.load(tournamentId);
      if (!loaded) throw new TournamentGoneError(tournamentId);
      const stored = parseMeta(loaded.record.meta).channels.matchCategoryId;
      const existing = stored ? this.guild.channels.cache.get(stored) : undefined;
      if (existing) return existing as CategoryChannel;
      const category = await createMatchCategory(this.client, this.guild, loaded.record.name);
      await this.mutate(tournamentId, (meta) => ({
        ...meta,
        channels: { ...meta.channels, matchCategoryId: category.id },
      }));
      return category;
    });
  }

  private async removeMatchCategory(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const categoryId = snapshot.meta.channels.matchCategoryId;
    if (!categoryId) return snapshot;
    if (!(await removeMatchCategory(this.guild, categoryId))) return snapshot;
    return this.mutate(snapshot.record.id, (meta) =>
      meta.channels.matchCategoryId === categoryId
        ? { ...meta, channels: { ...meta.channels, matchCategoryId: null } }
        : null,
    );
  }

  // --- the tick ----------------------------------------------------------------------------------------------------

  /**
   * Does whatever is due for the tournament of this gamemode, going by the store and the clock. Called every
   * TICK_INTERVAL_MS, once right after startup, and after a creation. Never throws.
   */
  async tick(): Promise<void> {
    await this.lock.runExclusive(() => this.runTick());
  }

  /** The tick, for callers that hold the lock. */
  private async runTick(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.tickSteps();
      this.tickFailed = false;
    } catch (error) {
      this.tickFailed = true;
      console.error(`Tournament tick failed for gamemode ${this.gamemode.id}:`, error);
      alertAdmins(`TOURNAMENT TICK FAILED: gamemode ${this.gamemode.id}, it is tried again with the next tick`, error);
    }
  }

  private async tickSteps(): Promise<void> {
    await this.repairChannels();

    const record = await this.store.findActiveByGamemode(this.gamemode.id);
    if (!record) {
      this.detach();
      return;
    }
    let meta: ServiceMeta;
    try {
      meta = parseMeta(record.meta);
    } catch (error) {
      // Written by a newer bot, or damaged: hands off.
      this.detach();
      if (!this.reported.has(`meta:${record.id}`)) {
        this.reported.add(`meta:${record.id}`);
        console.error(`Tournament ${record.id} is left alone:`, error);
        alertAdmins(
          `TOURNAMENT NOT LOADED: ${record.name} (${record.id}) ` +
            (error instanceof MetaVersionError ? 'was written by a newer version of the bot' : 'has damaged data'),
          error,
        );
      }
      return;
    }
    let current = this.remember({ record, meta })!;

    // A cancellation that was decided but not finished (the bot went down, or a step failed).
    if (current.meta.phase === 'cancelled') {
      await this.finishCancellation(current);
      return;
    }

    current = await this.syncChannelIds(current);
    current = await this.advancePhase(current);
    current = await this.ensureStatusMessage(current);
    current = await this.postAnnouncements(current);
    current = await this.syncCachedPhase(current);
    await this.sendNotices(current);
    this.render();
  }

  /** Recreates a permanent channel somebody deleted and keeps the council voice channel in step with the text one. */
  private async repairChannels(): Promise<void> {
    if (!this.permanent) return;
    const missing = Object.values(this.permanent).filter((channel) => !this.guild.channels.cache.has(channel.id));
    if (missing.length > 0) {
      const names = missing.map((channel) => channel.name).join(', ');
      const councilGone = missing.some((channel) => channel.id === this.permanent?.council.id);
      console.error(`Tournament channels of ${this.gamemode.id} are gone and are created again: ${names}`);
      this.permanent = await ensurePermanentChannels(this.client, this.guild, this.category, this.gamemode.id);
      alertAdmins(
        `TOURNAMENT CHANNEL RECREATED: ${names} (gamemode ${this.gamemode.id}) was deleted and has been created ` +
          `again.${councilGone ? ' The new council channel is empty: hand out the access to it again.' : ''}`,
      );
      return;
    }
    await syncCouncilVoice(this.permanent.council, this.permanent.councilVoice, this.guild, this.client.user!.id);
  }

  private channelIds(matchCategoryId: string | null): TournamentChannelIds {
    const permanent = this.permanent!;
    const lfg = this.lfgChannel && this.guild.channels.cache.has(this.lfgChannel.id) ? this.lfgChannel.id : null;
    return {
      weeklyChannelId: permanent.weekly.id,
      councilChannelId: permanent.council.id,
      loungeVoiceId: permanent.lounge.id,
      councilVoiceId: permanent.councilVoice.id,
      lfgChannelId: lfg,
      matchCategoryId,
    };
  }

  /** Writes the ids of the permanent channels into the meta when one of them was recreated. */
  private async syncChannelIds(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    if (!this.permanent) return snapshot;
    const differs = (meta: ServiceMeta): boolean => {
      const wanted = this.channelIds(meta.channels.matchCategoryId);
      return (Object.keys(wanted) as Array<keyof TournamentChannelIds>).some(
        (key) => wanted[key] !== meta.channels[key],
      );
    };
    if (!differs(snapshot.meta)) return snapshot;
    return this.mutate(snapshot.record.id, (meta) => {
      if (!differs(meta)) return null;
      const channels = this.channelIds(meta.channels.matchCategoryId);
      // The status message went with its channel.
      const moved = channels.weeklyChannelId !== meta.channels.weeklyChannelId;
      return { ...meta, channels, statusMessageId: moved ? null : meta.statusMessageId };
    });
  }

  /** The transitions that are due by the clock. */
  private async advancePhase(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const now = this.clock.now();
    let current = snapshot;
    if (current.meta.phase === 'registration' && now >= current.meta.checkinOpensAt) {
      current = await this.mutate(current.record.id, (meta) =>
        meta.phase === 'registration' && now >= meta.checkinOpensAt ? { ...meta, phase: 'checkin' } : null,
      );
      if (current.meta.phase === 'checkin') {
        console.log(`Tournament ${current.record.name} (${current.record.id}): check-in is open`);
      }
    }
    if (current.meta.phase === 'checkin' && now >= current.meta.startAt) {
      current = await this.onStartDue(current);
    }
    return current;
  }

  /**
   * STAGE 2 PLUGS IN HERE. Called by every tick while the tournament is in `checkin` and its start time has
   * passed: check-in closes now. Stage 2 has to (in one `mutate`, so that it happens once): drop who did not check
   * in, decide between running and cancelling (fewer than `minTeams` teams: cancel through the same path as
   * `cancel()`), draft the teams, append the core's `teamsFinalised` / `layoutFrozen` events, set
   * `meta.phase = 'running'` and hand over to the encounter runner.
   *
   * Stage 1 only closes the sign-up (signUpOpen() is false from the start time on, the buttons are disabled) and
   * leaves the tournament in `checkin` until an administrator cancels it.
   */
  private async onStartDue(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const key = `start:${snapshot.record.id}`;
    if (!this.reported.has(key)) {
      this.reported.add(key);
      console.log(
        `Tournament ${snapshot.record.name} (${snapshot.record.id}): the start time has passed; ` +
          'the sign-up is closed, running it is not built yet',
      );
    }
    return snapshot;
  }

  /** Keeps `record.phase` (the store's cache, which lists read) equal to the phase in the meta. */
  private async syncCachedPhase(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const { record, meta } = snapshot;
    if (record.phase === meta.phase) return snapshot;
    const result = await this.store.appendEvents(record.id, record.eventCount, [], {
      status: 'active',
      phase: meta.phase,
      updatedAt: this.clock.now(),
    });
    // Somebody appended in between: their append wrote the cache, or the next tick does.
    if (!result.ok) return snapshot;
    return this.remember({ record: { ...record, phase: meta.phase }, meta })!;
  }

  // --- the status message ------------------------------------------------------------------------------------------

  private weeklyChannel(meta: ServiceMeta): TextChannel | null {
    return (this.guild.channels.cache.get(meta.channels.weeklyChannelId) as TextChannel | undefined) ?? null;
  }

  /**
   * Attaches to the stored status message, or posts a new one (and stores its id) when there is none or it was
   * deleted. When Discord cannot be reached the stored id is kept and the next tick tries again.
   */
  private async ensureStatusMessage(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const { record, meta } = snapshot;
    const channel = this.weeklyChannel(meta);
    if (!channel) return snapshot;

    if (meta.statusMessageId) {
      try {
        const message = await channel.messages.fetch(meta.statusMessageId);
        this.attach(message);
        return snapshot;
      } catch (error) {
        if (errorCode(error) !== UNKNOWN_MESSAGE) {
          console.error(`Could not fetch the status message of tournament ${record.id}:`, error);
          return snapshot;
        }
        console.log(`The status message of tournament ${record.id} was deleted; posting a new one`);
      }
    }

    // A message that was posted but whose id could not be stored is not posted a second time.
    let message = this.unsavedStatusMessage?.tournamentId === record.id ? this.unsavedStatusMessage.message : null;
    if (!message) {
      const payload = renderStatus(record, meta, this.clock.now());
      message = await channel.send(payload);
      this.unsavedStatusMessage = { tournamentId: record.id, message };
      this.attach(message);
      this.lastRendered = JSON.stringify(payload);
    }
    const messageId = message.id;
    const stored = await this.mutate(record.id, (current) => ({ ...current, statusMessageId: messageId }));
    this.unsavedStatusMessage = null;
    return stored;
  }

  private attach(message: Message): void {
    if (this.statusMessage?.id === message.id && this.updater) return;
    this.updater?.destroy();
    this.statusMessage = message;
    this.updater = new MessageUpdater(message);
    this.lastRendered = null;
  }

  private detach(): void {
    this.updater?.destroy();
    this.updater = null;
    this.statusMessage = null;
    this.lastRendered = null;
    this.active = null;
  }

  /** Shows the tournament as last seen in its status message (debounced; nothing happens when nothing changed). */
  private render(): void {
    if (!this.active || !this.updater || this.stopped) return;
    if (this.statusMessage?.id !== this.active.meta.statusMessageId) return;
    const payload = renderStatus(this.active.record, this.active.meta, this.clock.now());
    const signature = JSON.stringify(payload);
    if (signature === this.lastRendered) return;
    this.lastRendered = signature;
    this.updater.update(payload);
  }

  /** Edits the status message right away (the final state of a tournament must not depend on a timer). */
  private async renderNow(snapshot: TournamentSnapshot): Promise<void> {
    if (!this.statusMessage || this.statusMessage.id !== snapshot.meta.statusMessageId) return;
    this.updater?.destroy();
    const payload = renderStatus(snapshot.record, snapshot.meta, this.clock.now());
    try {
      await this.statusMessage.edit(payload);
      this.lastRendered = JSON.stringify(payload);
    } catch (error) {
      console.error(`Could not update the status message of tournament ${snapshot.record.id}:`, error);
    }
  }

  // --- announcements and DMs ---------------------------------------------------------------------------------------

  /**
   * Posts the announcements that are due and not posted yet, and stores the ids of the posts. A post that fails is
   * tried again with the next tick (a few times); one whose channel does not exist is recorded as skipped.
   */
  private async postAnnouncements(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const { record, meta } = snapshot;
    const due: AnnouncementKind[] = [];
    if (meta.phase === 'registration' || meta.phase === 'checkin') due.push('created');
    if (meta.phase === 'checkin') due.push('checkin');
    if (meta.phase === 'cancelled') due.push('cancelled');

    const posted: Partial<Record<AnnouncementKind, AnnouncementState>> = {};
    const post = async (
      kind: AnnouncementKind,
      key: keyof AnnouncementState,
      channelId: string | null,
      content: () => string,
      roleId: string | null = null,
    ): Promise<void> => {
      if (meta.announcements[kind]?.[key] !== undefined) return;
      const channel = channelId ? (this.guild.channels.cache.get(channelId) as TextChannel | undefined) : undefined;
      const note = (value: string | null): void => {
        posted[kind] = { ...posted[kind], [key]: value };
      };
      if (!channel) return note(null);
      const failureKey = `${record.id}:${kind}:${key}`;
      try {
        const message = await channel.send({
          content: content(),
          allowedMentions: roleId ? { roles: [roleId] } : { parse: [] },
        });
        note(message.id);
      } catch (error) {
        const failures = (this.announcementFailures.get(failureKey) ?? 0) + 1;
        this.announcementFailures.set(failureKey, failures);
        console.error(`Could not post the ${kind} announcement of tournament ${record.id} (${key}):`, error);
        if (errorCode(error) === UNKNOWN_CHANNEL || failures >= MAX_ANNOUNCEMENT_ATTEMPTS) {
          alertAdmins(`TOURNAMENT ANNOUNCEMENT NOT POSTED: ${kind} of ${record.name} in <#${channel.id}>`, error);
          note(null);
        }
      }
    };

    const { weeklyChannelId, lfgChannelId } = meta.channels;
    for (const kind of due) {
      if (kind === 'created') {
        // In the weekly channel the status message is the announcement.
        const role = this.gamemode.pingRole
          ? this.guild.roles.cache.find((candidate) => candidate.name === this.gamemode.pingRole)
          : undefined;
        await post(
          kind,
          'lfgMessageId',
          lfgChannelId,
          () => createdAnnouncement(record, meta, role?.id ?? null),
          role?.id,
        );
      } else if (kind === 'checkin') {
        await post(kind, 'weeklyMessageId', weeklyChannelId, () => checkinAnnouncement(record, meta, 'weekly'));
        await post(kind, 'lfgMessageId', lfgChannelId, () => checkinAnnouncement(record, meta, 'lfg'));
      } else {
        await post(kind, 'weeklyMessageId', weeklyChannelId, () => cancelledAnnouncement(record, meta));
        await post(kind, 'lfgMessageId', lfgChannelId, () => cancelledAnnouncement(record, meta));
      }
    }
    if (Object.keys(posted).length === 0) return snapshot;
    return this.mutate(record.id, (current) => {
      const announcements = { ...current.announcements };
      for (const kind of Object.keys(posted) as AnnouncementKind[]) {
        // What is stored already wins: it was posted.
        announcements[kind] = { ...posted[kind], ...announcements[kind] };
      }
      return { ...current, announcements };
    });
  }

  /** Tells the players whom somebody else's sign-up or withdrawal moved, see NOTICE_SETTLE_MS. */
  private async sendNotices(snapshot: TournamentSnapshot): Promise<void> {
    const { record, meta } = snapshot;
    if (meta.phase !== 'registration' && meta.phase !== 'checkin') return;
    const now = this.clock.now();
    const rules = capacityRulesOf(record);
    const notices = pendingNotices(meta, rules, now, NOTICE_SETTLE_MS);
    if (notices.length === 0) return;

    // At most once: what they are told is stored before the DMs go out.
    const wasEnrolled = new Set(
      notices.filter((n) => meta.enrolments[n.playerId]?.notified === 'enrolled').map((n) => n.playerId),
    );
    const marked = await this.mutate(record.id, (current) => {
      const still = pendingNotices(current, rules, now, NOTICE_SETTLE_MS).map((notice) => notice.playerId);
      if (still.length === 0) return null;
      const roster = markNotified(current, still);
      return { ...current, enrolments: roster.enrolments };
    });
    const view = rosterOf(marked.record, marked.meta);
    for (const notice of notices) {
      const enrolment = marked.meta.enrolments[notice.playerId];
      if (!enrolment || enrolment.notified !== notice.status) continue;
      if (notice.status === 'enrolled') {
        await this.dm(notice.playerId, TEXT.promotedDm(record.name, meta.startAt));
      } else if (wasEnrolled.has(notice.playerId)) {
        await this.dm(notice.playerId, TEXT.demotedDm(record.name, notice.waitlistPosition, view));
      } else {
        await this.dm(notice.playerId, TEXT.waitlisted(record.name, notice.waitlistPosition, view));
      }
    }
  }

  /** A DM, best effort: closed DMs or a user who is gone are only logged. Never throws. */
  private async dm(userId: string, content: string): Promise<boolean> {
    try {
      const user = await this.client.users.fetch(userId);
      await user.send({ content, allowedMentions: { parse: [] } });
      return true;
    } catch (error) {
      console.log(`Could not DM ${userId} about a tournament: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  // --- the store ---------------------------------------------------------------------------------------------------

  private remember(snapshot: TournamentSnapshot): TournamentSnapshot {
    if (snapshot.record.gamemodeId !== this.gamemode.id) return snapshot;
    if (snapshot.record.status === 'active') {
      const appeared = this.active === null;
      this.active = snapshot;
      if (appeared) this.onActive?.();
    } else if (this.active?.record.id === snapshot.record.id) this.active = null;
    return snapshot;
  }

  /**
   * THE way the meta of a tournament is changed. Loads the tournament, gives `change` its meta (a copy in the
   * current layout) and stores what it returns, provided nobody else wrote in between (the store's optimistic
   * `metaVersion`); if somebody did, everything is done again on the fresh data. `change` returns null when there
   * is nothing to write, and must not have side effects: it can run several times.
   *
   * Callers hold the service's lock, which rules conflicts out within this process; the retry is for everything
   * else (another process, a write whose reply got lost). A rejected store call rejects this too: the caller then
   * knows the change was not (verifiably) stored.
   */
  private async mutate(
    tournamentId: string,
    change: (meta: ServiceMeta, record: TournamentRecord) => ServiceMeta | null,
  ): Promise<TournamentSnapshot> {
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const loaded = await this.store.load(tournamentId);
      if (!loaded) throw new TournamentGoneError(tournamentId);
      const { record } = loaded;
      const meta = parseMeta(record.meta);
      const next = change(meta, record);
      if (next === null) return this.remember({ record, meta });
      const stored = toStoredMeta(next);
      const result = await this.store.updateMeta(tournamentId, record.metaVersion, stored, this.clock.now());
      if (result.ok) {
        return this.remember({
          record: { ...record, meta: stored, metaVersion: result.value.metaVersion },
          meta: parseMeta(stored),
        });
      }
      if (result.error.code !== 'conflict') throw new TournamentGoneError(tournamentId);
    }
    throw new Error(`tournament ${tournamentId}: its data kept changing, gave up after ${MAX_WRITE_ATTEMPTS} attempts`);
  }

  /**
   * `mutate` for code outside this class (the later stages): changes the meta of a tournament under the service's
   * lock, so in order with the clicks and the tick, and shows the result on the status message. Not to be called
   * from code that already holds the lock (the tick's steps): the lock is not reentrant.
   */
  async change(
    tournamentId: string,
    change: (meta: ServiceMeta, record: TournamentRecord) => ServiceMeta | null,
  ): Promise<TournamentSnapshot> {
    const snapshot = await this.lock.runExclusive(() => this.mutate(tournamentId, change));
    this.render();
    return snapshot;
  }

  // --- the debug summary -------------------------------------------------------------------------------------------

  /** Everything about the tournament of this gamemode that helps when something looks wrong, as one message. */
  async info(): Promise<string> {
    const record = await this.store.findActiveByGamemode(this.gamemode.id);
    if (!record) {
      const [last] = await this.store.listRecent(this.gamemode.id, 1);
      return (
        `**${this.gamemode.displayName}** has no active tournament.` +
        (last
          ? ` The last one was **${plainName(last.name, MAX_NAME_LENGTH)}** (${last.status}, id \`${last.id}\`).`
          : '')
      );
    }
    let meta: ServiceMeta;
    try {
      meta = parseMeta(record.meta);
    } catch (error) {
      return `**${plainName(record.name, MAX_NAME_LENGTH)}** (id \`${record.id}\`) cannot be read: ${String(error)}`;
    }
    const settings = settingsOf(record);
    const view = rosterOf(record, meta);
    const local = (at: number): string =>
      `${discordTime(at, 'f')} · \`${formatLocalDateTime(at, meta.timezone)} ${meta.timezone}\``;
    const announcement = (kind: AnnouncementKind): string => {
      const state = meta.announcements[kind];
      const show = (value: string | null | undefined): string =>
        value === undefined ? 'not yet' : (value ?? 'skipped');
      return `weekly ${show(state?.weeklyMessageId)}, lfg ${show(state?.lfgMessageId)}`;
    };
    const withdrawn = Object.values(meta.enrolments).filter((enrolment) => enrolment.status === 'withdrawn').length;
    const removed = Object.values(meta.enrolments).filter((enrolment) => enrolment.status === 'removed').length;
    return [
      `**${plainName(record.name, MAX_NAME_LENGTH)}** · ${record.kind}${record.number !== undefined ? ` #${record.number}` : ''} · ` +
        `${settings.rated ? 'rated' : 'unrated'} · teams of ${settings.teamSize}, at least ${settings.minTeams} teams`,
      `id \`${record.id}\` · slug \`${record.slug}\` · gamemode \`${record.gamemodeId}\``,
      `status \`${record.status}\` · phase \`${meta.phase}\` (cached \`${record.phase}\`) · meta v${meta.v}, ` +
        `version ${record.metaVersion} · ${record.eventCount} events`,
      `start: ${local(meta.startAt)}`,
      `check-in opens: ${local(meta.checkinOpensAt)} (${meta.checkinMinutes} min before)`,
      `created: ${discordTimeWithRelative(record.createdAt)} by ${meta.createdBy === 'system' ? 'the bot' : `<@${meta.createdBy}>`}`,
      `players: ${view.enrolled.length} enrolled (${plural(view.capacity.teamCount, 'team')}), ${view.waitlist.length} waiting, ` +
        `${withdrawn} withdrawn, ${removed} removed · can run: ${view.capacity.canStart ? 'yes' : 'no'}`,
      `channels: weekly <#${meta.channels.weeklyChannelId}> · council <#${meta.channels.councilChannelId}> · ` +
        `voice <#${meta.channels.loungeVoiceId}> / <#${meta.channels.councilVoiceId}> · ` +
        `lfg ${meta.channels.lfgChannelId ? `<#${meta.channels.lfgChannelId}>` : 'none'} · ` +
        `match category ${meta.channels.matchCategoryId ? `\`${meta.channels.matchCategoryId}\`` : 'none'}`,
      `status message: ${meta.statusMessageId ? `\`${meta.statusMessageId}\`` : 'not posted'}`,
      `announcements: created (${announcement('created')}) · check-in (${announcement('checkin')})`,
    ].join('\n');
  }
}
