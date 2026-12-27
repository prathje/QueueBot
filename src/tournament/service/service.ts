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
import {
  ActionRowBuilder,
  ButtonBuilder,
  CategoryChannel,
  Client,
  Guild,
  GuildMember,
  Message,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  UserSelectMenuBuilder,
  TextChannel,
  VoiceChannel,
} from 'discord.js';
import { v4 as uuidv4 } from 'uuid';
import { alertAdmins } from '../../services/admin_alerts';
import type { MatchExtraAccess } from '../../services/match_handler';
import type { GamemodeConfig } from '../../types';
import { cancelTournament, finaliseTeams, freezeLayout, recordNoShow } from '../commands';
import { inlineName, plainName } from '../format';
import { currentSettings, finalistsByScore, getFinalRanking, getPhase, isShort } from '../queries';
import { teamLabel } from './council_render';
import { applyEvents, replay } from '../reducer';
import { resolveSettings, validateSettingsPatch } from '../settings';
import type { TournamentKind, TournamentRecord, TournamentStore } from '../storage/types';
import type {
  GameResult,
  GameScore,
  SettingsPatch,
  TournamentConfig,
  TournamentEvent,
  TournamentState,
} from '../types';
import {
  createMatchCategory,
  ensurePermanentChannel,
  ensurePermanentChannels,
  fetchMember,
  hasRoomForMatch,
  isCouncilMember,
  KnownChannelIds,
  lookUpMember,
  openToEveryone,
  PermanentChannelKey,
  PermanentChannels,
  removeMatchCategory,
  repairCouncilChannel,
  syncCouncilVoice,
} from './channels';
import { appendToLog, EventBatch, loadLog } from './core_log';
import {
  CONSOLE_ROOTS,
  CouncilDesk,
  CouncilInteraction,
  LogDecision,
  MetaDecision,
  memberOf,
  NOT_COUNCIL,
  Panel,
  PLACE_ACTION,
  RefusedError,
} from './council';
import { setCheckin } from './check_ins';
import { dueReminder, nextReminderAt, reminderDm } from './reminders';
import { beforeStart, MIN_NOTICE_MINUTES, moveStart, startTimesOf } from './start_times';
import { withAction } from './undo';
import { withFollowUp } from './cycle_data';
import {
  activeEnrolments,
  applyEnrolment,
  Enrolment,
  EnrolmentResult,
  isActive,
  markNotified,
  pendingNotices,
  resettle,
} from './enrolment';
import {
  canvasImages,
  ImageFile,
  ImageSet,
  overviewImages,
  registrationImages,
  TournamentImageRenderer,
} from './images';
import { Clicks } from '../../utils/clicks';
import { ServiceLock } from './lock';
import {
  DEFAULT_CHECKIN_MINUTES,
  DEFAULT_START_GRACE_MINUTES,
  MAX_CHECKIN_MINUTES,
  MAX_START_GRACE_MINUTES,
  MAX_NAME_LENGTH,
  MAX_START_AHEAD_MS,
  MAX_START_NOW_MINUTES,
  MAX_TEAM_SIZE,
} from './limits';
import {
  AnnouncementKind,
  AnnouncementState,
  CheckinRecord,
  closesAt,
  graceMinutesOf,
  matchCategoryIds,
  MetaVersionError,
  newMeta,
  parseMeta,
  ServiceMeta,
  toStoredMeta,
  TournamentChannelIds,
} from './meta';
import {
  cancelledAnnouncement,
  capacityRulesFrom,
  capacityRulesOf,
  checkinAnnouncement,
  completedAnnouncement,
  rankingLines,
  createdAnnouncement,
  nextActionText,
  plural,
  postponedAnnouncement,
  renderStatus,
  rosterOf,
  RunView,
  settingsOf,
  signUpOpen,
  sizeAnnouncement,
  sizeDms,
  startedAnnouncement,
  decidedLines,
  TEXT,
  withdrawConfirmRow,
} from './render';
import { countElection, electionOf } from './election';
import { councilRule, Eligibility } from './eligibility';
import { AccessDesk } from './access_desk';
import { accessTodoOf } from './access_record';
import { RuleDesk } from './rule_desk';
import { ScorableGame, SCORE_TEXT, isUnusual, scoreEntry, scoreForm, sideOf, typedScore } from './scores';
import { chosenMaps, mapVotersOf } from './map_vote';
import { customIdsOf, OwnPosts } from './own_posts';
import { ElectionView, electionViewOf, seatsOf, withElection } from './seat_record';
import { buttonId } from './ids';
import { looksOurs, SeatAccess } from './seats';
import { PlayerDesk } from './player_desk';
import { PLAYER_TEXT } from './player_render';
import { keptOutOf } from './queue_hold';
import type { TournamentPorts } from './ports';
import { howToDecide, TournamentRunner, votesText, WithdrawalKind, WithdrawalResult } from './runner';
import { withSimPorts } from './sim_ports';
import { activeSims, addSims, isUnrated, MAX_SIMS, orderMiss, playAlong, SimsMeta, simsOf, withdrawSims } from './sims';
import {
  buildTeams,
  canStillBeDecided,
  closeCheckIn,
  gameDurationText,
  hasSomethingLeft,
  participantsOf,
  runSettingsOf,
  knownMapsOf,
} from './running';
import { EditOutcome, isGone, renderImages, StatusMessage, StatusView, uploadOf } from './status_message';
import { DEFAULT_TIMEZONE, discordTime, discordTimeWithRelative, formatLocalDateTime, isValidTimeZone } from './time';
import {
  AUTO_SMALL,
  canBeAuto,
  decideAtCheckin,
  describeSize,
  fallBack,
  mapSelectionFor,
  modeOf,
  SizeEffect,
  sizeForLog,
  sizesOf,
  TeamSizeMode,
} from './team_size';
import { settleTeams, teamById } from './teams';
import { isTestPlayer, mention, testPlayerId, testPlayerName } from '../../utils/test_players';
import { forEachBounded, withTimeout } from '../../utils/timeout';
import { DEFAULT_WEEKLY_NAME, enrolVoters, weeklyName } from './weekly';
import { WATCH_MS, WeeklyCycle, WeeklyOrder } from './weekly_cycle';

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
  /** What running a tournament needs from the rest of the bot: matches, the queue block, ratings. */
  ports: TournamentPorts;
  /** Draws the pictures of the status message. Default: node-canvas, where it is installed. */
  images?: TournamentImageRenderer;
  /** Administrators may fill unrated tournaments with simulated players, see sims.ts. Default: they may not. */
  testPlayers?: boolean;
}

export interface CreateTournamentInput {
  kind: TournamentKind;
  /** Manual tournaments only; a weekly one is named "<short name> Weekly #N". */
  name?: string;
  /** Epoch milliseconds. */
  startAt: number;
  teamSize?: number;
  /** auto: teams of two, or of three if there are enough players, see team_size.ts. Default: what the gamemode says. */
  teamSizeMode?: TeamSizeMode;
  rated?: boolean;
  /** How long before the start check-in opens. */
  checkinMinutes?: number;
  /** How long after the start check-in closes and the first matches start. */
  graceMinutes?: number;
  /** The time zone the start was given in (only shown, `startAt` is absolute). */
  timezone?: string;
  /** User id of the administrator, or 'system'. */
  createdBy: string;
}

/** What only the weekly cycle says about a new tournament. */
interface WeeklyExtras {
  /** An id that is fixed beforehand, so that the same tournament cannot be created twice. */
  id?: string;
  /** Who is signed up from the start, in this order. */
  voters?: string[];
  base?: SettingsPatch;
}

/** What `/tournament_test_sim` can make a simulated player do. */
export const SIM_ACTIONS = ['miss_ready', 'refuse_vote', 'vote_again', 'withdraw', 'remove'] as const;
export type SimAction = (typeof SIM_ACTIONS)[number];

const simLabel = (who: string): string => (isTestPlayer(who) ? mention(who) : who);
const SIM_TEXT = {
  off:
    'Simulated players are switched off on this bot. For a test server: set `TOURNAMENT_TEST_PLAYERS=1` in its ' +
    'environment and start it again.',
  rated: (name: string): string =>
    `**${inlineName(name, 100)}** is rated: simulated players only play in an unrated tournament. Create one with ` +
    '`/tournament_create … rated:False`.',
  closed: (name: string): string =>
    `The sign-up of **${inlineName(name, 100)}** is over: simulated players can only join or be removed before the start.`,
  tooMany: (known: number): string =>
    `A tournament has at most ${MAX_SIMS} simulated players, and this one had ${known} already.`,
  filled: (added: readonly string[], enrolled: number, teams: number, canStart: boolean): string =>
    `${plural(added.length, 'simulated player')} signed up: ${mention(added[0])}` +
    `${added.length > 1 ? ` to ${mention(added[added.length - 1])}` : ''}. That makes ${plural(enrolled, 'player')} in ` +
    `${plural(teams, 'team')}${canStart ? '.' : ', not enough to start yet.'}\n` +
    'They check in, ready up and vote by themselves. Sign up yourself, then use `/tournament_start_now`. ' +
    '`/tournament_test_sim` makes one of them misbehave.',
  which: 'Say which one with `sim`: the number in its name.',
  unknown: (number: number): string => `There is no ${mention(testPlayerId(number))} in this tournament.`,
  none: 'This tournament has no simulated players. `/tournament_test_fill` signs some up.',
  notAll: 'The tournament is being played: take them out one by one (`sim`), or end it with `/tournament_cancel`.',
  notPlaying: (who: string): string => `${simLabel(who)}: not playing in this tournament (any more).`,
  withdrawn: (who: string): string => `${simLabel(who)}: withdrawn from the tournament.`,
  willMiss: (who: string): string =>
    `${simLabel(who)} will not ready up for its next match that is created. A match that is there already is not affected.`,
  refuses: (who: string): string =>
    `${simLabel(who)}: no votes for a winner until you say \`vote_again\`. A result needs more than half of all players of a match.`,
  votesAgain: (who: string): string => `${simLabel(who)}: voting again.`,
};

export type ServiceResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** What a button does. Later stages add their own with `registerAction`. */
/** The start waits this long at most until the matches of the voters can be counted. */
const START_PATIENCE_MINUTES = 5;
const startPatienceMs = ({ tournament }: GamemodeConfig): number =>
  Math.min(START_PATIENCE_MINUTES, tournament?.weekly?.matchCountPatienceMinutes ?? START_PATIENCE_MINUTES) * 60_000;

/** Everybody whose voice counts before the start: the voters, and who is voted for. */
const votersIn = (meta: ServiceMeta): string[] => [
  ...new Set([...mapVotersOf(meta), ...Object.entries(electionOf(meta).votes).flat()]),
];

export interface ButtonAction {
  /** Only the council (see isCouncil) may press it. */
  councilOnly?: boolean;
  /** Does the work and returns the answer to the (already deferred) click. */
  run(context: ButtonContext): Promise<ButtonReply>;
  /** Also works for a tournament that is over. */
  whenOver?: boolean;
  /** Menus and forms may call it too, not only buttons. */
  anyComponent?: boolean;
  /** The answer is a panel of whoever clicked: a click on a message only they see edits it instead of adding one. */
  ownPanel?: boolean;
  /** A button that opens a form first, see formFor. */
  form?(tournamentId: string, arg: string | undefined, userId: string): ModalBuilder | null;
}

/** A row of a message only its reader sees. */
export type PanelRow =
  | ActionRowBuilder<ButtonBuilder>
  | ActionRowBuilder<StringSelectMenuBuilder>
  | ActionRowBuilder<UserSelectMenuBuilder>;

/** The (ephemeral) answer to a click: a text, or a text with buttons under it (a question to confirm). */
export type ButtonReply =
  | string
  | {
      content: string;
      components: PanelRow[];
    };

export interface ButtonContext {
  interaction: CouncilInteraction;
  tournamentId: string;
  /** What follows the action in the custom id, if anything. */
  arg: string | undefined;
  /** When it was clicked. Every deadline is compared with this and not with the time the bot gets to it. */
  clickedAt: number;
}

/**
 * A player who was moved between the list and the waitlist by somebody else is told by DM once their new status
 * has lasted this long. Somebody signing up and withdrawing in a hurry moves others to and fro; they hear nothing.
 */
export const NOTICE_SETTLE_MS = 60 * 1000;
/** The cached phase of a tournament that was over and goes on, until its meta says so too, see finishReopening. */
const REOPENED = 'reopened';
/** Registration in which nothing was changed for this long is quiet, see TournamentService.wantsFrequentTicks. */
export const QUIET_AFTER_MS = 10 * 60 * 1000;
/** How often a write is tried again when somebody else changed the meta in between. */
const MAX_WRITE_ATTEMPTS = 6;
/**
 * After this many failed attempts something Discord keeps refusing (an announcement, the final edit of the status
 * message, deleting the match category) is given up and the administrators are told: it must not keep a tournament
 * from being closed, and with it the next one from being created.
 */
const MAX_ATTEMPTS = 5;
/** Looking up the display names of the players: this many at a time, and no longer than this in total. */
const NAME_LOOKUPS = 8;
/** The newest election is among the last so many tournaments, or it is stored already. */
const ELECTIONS_BACK = 5;
const NAME_LOOKUP_MS = 5 * 1000;
/** While check-in is open the bot notes this often that it is there, see CheckinRecord. */
const CHECKIN_NOTE_MS = 60 * 1000;
/** No such note for longer than this: the bot was not there (or could not store a check-in, which is the same). */
const CHECKIN_GAP_MS = 2 * 60 * 1000;
/** The tick opens check-in a little late; that is not worth a postponement. */
const CHECKIN_TOLERANCE_MS = 60 * 1000;
/** So many DMs at the same time, and so long for one. */
const DMS_AT_A_TIME = 5;
const DM_MS = 10 * 1000;
/** Reminders: so long for all of them. */
const REMINDERS_MS = 60 * 1000;
/** A postponed start is on a full five minutes. */
const POSTPONED_STEP_MS = 5 * 60 * 1000;
/** After this many automatic postponements the tournament starts with whoever has checked in. */
export const MAX_POSTPONEMENTS = 2;

/** The note of the no-show of a player who checked in and was not in the server any more at the start. */
const LEFT_SERVER = 'left the server before the start';

/** The shutdown waits this long for whoever holds the lock. */
const SHUTDOWN_LOCK_MS = 30 * 1000;

const UNKNOWN_CHANNEL = 10003;
const errorCode = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

/**
 * Runs steps that do not depend on each other: one that fails is logged and does not stop the others. The caller
 * throws the first failure at the end, so that the whole is tried again with the next tick.
 */
class Steps {
  failure: unknown = null;
  failed = false;

  constructor(private readonly what: string) {}

  /** Returns whether the step went through. */
  async run(name: string, work: () => Promise<unknown>): Promise<boolean> {
    try {
      await work();
      return true;
    } catch (error) {
      console.error(`${this.what}: step '${name}' failed:`, error);
      this.note(error);
      return false;
    }
  }

  /** A failure that is logged already. */
  note(error: unknown): void {
    if (!this.failed) this.failure = error;
    this.failed = true;
  }

  throwFailure(): void {
    if (this.failed) throw this.failure;
  }
}

/** The record of the check-in with the time up to `at` accounted for: a long silence of the bot is time it was away. */
function noteCheckin(checkin: CheckinRecord, at: number): CheckinRecord {
  const silent = at - checkin.seenAt;
  if (silent <= 0) return checkin;
  return { ...checkin, seenAt: at, downMs: checkin.downMs + (silent > CHECKIN_GAP_MS ? silent : 0) };
}

/** " until 20:05", where check-in does not simply close at the start. */
const closing = (meta: ServiceMeta): string =>
  graceMinutesOf(meta) > 0 ? ` until ${discordTime(closesAt(meta), 't')}` : '';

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
  weeklyName(gamemode.tournament?.weekly?.nameTemplate ?? DEFAULT_WEEKLY_NAME, shortNameOf(gamemode), number);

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

const SIZE_TEXT = {
  notAuto: 'An automatic team size needs a queue for teams of two and one for teams of three in this gamemode.',
  enough: (players: number): string => `${plural(players, 'player')} signed up when check-in opened`,
  tooFew: (players: number): string => `only ${plural(players, 'player')} checked in`,
};

/** The record with this meta, for what goes by the record alone (the settings). */
const withMeta = (record: TournamentRecord, meta: ServiceMeta): TournamentRecord => ({
  ...record,
  meta: toStoredMeta(meta),
});

function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'tournament';
}

/** The lock is not held longer than this for a category that is being created. */
const CATEGORY_WAIT_MS = 10 * 1000;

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
  private readonly lock: ServiceLock;
  private permanent: PermanentChannels | null = null;
  /** The active tournament as last read from or written to the store. A copy for rendering, never the truth. */
  private active: TournamentSnapshot | null = null;
  /** The status message in Discord: what it shows, and the edits. */
  private readonly status: StatusMessage;
  /** Ids of status messages that turned out not to exist any more (the client's cache may still have them). */
  private readonly goneMessages = new Set<string>();
  /** A status message that is posted but not stored yet, see ensureStatusMessage. */
  private unsavedStatusMessage: { tournamentId: string; message: Message } | null = null;
  /** A match category that is created but not stored yet: used (and stored) the next time, not created again. */
  private unsavedCategory: { tournamentId: string; id: string } | null = null;
  /** The category that is being created right now. */
  private newCategory: { tournamentId: string; request: Promise<CategoryChannel> } | null = null;
  private readonly actions = new Map<string, ButtonAction>();
  /** Failed attempts at things that are given up at some point, see MAX_ATTEMPTS. Only spares retries. */
  private readonly attempts = new Map<string, number>();
  /**
   * Announcements that are posted but whose ids are not stored yet (the store failed), by tournament, kind and
   * channel: they are stored with the next tick, not posted again.
   */
  private readonly postedIds = new Map<string, string | null>();
  /** Tournaments the administrators were already told about (a meta from a newer bot, a start that is due). */
  private readonly reported = new Set<string>();
  private readonly images: TournamentImageRenderer;
  /** The final pictures of a tournament that is over, drawn outside the lock; `drawn` is unset meanwhile. */
  private finalImages: { tournamentId: string; drawn?: ImageFile[] | null } | null = null;
  /** The display names the bot has seen last (from clicks and lookups). Only for texts and pictures. */
  private readonly displayNames = new Map<string, string>();
  private readonly testPlayers: boolean;
  /** The clicks that are being worked on: their order, and what has to be waited for at a deadline. */
  readonly clicks = new Clicks();
  private stopped = false;
  /** When the active tournament was last changed (or found) and when a tick last failed, see wantsFrequentTicks. */
  private busyAt = 0;
  /** The last tick threw: whether there is a tournament to watch is not known, so the next tick comes soon. */
  private tickFailed = false;
  private readonly ports: TournamentPorts;
  /** Runs the encounters of the tournament that is being played, see runner.ts. */
  private readonly runner: TournamentRunner;
  /** The core's state of the running tournament as last seen, for the status message. A copy, never the truth. */
  private runState: { tournamentId: string; state: TournamentState } | null = null;
  /** The council's console, menus and audit log, see council.ts. */
  private readonly desk: CouncilDesk;
  /**
   * The tournament the council channel is about: the active one, or the newest while there is none. undefined: not
   * looked up yet (after a start of the bot).
   */
  private deskId: string | null | undefined = undefined;
  /** The access of the elected council members, see seats.ts. */
  private readonly seatAccess = new SeatAccess();
  /** What a tournament that is over says about its election may have changed (or is not known, after a start). */
  private electionsStale = true;
  /** For finding posts whose ids got lost when the bot went down. */
  private readonly own: OwnPosts;
  /** The length of the log whose settings are known to be in the meta, see syncSettings. */
  private settingsChecked: { tournamentId: string; events: number } | null = null;
  /** The time poll of the weekly tournament and what comes of it, see weekly_cycle.ts. */
  private readonly weekly: WeeklyCycle;
  private readonly eligibility: Eligibility;
  private readonly rules: RuleDesk;
  private readonly access: AccessDesk;
  /** Whether there may be follow-ups, see FollowUp. After a start of the bot that is not known. */
  private followUpsLeft = true;
  /** A step was asked for (a match ended) and waits for the lock; more requests add nothing. */
  private kickQueued = false;

  constructor(options: TournamentServiceOptions) {
    this.client = options.client;
    this.guild = options.guild;
    this.category = options.category;
    this.gamemode = options.gamemode;
    this.lfgChannel = options.lfgChannel;
    this.store = options.store;
    this.clock = options.clock ?? systemClock;
    this.onActive = options.onActive ?? null;
    this.lock = new ServiceLock(`tournaments of ${options.gamemode.id}`);
    this.images = options.images ?? canvasImages;
    this.status = new StatusMessage((messageId) => {
      this.goneMessages.add(messageId);
      this.lock.detached(() => this.kick());
    });

    this.own = new OwnPosts(() => this.client.user?.id);
    this.actions.set('enrol', { run: (context) => this.handleSignUp(context, 'enrol') });
    this.actions.set('withdraw', { run: (context) => this.handleSignUp(context, 'withdraw') });
    this.actions.set('refresh', { run: (context) => this.handleRefresh(context) });
    this.actions.set('checkin', { run: (context) => this.handleCheckIn(context, true) });
    this.actions.set('uncheck', { run: (context) => this.handleCheckIn(context, false) });
    this.actions.set('mymatch', { run: (context) => this.handleMyMatch(context) });
    this.actions.set('drop', { run: (context) => this.handleDrop(context, false) });
    this.actions.set('dropyes', { run: (context) => this.handleDrop(context, true) });

    const council = (run: ButtonAction['run']): ButtonAction => ({
      councilOnly: true,
      whenOver: true,
      anyComponent: true,
      run,
    });
    for (const root of CONSOLE_ROOTS) {
      this.actions.set(
        `c_${root}`,
        council(({ interaction, tournamentId }) => this.desk.start(interaction.user.id, tournamentId, root)),
      );
    }
    this.actions.set(
      'c_log',
      council(({ tournamentId, arg }) => this.desk.log(tournamentId, /^\d{1,4}$/.test(arg ?? '') ? Number(arg) : 0)),
    );
    this.actions.set(
      'undo',
      council(({ interaction, tournamentId, arg }) => this.desk.startUndo(interaction.user.id, tournamentId, arg)),
    );
    this.actions.set(
      PLACE_ACTION,
      council(({ interaction, tournamentId, arg }) => this.desk.startPlace(interaction.user.id, tournamentId, arg)),
    );
    this.actions.set(
      'cf',
      council(({ interaction, tournamentId, arg }) => this.desk.step(interaction, tournamentId, arg)),
    );

    this.eligibility = new Eligibility({
      ratedQueueMatches: (playerId, atMost) => this.ports.ratedQueueMatches(playerId, atMost),
    });
    const players = new PlayerDesk({
      eligibility: this.eligibility,
      minimumIn: (tournamentId) => (this.active?.record.id === tournamentId ? this.minimumIn(this.active) : 0),
      guild: this.guild,
      knownMaps: (teamSize) => knownMapsOf(this.gamemode, teamSize),
      now: () => this.clock.now(),
      change: (tournamentId, change) => this.change(tournamentId, change),
      read: async (tournamentId) => {
        const loaded = await this.store.load(tournamentId);
        return loaded && { record: loaded.record, meta: parseMeta(loaded.record.meta) };
      },
      lookUpMember: (playerId) => lookUpMember(this.guild, playerId),
      lookUpNames: (playerIds) => this.lookUpNames(playerIds),
      dmLater: (playerIds, content) => this.dmLater(playerIds, content),
    });
    for (const [name, action] of Object.entries(players.actions())) this.actions.set(name, action);

    const poll = { whenOver: true };
    this.actions.set('pv', {
      ...poll,
      anyComponent: true,
      run: async (context) => {
        const { interaction } = context;
        this.rememberName(interaction);
        if (!interaction.isStringSelectMenu()) return TEXT.unknownAction;
        const slots = interaction.values.map((value) => (/^\d{1,2}$/.test(value) ? Number(value) : NaN));
        return this.weekly.handleVote(context, slots);
      },
    });
    this.actions.set('pm', { ...poll, run: (context) => this.weekly.handleVote(context, null) });
    this.actions.set('px', { ...poll, run: (context) => this.weekly.handleVote(context, []) });
    this.actions.set('sc', {
      whenOver: true,
      form: (tournamentId, matchId, userId) => {
        const game = this.runner.scorableGame(tournamentId, matchId);
        return game && sideOf(game, null, userId) ? scoreForm(game) : null;
      },
      run: async ({ tournamentId, arg }) =>
        this.runner.scorableGame(tournamentId, arg) ? SCORE_TEXT.notYours : SCORE_TEXT.gone,
    });
    this.actions.set('sf', { whenOver: true, anyComponent: true, run: (context) => this.handleScore(context) });
    this.actions.set('pc', {
      ...poll,
      anyComponent: true,
      ownPanel: true,
      run: (context) => this.weekly.handleClose(context),
    });
    this.actions.set('pu', {
      ...poll,
      anyComponent: true,
      councilOnly: true,
      run: (context) => this.weekly.handleUndo(context),
    });

    this.weekly = new WeeklyCycle({
      client: this.client,
      guild: this.guild,
      gamemode: this.gamemode,
      mode: shortNameOf(this.gamemode),
      store: this.store,
      now: () => this.clock.now(),
      clicksWaiting: (deadline) => this.clicks.waiting(deadline, this.clock.now()),
      teamSize: () => (this.weeklySizeMode() === 'auto' ? AUTO_SMALL : defaultTeamSize(this.gamemode)),
      teamSizeMode: () => this.weeklySizeMode(),
      weeklyChannel: () => this.permanentWeekly(),
      councilChannel: () => this.councilChannel(),
      own: this.own,
      postDecisions: () => this.desk.requestCycle(),
      eligibility: this.eligibility,
      mayDecide: (interaction) => isCouncilMember(this.councilChannel(), memberOf(this.guild, interaction)),
      isAdmin: (interaction) =>
        memberOf(this.guild, interaction)?.permissions.has(PermissionFlagsBits.Administrator) ?? false,
      locked: (work) => this.lock.runExclusive(work),
      detached: (start) => this.lock.detached(start),
      lookUpMember: (playerId) => lookUpMember(this.guild, playerId),
      createWeekly: (order) => this.createWeekly(order),
      loadTournament: async (id) => {
        const loaded = await this.store.load(id);
        return loaded && { record: loaded.record, meta: parseMeta(loaded.record.meta) };
      },
      dmLater: (playerIds, content) => this.dmLater(playerIds, content),
      kick: () => this.kick(),
    });

    this.rules = new RuleDesk({
      gamemode: this.gamemode,
      now: () => this.clock.now(),
      read: () => this.weekly.read(),
      change: (change) => this.lock.runExclusive(() => this.weekly.mutate(change)),
      mayDecide: (interaction) => isCouncilMember(this.councilChannel(), memberOf(this.guild, interaction)),
      decided: () => {
        this.desk.requestCycle();
        this.weekly.render();
      },
    });
    for (const [name, action] of Object.entries(this.rules.actions())) this.actions.set(name, action);
    this.access = new AccessDesk({
      channel: () => this.councilChannel(),
      botId: () => this.client.user?.id,
      now: () => this.clock.now(),
      read: () => this.weekly.read(),
      mutate: (change) => this.weekly.mutate(change),
      locked: (work) => this.lock.runExclusive(work),
      isAdmin: (interaction) =>
        memberOf(this.guild, interaction)?.permissions.has(PermissionFlagsBits.Administrator) ?? false,
      tournamentName: async (id) => (await this.store.load(id))?.record.name ?? null,
      lookUpMember: (playerId) => lookUpMember(this.guild, playerId),
      decided: () => {
        this.desk.requestCycle();
        this.lock.detached(() => this.kick());
      },
    });
    for (const [name, action] of Object.entries(this.access.actions())) this.actions.set(name, action);

    this.ports = withSimPorts(options.ports);
    this.testPlayers = options.testPlayers === true;
    this.desk = new CouncilDesk({
      guild: this.guild,
      store: this.store,
      now: () => this.clock.now(),
      channel: () => this.councilChannel(),
      own: this.own,
      readCycle: () => this.weekly.read(),
      changeCycle: (change) => this.lock.runExclusive(() => this.weekly.mutate(change)),
      decideAboutSeats: (change) =>
        this.lock.runExclusive(async () => {
          await this.weekly.mutate(change);
          await this.runTick();
        }),
      access: () => this.councilAccess(),
      mayDecide: (member) => isCouncilMember(this.councilChannel(), member),
      lookUpNames: (playerIds) => this.lookUpNames(playerIds),
      sizes: () => sizesOf(this.gamemode),
      undecidedMatches: (tournamentId) => this.runner.undecidedMatches(tournamentId),
      undecidedMatch: (matchId) => this.runner.undecidedMatch(matchId),
      noteForced: (matchId, by, note) => this.runner.noteForced(matchId, by, note),
      change: (tournamentId, change) => this.lock.runExclusive(() => this.mutate(tournamentId, change)),
      decideInLog: (decision) => this.decideInLog(decision),
      decideInMeta: (decision) => this.decideInMeta(decision),
      cancel: (input) => this.cancel(input),
      detached: (start) => this.lock.detached(start),
    });
    this.runner = new TournamentRunner({
      guild: this.guild,
      gamemode: this.gamemode,
      shortName: shortNameOf(this.gamemode),
      store: this.store,
      now: () => this.clock.now(),
      // A match lives longer than the step that creates it: it must not look like "inside the lock" later.
      ports: {
        createMatch: (spec) => this.lock.detached(() => this.ports.createMatch(spec)),
        isInMatch: (playerId) => this.ports.isInMatch(playerId),
        syncQueueBlock: (tournament, playerIds, byCouncil) =>
          this.ports.syncQueueBlock(tournament, playerIds, byCouncil),
        ratingOrdinals: (playerIds) => this.ports.ratingOrdinals(playerIds),
        ratedQueueMatches: (playerId, atMost) => this.ports.ratedQueueMatches(playerId, atMost),
        storedResults: (tournamentId) => this.ports.storedResults(tournamentId),
        // The rating update that follows goes on in the background, after the step.
        settleResult: (matchId, verdict) => this.lock.detached(() => this.ports.settleResult(matchId, verdict)),
        correctResults: (tournamentId, games) =>
          this.lock.detached(() => this.ports.correctResults(tournamentId, games)),
        restoreResults: (tournamentId, games) =>
          this.lock.detached(() => this.ports.restoreResults(tournamentId, games)),
        refreshRatings: () => this.lock.detached(() => this.ports.refreshRatings()),
        drain: () => this.ports.drain(),
        resultsChannel: () => this.ports.resultsChannel(),
      },
      tellCouncil: (tournamentId, content, undo, places) => this.desk.tell(tournamentId, content, undo, places),
      lounge: () => this.lounge(),
      moveFailed: (tournamentId, missing) => this.desk.voiceProblem(tournamentId, missing),
      weeklyChannel: (meta) => this.weeklyChannel(meta),
      councilAccess: () => this.councilAccess(),
      ensureCategory: (snapshot) => this.ensureCategoryLocked(snapshot),
      mutate: (tournamentId, change) => this.mutate(tournamentId, change),
      dmLater: (playerIds, content) => this.dmLater(playerIds, content),
      kick: () => this.lock.detached(() => this.kick()),
    });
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
   * Whether the tick has something to watch for this gamemode: an active tournament, or the last tick failed (so that
   * is not known). Without that the manager ticks rarely, see IDLE_TICK_INTERVAL_MS. The same goes for a tournament
   * whose check-in is far away and where nothing happened for a while: registration can be open for days.
   */
  wantsFrequentTicks(): boolean {
    if (this.tickFailed || this.followUpsLeft || this.weekly.wantsFrequentTicks() || this.desk.isCycleBehind()) {
      return true;
    }
    return this.active !== null && !this.isQuiet(this.active.meta);
  }

  private isQuiet(meta: ServiceMeta): boolean {
    const now = this.clock.now();
    return (
      meta.phase === 'registration' &&
      now < Math.min(meta.checkinOpensAt, nextReminderAt(meta, this.gamemode.tournament?.reminders, now)) - WATCH_MS &&
      now - this.busyAt >= QUIET_AFTER_MS &&
      !this.desk.isBehind()
    );
  }

  /** Something happened: the next tick should not be long in coming (a notice to send, a post to repeat). */
  private stir(): void {
    this.busyAt = this.clock.now();
    this.lock.detached(() => this.onActive?.());
  }

  /** Ensures the permanent channels. The manager runs tick() right after, which picks the stored tournament up. */
  async initialize(): Promise<void> {
    this.permanent = await ensurePermanentChannels(
      this.client,
      this.guild,
      this.category,
      this.gamemode.id,
      await this.knownChannelIds(),
      (what, error) => {
        console.error(`Could not set ${what} (${this.gamemode.id}):`, error);
        alertAdmins(`TOURNAMENT CHANNEL PERMISSIONS: could not set ${what} (gamemode ${this.gamemode.id})`, error);
      },
    );
  }

  /**
   * The ids of the permanent channels as the newest tournament of the gamemode knew them, whatever became of it:
   * every tournament stores them in its meta and is never deleted, so this survives a restart also while none is
   * active. Before the very first tournament there are none, and the channels are found by name.
   */
  private async knownChannelIds(): Promise<KnownChannelIds> {
    try {
      const [last] = await this.store.listRecent(this.gamemode.id, 1);
      const channels = (last?.meta.channels ?? {}) as Partial<Record<keyof TournamentChannelIds, unknown>>;
      const id = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
      return {
        weekly: id(channels.weeklyChannelId),
        council: id(channels.councilChannelId),
        lounge: id(channels.loungeVoiceId),
        councilVoice: id(channels.councilVoiceId),
      };
    } catch (error) {
      console.error(`Could not read the known tournament channels of ${this.gamemode.id}, going by name:`, error);
      return {};
    }
  }

  /** Whether an id in a custom id is that of a time poll (the current one or one before) or of a decision about the council. */
  knowsPoll(id: string): boolean {
    return this.weekly.knows(id);
  }

  /** The runner of this gamemode's tournament (the tests and the debug summary look at its matches). */
  getRunner(): TournamentRunner {
    return this.runner;
  }

  /**
   * Stops rendering and ends the live matches (results that are waiting are stored first). The tournament itself is
   * untouched and continues after the next start.
   */
  async shutdown(): Promise<void> {
    try {
      // Whoever holds the lock may hang (a request that never returns): the bot stops all the same.
      await withTimeout(
        this.lock.runExclusive(async () => {
          const active = this.active?.meta.phase === 'running' ? this.active : null;
          await this.runner.shutdown(active);
          // Nobody would find it again after the restart.
          if (this.unsavedCategory) await removeMatchCategory(this.guild, this.unsavedCategory.id);
        }),
        SHUTDOWN_LOCK_MS,
        `stopping the tournament of ${this.gamemode.id}`,
      );
    } catch (error) {
      console.error(`Could not stop the tournament matches of ${this.gamemode.id}:`, error);
    }
    this.stopped = true;
    await this.desk.stop();
    await this.status.shutdown();
    await this.weekly.shutdown();
  }

  // --- the council -------------------------------------------------------------------------------------------------

  /**
   * Whether somebody belongs to the council of this gamemode right now: an administrator, or whoever was given the
   * council text channel (see isCouncilMember). Takes an interaction, a member or a user id. The member an
   * interaction carries is what Discord says at that moment; for anything else Discord is asked, because the
   * client's cache may still have a member who left or lost a role. Who cannot be looked up is not council.
   */
  async isCouncil(who: { user: { id: string }; member?: unknown } | GuildMember | string): Promise<boolean> {
    const carried = typeof who === 'object' && 'member' in who ? (who.member as GuildMember | null) : null;
    const userId = typeof who === 'string' ? who : who.user.id;
    const member =
      carried && typeof carried === 'object' && 'permissions' in carried && 'roles' in carried && 'guild' in carried
        ? carried
        : await fetchMember(this.guild, userId, { force: true });
    return isCouncilMember(this.councilChannel(), member);
  }

  // --- buttons -----------------------------------------------------------------------------------------------------

  /** Adds (or replaces) what a button `t:<tournamentId>:<name>[:<arg>]` does. The seam for the later stages. */
  registerAction(name: string, action: ButtonAction): void {
    this.actions.set(name, action);
  }

  /** Runs the action of a click that was already deferred and returns the answer. Never throws. */
  async handleButton(context: ButtonContext, actionName: string): Promise<ButtonReply> {
    const action = this.actions.get(actionName);
    if (!action || (!action.anyComponent && !context.interaction.isButton())) return TEXT.unknownAction;
    try {
      if (action.councilOnly && !(await this.isCouncil(context.interaction))) return TEXT.councilOnly;
      return await action.run(context);
    } catch (error) {
      console.error(`Error handling tournament button ${actionName} (${this.gamemode.id}):`, error);
      return TEXT.failed;
    }
  }

  /** Whether this action also does something for a tournament that is over. */
  worksWhenOver(actionName: string): boolean {
    return this.actions.get(actionName)?.whenOver === true;
  }

  /** Whether the click comes from an open menu of this user (which is then edited instead of answered). */
  ownsMenu(userId: string, tournamentId: string, arg: string | undefined): boolean {
    return this.desk.owns(userId, tournamentId, arg);
  }

  /**
   * The form a click opens, null when it opens none. Works without waiting for anything, because a form has to be the
   * first answer: the council check goes by the member the click carries.
   */
  modalFor(interaction: CouncilInteraction, tournamentId: string, arg: string | undefined): ModalBuilder | null {
    const { member } = interaction;
    if (!member || !('roles' in member) || !('guild' in member)) return null;
    if (!isCouncilMember(this.councilChannel(), member as GuildMember)) return null;
    return this.desk.modalFor(interaction.user.id, tournamentId, arg);
  }

  /** The form a button opens, null when it opens none (or not for them). Waits for nothing, like modalFor. */
  formFor(
    interaction: CouncilInteraction,
    { action, tournamentId, arg }: { action: string; tournamentId: string; arg?: string },
  ): ModalBuilder | null {
    const known = this.actions.get(action);
    if (!known?.form) return null;
    if (known.councilOnly && !isCouncilMember(this.councilChannel(), memberOf(this.guild, interaction))) return null;
    return known.form(tournamentId, arg, interaction.user.id);
  }

  /** Whether the answer to this action replaces the message it came from, if only the clicking user sees that. */
  editsPanel(action: string): boolean {
    return this.actions.get(action)?.ownPanel === true;
  }

  /** The id of the tournament the council's commands are about: the active one, else the newest. */
  async councilTournament(): Promise<string | null> {
    const active = await this.store.findActiveByGamemode(this.gamemode.id);
    return active?.id ?? (await this.store.listRecent(this.gamemode.id, 1))[0]?.id ?? null;
  }

  /** /tournament_log. The caller has checked who asks. */
  async councilLog(page: number): Promise<Panel> {
    const id = (await this.councilTournament()) ?? (await this.weekly.read()).poll?.id;
    return id ? this.desk.log(id, page) : 'This gamemode has had no tournament yet.';
  }

  /** /tournament_undo. The caller has checked who asks. */
  async councilUndo(userId: string, eventId: string, isAdmin: boolean): Promise<Panel> {
    if (/^\s*a\d/.test(eventId)) return this.access.undoPanel(eventId.trim(), isAdmin);
    if (/^\s*p\d/.test(eventId)) return this.weekly.undoPanel(eventId.trim());
    if (/^\s*q\d/.test(eventId)) return this.rules.undoPanel(eventId.trim());
    const id = await this.councilTournament();
    return id ? this.desk.startUndo(userId, id, eventId) : 'This gamemode has had no tournament yet.';
  }

  /** /tournament_council. The caller has checked that an administrator asks. */
  changeCouncil(type: 'add' | 'remove', by: string, playerId: string): Promise<string> {
    return this.access.change(type, by, playerId);
  }

  listCouncil(): Promise<string> {
    return this.access.list();
  }

  /** /tournament_close_poll. The caller has checked who asks. */
  askToClosePoll(): Promise<Panel> {
    return this.weekly.askToClose();
  }

  private lounge(): VoiceChannel | null {
    if (!this.permanent) return null;
    return (this.guild.channels.cache.get(this.permanent.lounge.id) as VoiceChannel | undefined) ?? null;
  }

  /** Somebody joined a voice channel: from the lounge they are moved to their match, if one is running. */
  joinedVoice(userId: string, channelId: string): void {
    if (!this.stopped && channelId === this.permanent?.lounge.id) this.runner.joinedLounge(userId);
  }

  /** A player sent the form with the score of their game. */
  private async handleScore({ interaction, tournamentId, arg, clickedAt }: ButtonContext): Promise<string> {
    if (!interaction.isModalSubmit()) return TEXT.unknownAction;
    const by = interaction.user.id;
    const known = this.runner.scorableGame(tournamentId, arg, clickedAt);
    if (!known) return SCORE_TEXT.gone;
    // Who has no business here does not get to the lock.
    if (!sideOf(known, null, by)) return SCORE_TEXT.notYours;
    const typed = [interaction.fields.getTextInputValue('a'), interaction.fields.getTextInputValue('b')] as const;
    let score: GameScore = { a: 0, b: 0 };
    let most: number | null = null;
    let done: { game: ScorableGame; before: GameResult | undefined; disputed: boolean } | null = null;
    try {
      await this.decideInLog({
        tournamentId,
        by,
        detail: true,
        change: (state) => {
          const game = this.runner.scorableGame(tournamentId, arg, clickedAt);
          if (!game) throw new RefusedError(SCORE_TEXT.gone);
          most = runSettingsOf(currentSettings(state)).maxGameScore;
          const read = typedScore(...typed, most);
          if (!read) throw new RefusedError(SCORE_TEXT.malformed(most));
          score = read;
          const entry = scoreEntry(state, game, by, score, this.clock.now());
          if (typeof entry === 'string') throw new RefusedError(entry);
          if (entry.events.length === 0) throw new RefusedError(SCORE_TEXT.agreed);
          const [event] = entry.events;
          done = {
            game,
            before: state.encounters[game.encounterId].games[game.gameNumber - 1].result,
            disputed: event.type === 'scoreEntered' && event.score === null,
          };
          return entry.events;
        },
      });
    } catch (error) {
      if (error instanceof RefusedError) return error.message;
      throw error;
    }
    if (!done) return TEXT.failed;
    const { game, before, disputed } = done as { game: ScorableGame; before?: GameResult; disputed: boolean };
    if (!disputed) {
      this.runner.sayAboutScore(game, SCORE_TEXT.entered(game, score, by));
      if (isUnusual(score, most)) {
        const text = SCORE_TEXT.unusual(game, score, by);
        this.lock.detached(() => void this.desk.tell(tournamentId, text));
      }
      return SCORE_TEXT.stored;
    }
    this.runner.sayAboutScore(game, SCORE_TEXT.disputed);
    if (before?.score) {
      const text = SCORE_TEXT.council(game, before.score, before.scoreBy?.playerId ?? '?', score, by);
      this.lock.detached(() => void this.desk.tell(tournamentId, text));
    }
    return SCORE_TEXT.storedNone;
  }

  private async handleSignUp(context: ButtonContext, type: 'enrol' | 'withdraw'): Promise<string> {
    const { interaction, tournamentId } = context;
    const playerId = interaction.user.id;
    this.rememberName(interaction);
    let outcome: { refusal: string } | { result: EnrolmentResult; snapshot: TournamentSnapshot };
    try {
      // Nothing is awaited before the lock is asked for: the clicks are handled in the order they arrived, so an
      // Enrol followed at once by a Withdraw ends withdrawn.
      outcome = await this.lock.runExclusive(async () => {
        // Somebody who is not (or no longer) in the guild cannot play. Withdrawing is always fine. The click
        // carries the member as Discord knows it: nothing has to be looked up while others wait for the lock.
        if (type === 'enrol' && !interaction.member) return { refusal: TEXT.notMember };
        return this.signUp(tournamentId, type, playerId, context.clickedAt);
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
    clickedAt: number,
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
      if (!signUpOpen(meta, clickedAt)) {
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

  // --- check-in ----------------------------------------------------------------------------------------------------

  /**
   * Check in / undo: only for oneself (the id of whoever clicked), only while check-in is open and had not closed
   * (see closesAt) when they clicked. The draft waits for the clicks that were made before it, see Clicks.
   */
  private async handleCheckIn(context: ButtonContext, checkIn: boolean): Promise<string> {
    const { interaction, tournamentId } = context;
    const playerId = interaction.user.id;
    this.rememberName(interaction);
    let answer = TEXT.failed;
    try {
      await this.lock.runExclusive(async () => {
        const now = this.clock.now();
        await this.mutate(tournamentId, (meta, record) => {
          if (record.status !== 'active' || meta.phase === 'cancelled' || meta.phase === 'completed') {
            answer = TEXT.over(record.name, record.status === 'active' ? meta.phase : record.status);
            return null;
          }
          if (meta.phase === 'registration') {
            answer = TEXT.checkinNotOpen(record.name, meta.checkinOpensAt);
            return null;
          }
          if (meta.phase !== 'checkin' || context.clickedAt >= closesAt(meta)) {
            answer = meta.phase === 'running' ? TEXT.checkinOver(record.name) : TEXT.checkinClosed(record.name);
            return null;
          }
          const enrolment = meta.enrolments[playerId];
          if (!enrolment || !isActive(enrolment)) {
            answer = checkIn ? TEXT.checkinNeedsSignUp : TEXT.notSignedUp;
            return null;
          }
          if (checkIn) {
            if (enrolment.checkedInAt != null) {
              answer = TEXT.alreadyCheckedIn(record.name);
              return null;
            }
            answer = TEXT.checkedIn(record.name, meta);
            return setCheckin(meta, playerId, now);
          }
          if (enrolment.checkedInAt == null) {
            answer = TEXT.notCheckedIn;
            return null;
          }
          answer = TEXT.checkinUndone(record.name, meta);
          return setCheckin(meta, playerId, -now);
        });
      });
    } catch (error) {
      if (error instanceof TournamentGoneError) return TEXT.unknownTournament;
      console.error(`Could not store the check-in of ${playerId} for tournament ${tournamentId}:`, error);
      void this.refresh().catch(() => undefined);
      return TEXT.notStored;
    }
    this.render();
    return answer;
  }

  // --- the players' buttons while it is played ---------------------------------------------------------------------

  private async handleMyMatch(context: ButtonContext): Promise<string> {
    const loaded = await loadLog(this.store, context.tournamentId);
    if (!loaded) return TEXT.unknownTournament;
    const meta = parseMeta(loaded.record.meta);
    if (loaded.record.status !== 'active' || meta.phase !== 'running') return TEXT.notRunning(loaded.record.name);
    return nextActionText(loaded.state, context.interaction.user.id, this.clock.now(), this.runView(loaded.state));
  }

  /**
   * Withdraw from the running tournament: the first click asks, the second (on the answer's own button) does it.
   * Only ever for the player who clicked.
   */
  private async handleDrop(context: ButtonContext, confirmed: boolean): Promise<ButtonReply> {
    const { interaction, tournamentId } = context;
    const playerId = interaction.user.id;
    if (!confirmed) {
      const loaded = await loadLog(this.store, tournamentId);
      if (!loaded) return TEXT.unknownTournament;
      const meta = parseMeta(loaded.record.meta);
      if (loaded.record.status !== 'active' || meta.phase !== 'running') return TEXT.notRunning(loaded.record.name);
      if (!participantsOf(loaded.state).includes(playerId)) return TEXT.notParticipant;
      if (!hasSomethingLeft(loaded.state, playerId)) return TEXT.dropOver;
      return { content: TEXT.withdrawConfirm(loaded.record.name), components: [withdrawConfirmRow(tournamentId)] };
    }
    return this.withdrawRunning(tournamentId, playerId);
  }

  /** The withdrawal itself; the answer is for the player. `onDone` is told what it was, once it is in the log. */
  private async withdrawRunning(
    tournamentId: string,
    playerId: string,
    onDone: (kind: WithdrawalKind) => void = () => undefined,
  ): Promise<string> {
    try {
      return await this.lock.runExclusive(async () => {
        const loaded = await this.store.load(tournamentId);
        if (!loaded) return TEXT.unknownTournament;
        let snapshot: TournamentSnapshot = { record: loaded.record, meta: parseMeta(loaded.record.meta) };
        if (loaded.record.status !== 'active' || snapshot.meta.phase !== 'running') {
          return TEXT.notRunning(loaded.record.name);
        }
        let result: WithdrawalResult;
        try {
          result = await this.runner.withdraw(snapshot, playerId);
        } catch (error) {
          // The store failed. The withdrawal may have arrived all the same (a lost reply): then everybody is told
          // as usual. If it did not, the player is told that nothing was stored.
          console.error(`Could not store the withdrawal of ${playerId} from tournament ${tournamentId}:`, error);
          const arrived = await this.runner.withdrawalInLog(tournamentId, playerId);
          if (!arrived) return TEXT.notStored;
          result = arrived;
        }
        const { record } = snapshot;
        const teamName = result.team?.name ?? '?';
        let answer: string;
        switch (result.kind) {
          case 'notIn':
            return TEXT.notParticipant;
          case 'over':
            return TEXT.dropOver;
          case 'failed':
            return TEXT.failed;
          case 'standby':
            answer = TEXT.droppedStandby(record.name);
            await this.desk.tell(
              record.id,
              `↩️ ${mention(playerId)} left the standby list of **${inlineName(record.name, 100)}**.`,
              result.decision,
            );
            break;
          case 'teamShort': {
            answer = TEXT.droppedShort(record.name, result.match?.then === 'goesOn');
            await this.desk.tell(
              record.id,
              `🚪 ${mention(playerId)} withdrew from **${inlineName(teamName, 60)}** (${inlineName(record.name, 100)}): the ` +
                `team is short of a player. ${this.matchNote(result)}Recorded as a mid-event drop.`,
              result.decision,
            );
            this.dmLater(
              (result.team?.players ?? []).filter((mate) => mate !== playerId),
              TEXT.teamShortDm(record.name, teamName),
            );
            break;
          }
          default:
            answer = TEXT.droppedTeamOut(record.name);
            await this.desk.tell(
              record.id,
              `🚪 ${mention(playerId)} withdrew from **${inlineName(teamName, 60)}** (${inlineName(record.name, 100)}). ` +
                `Nobody is left in the team: it is out and forfeits what it was playing. ${this.matchNote(result)}` +
                'Recorded as a mid-event drop.',
              result.decision,
            );
        }
        console.log(`Tournament ${record.id}: ${playerId} withdrew (${result.kind})`);
        onDone(result.kind);
        // The match of the team ends right away should it not have begun, and the queue block follows.
        try {
          snapshot = await this.play(snapshot);
          if (snapshot.meta.phase === 'completed') await this.finishCompletion(snapshot);
          else this.render();
        } catch (error) {
          console.error(`Tournament ${record.id}: the step after a withdrawal failed, the tick repeats it:`, error);
        }
        return answer;
      });
    } catch (error) {
      console.error(`Could not store the withdrawal of ${playerId} from tournament ${tournamentId}:`, error);
      return TEXT.notStored;
    }
  }

  /** What a withdrawal meant for the match of the team: how it stood at that moment, and how it goes on. */
  private matchNote(result: WithdrawalResult): string {
    const { match } = result;
    if (!match) return '';
    const { game, then } = match;
    const link = game.channelId ? ` (<#${game.channelId}>)` : '';
    if (game.playedMs === null) {
      return then === 'waits'
        ? `Their match${link} had not begun: it starts again when the place is filled. `
        : `Their match${link} had not begun. `;
    }
    const stood = `At that moment their game${link} had been running for ${gameDurationText(game.playedMs)}, votes: ${votesText(game)}. `;
    if (then !== 'goesOn') return stood;
    return (
      `${stood}It is played to its end by the players who started it; who withdrew casts no more vote, and ` +
      'whoever gets the place joins from the next game on. ' +
      (canStillBeDecided(game.votes, game.players, game.retired)
        ? ''
        : `⚠️ **The remaining votes cannot make a majority any more.** ${howToDecide(match.matchId)} `)
    );
  }

  private async handleRefresh(context: ButtonContext): Promise<string> {
    // The second round is for a message that turned out to be gone: refresh() posts a new one.
    for (let round = 0; round < 2; round++) {
      const found = await this.refresh(context.tournamentId);
      if (!found) return TEXT.unknownTournament;
      if (found.record.status !== 'active') return TEXT.over(found.record.name, found.record.status);
      if (this.status.messageId === null || this.status.messageId !== found.meta.statusMessageId) {
        return TEXT.refreshFailed;
      }
      // Outside the lock: the edit takes as long as Discord takes.
      const outcome = await this.status.refresh(this.viewOf(found));
      if (outcome === 'done') return TEXT.refreshed;
      if (outcome === 'failed') return TEXT.refreshFailed;
    }
    return TEXT.refreshFailed;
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
      if (snapshot.meta.run) this.runState = { tournamentId: id, state: replay(loaded.record.config, loaded.events) };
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
      const created = await this.createInLock(input);
      if (!created.ok) return created;
      // Status message, announcement, and check-in if it is due already: all of that is the tick.
      await this.runTick();
      return { ok: true, value: this.active ?? created.value };
    });
  }

  private sizeMode(): TeamSizeMode {
    return this.gamemode.tournament?.teamSizeMode ?? 'fixed';
  }

  private weeklySizeMode(): TeamSizeMode {
    return this.gamemode.tournament?.weekly?.teamSizeMode ?? this.sizeMode();
  }

  /** Stores a new tournament (under the lock); the tick has to follow. */
  private async createInLock(input: CreateTournamentInput & WeeklyExtras): Promise<ServiceResult<TournamentSnapshot>> {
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

    const sizes = sizesOf(this.gamemode);
    // Who asks for a size gets it; the automatic one is for who does not.
    const mode = input.teamSizeMode ?? (input.teamSize === undefined ? this.sizeMode() : 'fixed');
    if (mode === 'auto' && !canBeAuto(sizes)) return fail(SIZE_TEXT.notAuto);
    if (mode === 'auto' && input.teamSize !== undefined && input.teamSize !== AUTO_SMALL) {
      return fail(
        `With an automatic team size the sign-up starts with teams of ${AUTO_SMALL}: leave the team size out.`,
      );
    }
    const teamSize = mode === 'auto' ? AUTO_SMALL : (input.teamSize ?? defaultTeamSize(this.gamemode));
    if (!Number.isInteger(teamSize) || teamSize < 1 || teamSize > MAX_TEAM_SIZE) {
      return fail(`The team size has to be a whole number from 1 to ${MAX_TEAM_SIZE}.`);
    }
    const checkinMinutes = input.checkinMinutes ?? this.gamemode.tournament?.checkinMinutes ?? DEFAULT_CHECKIN_MINUTES;
    if (!Number.isInteger(checkinMinutes) || checkinMinutes < 0 || checkinMinutes > MAX_CHECKIN_MINUTES) {
      return fail(`The check-in time has to be a whole number of minutes from 0 to ${MAX_CHECKIN_MINUTES}.`);
    }
    const graceMinutes =
      input.graceMinutes ?? this.gamemode.tournament?.startGraceMinutes ?? DEFAULT_START_GRACE_MINUTES;
    if (!Number.isInteger(graceMinutes) || graceMinutes < 0 || graceMinutes > MAX_START_GRACE_MINUTES) {
      return fail(
        `The time to check in after the start has to be a whole number of minutes from 0 to ${MAX_START_GRACE_MINUTES}.`,
      );
    }
    if (checkinMinutes + graceMinutes === 0)
      return fail('There has to be some time to check in, before or after the start.');
    const timezone = input.timezone ?? this.gamemode.tournament?.timezone ?? DEFAULT_TIMEZONE;
    if (!isValidTimeZone(timezone)) return fail(`\`${timezone}\` is not a time zone the bot knows.`);

    const mapSelection = mapSelectionFor(this.gamemode, teamSize);
    const base: SettingsPatch = {
      teamSize,
      rated: input.rated ?? true,
      ...(mapSelection ? { mapSelection } : {}),
      ...input.base,
    };
    const issues = validateSettingsPatch(base);
    if (issues.length > 0) return fail(`These settings do not work: ${issues.join('; ')}.`);

    const storageFailed = (error: unknown): ServiceResult<TournamentSnapshot> => {
      console.error(`Could not create a tournament for gamemode ${this.gamemode.id}:`, error);
      return fail('⚠️ The tournament could not be created (the storage failed). Please try again.');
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

    let name = '';
    let slug = '';
    let number: number | undefined;
    if (input.kind === 'weekly') {
      try {
        number = await this.store.nextWeeklyNumber(this.gamemode.id, { consume: false });
      } catch (error) {
        return storageFailed(error);
      }
    } else {
      const typed = input.name === undefined ? '' : plainName(input.name, MAX_NAME_LENGTH + 1);
      if (input.name !== undefined && (typed === '?' || Array.from(typed).length > MAX_NAME_LENGTH)) {
        return fail(`The name has to have 1 to ${MAX_NAME_LENGTH} visible characters.`);
      }
      name = typed || `${shortNameOf(this.gamemode)} Tournament`;
      slug = `${this.gamemode.id}-${slugify(name)}`;
    }

    const id = input.id ?? uuidv4();
    const seed = Math.floor(Math.random() * 0x100000000);
    const gamemodeSettings = this.gamemode.tournament?.settings;
    const levels = { ...(gamemodeSettings ? { gamemodeSettings } : {}), settings: { base } };
    const meta: ServiceMeta = {
      ...newMeta({
        startAt: input.startAt,
        checkinMinutes,
        graceMinutes,
        timezone,
        createdBy: input.createdBy,
        channels: this.channelIds(null),
      }),
      ...(mode === 'auto' ? { size: { mode } } : {}),
      ...(await this.voteRuleNow()),
      ...(input.voters
        ? enrolVoters(
            input.voters,
            capacityRulesFrom(resolveSettings({ gamemode: gamemodeSettings, tournament: levels.settings })),
            now,
          )
        : {}),
    };
    let created: Awaited<ReturnType<TournamentStore['create']>>;
    // The number is only consumed once a tournament has it: one that could not be created leaves no gap. If the bot
    // died in between, the number is found taken and consumed then.
    for (let attempt = 0; ; attempt++) {
      if (number !== undefined) {
        name = weeklyTournamentName(this.gamemode, number);
        slug = `${this.gamemode.id}-weekly-${number}`;
      }
      const config: TournamentConfig = { id, name, seed, ...levels };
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
        // The write may have arrived although its answer did not.
        console.error(`Could not create a tournament for gamemode ${this.gamemode.id}:`, error);
        const arrived = await this.loadQuietly(id);
        if (!arrived) {
          return fail(
            '⚠️ The tournament may not have been saved (the storage failed). Check with /tournament_info in a ' +
              'moment: if it is not there, please try again.',
          );
        }
        created = { ok: true, value: arrived.record };
      }
      if (number === undefined) break;
      const taken = !created.ok && created.error.code === 'duplicate' && created.error.field === 'number';
      if (!created.ok && !taken) break;
      try {
        await this.store.nextWeeklyNumber(this.gamemode.id, { consume: true });
        if (created.ok || attempt >= MAX_WRITE_ATTEMPTS) break;
        number = await this.store.nextWeeklyNumber(this.gamemode.id, { consume: false });
      } catch (error) {
        // The tournament exists: the next weekly finds its number taken.
        if (!created.ok) return storageFailed(error);
        console.error(`Could not count weekly tournament ${number} of ${this.gamemode.id}:`, error);
        break;
      }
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

    return { ok: true, value: this.remember({ record: created.value, meta }) };
  }

  /**
   * Cancels the active tournament of the gamemode: says so in the weekly channel (and the LFG channel), tells the
   * signed-up players by DM (best effort) and closes it in the store.
   */
  async cancel(input: {
    by: string;
    reason: string;
    /** Asked when it is their turn: whether they may (still) decide this. */
    allowed?: () => boolean;
  }): Promise<ServiceResult<TournamentSnapshot>> {
    return this.lock.runExclusive(async () => {
      if (input.allowed && !input.allowed()) return { ok: false, error: NOT_COUNCIL };
      const now = this.clock.now();
      const reason = plainName(input.reason, 300);
      let record: TournamentRecord | null;
      let snapshot: TournamentSnapshot;
      try {
        record = await this.store.findActiveByGamemode(this.gamemode.id);
      } catch (error) {
        console.error(`Could not cancel the tournament of gamemode ${this.gamemode.id}:`, error);
        return {
          ok: false,
          error:
            '⚠️ The tournament could not be cancelled (the storage failed), nothing has changed. Please try again.',
        };
      }
      if (!record) return { ok: false, error: 'This gamemode has no active tournament.' };
      const name = inlineName(record.name, 100);
      try {
        const known = await this.finishReopening({ record, meta: parseMeta(record.meta) });
        if (known.meta.phase === 'running') {
          // A game that was decided before this counts, also when the cancellation is undone.
          await this.runner.storeDecided(known);
          if (this.runner.pendingOutcomes() > 0) throw new Error('a result is waiting to be stored');
          const log = await loadLog(this.store, record.id);
          if (log && getPhase(log.state) === 'completed') {
            this.lock.detached(() => this.kick());
            return { ok: false, error: `**${name}** was just played to the end and cannot be cancelled.` };
          }
        }
      } catch (error) {
        console.error(`Could not cancel the tournament of gamemode ${this.gamemode.id}:`, error);
        return {
          ok: false,
          error:
            '⚠️ The tournament could not be cancelled (the storage failed), nothing has changed. Please try again.',
        };
      }
      try {
        // The decision is stored first. Everything after it is finishing work that the tick repeats until it is
        // done.
        snapshot = await this.mutate(record.id, (meta) => {
          if (meta.phase === 'cancelled' || meta.phase === 'completed') return null;
          return { ...meta, phase: 'cancelled', cancellation: { at: now, by: input.by, reason, from: meta.phase } };
        });
      } catch (error) {
        // The write may have arrived although its answer did not.
        console.error(`Could not cancel the tournament of gamemode ${this.gamemode.id}:`, error);
        const stored = await this.loadQuietly(record.id);
        if (stored?.meta.phase !== 'cancelled') {
          return {
            ok: false,
            error:
              `⚠️ The cancellation of **${name}** may not have been saved (the storage failed). Check with ` +
              '/tournament_info in a moment: if it is not cancelled, please try again.',
          };
        }
        snapshot = this.remember(stored);
      }
      if (snapshot.meta.phase === 'completed') {
        return { ok: false, error: `**${name}** is over already: it was played to the end and cannot be cancelled.` };
      }
      console.log(`Tournament cancelled: ${record.name} (${record.id}) by ${input.by}: ${reason}`);
      try {
        return { ok: true, value: await this.finishCancellation(snapshot) };
      } catch (error) {
        // The cancellation stands (it is stored); the tick finishes what is left.
        console.error(`Could not finish the cancellation of tournament ${record.id}:`, error);
        alertAdmins(
          `TOURNAMENT CANCELLATION NOT FINISHED: ${inlineName(record.name, 100)}, the next tick tries again`,
          error,
        );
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
    const { id, name } = snapshot.record;
    const steps = new Steps(`Cancellation of tournament ${id}`);
    let current = snapshot;
    // A tournament that was being played: its matches end without a result and everybody is free again.
    await steps.run('matches', () => this.runner.endAll(id, 'The tournament was cancelled'));
    await steps.run('queue block', () => this.ports.syncQueueBlock({ id, name }, []));
    let played: TournamentState | null = null;
    const known = await steps.run('log', async () => {
      if (!snapshot.meta.run) return;
      played = (await loadLog(this.store, id))?.state ?? null;
      if (!played) return;
      this.runState = { tournamentId: id, state: played };
      await this.runner.settleRest(snapshot, played);
      await this.runner.correctResults(id, played);
    });

    await steps.run('status message', () => this.finishStatusMessage(current, null));
    await steps.run('announcements', async () => {
      current = await this.postAnnouncements(current);
      const announced = current.meta.announcements.cancelled;
      if (announced?.weeklyMessageId === undefined || announced?.lfgMessageId === undefined) {
        // Discord refused a post. The tournament is not closed before the cancellation is announced (or the posts
        // are given up after a few attempts): once it is closed, no tick looks at it again.
        throw new Error('the cancellation is not announced yet');
      }
    });
    // Who is told depends on the log.
    if (known) {
      await steps.run('DMs', async () => {
        if (!current.meta.cancellation || current.meta.cancellation.playersNotified) return;
        // At most once: the flag is stored before the DMs go out.
        const players = played
          ? participantsOf(played)
          : activeEnrolments(current.meta).map((enrolment) => enrolment.playerId);
        current = await this.mutate(id, (meta) =>
          meta.cancellation && !meta.cancellation.playersNotified
            ? { ...meta, cancellation: { ...meta.cancellation, playersNotified: true } }
            : null,
        );
        // In the background: nobody waits for the DMs while holding the lock.
        this.dmLater(players, TEXT.cancelledDm(name, current.meta.cancellation?.reason ?? ''));
      });
    }
    await steps.run('match category', async () => {
      current = await this.removeMatchCategory(current);
    });
    // Closed only when all of that is done: afterwards no tick looks at it again.
    steps.throwFailure();

    // The core's own event, so the log says who cancelled and why; with it the status and the cached phase.
    const loaded = await this.store.load(id);
    if (!loaded) throw new TournamentGoneError(id);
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
      const appended = await this.store.appendEvents(id, loaded.events.length, events, {
        status: 'cancelled',
        phase: 'cancelled',
        updatedAt: now,
      });
      if (!appended.ok) throw new Error(`could not close tournament ${id}: ${appended.error.code}`);
    }
    this.detach();
    this.desk.request(id);
    return {
      record: { ...current.record, status: 'cancelled', phase: 'cancelled' },
      meta: current.meta,
    };
  }

  /**
   * Counts a failed attempt at something that must not hold a tournament up forever. Returns whether it is to be
   * given up now; the administrators are told then.
   */
  private giveUp(key: string, alert: string, error?: unknown): boolean {
    const attempts = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, attempts);
    if (attempts < MAX_ATTEMPTS) return false;
    alertAdmins(alert, error);
    return true;
  }

  /**
   * Writes the last state of a tournament on its status message. Rejects while that did not work: the tournament
   * must not be closed with a message that says "registration is open". A message that is gone needs nothing (the
   * announcement says it); one that Discord keeps refusing to edit is given up after a few attempts.
   */
  private async finishStatusMessage(snapshot: TournamentSnapshot, images: ImageFile[] | null): Promise<void> {
    const { record } = snapshot;
    const key = `final:${record.id}`;
    if ((this.attempts.get(key) ?? 0) >= MAX_ATTEMPTS) return;
    const found = await this.findStatusMessage(snapshot);
    const outcome: EditOutcome = found === 'attached' ? await this.status.finish(this.viewOf(snapshot), images) : found;
    if (outcome !== 'failed') {
      // Not again when another step of the finishing work has to be repeated.
      this.attempts.set(key, MAX_ATTEMPTS);
      return;
    }
    const alert =
      `TOURNAMENT STATUS MESSAGE NOT UPDATED: ${inlineName(record.name, 100)} is ${snapshot.meta.phase}, but its message in ` +
      `<#${snapshot.meta.channels.weeklyChannelId}> could not be edited. Delete it by hand.`;
    if (!this.giveUp(key, alert)) throw new Error('the status message does not show the final state yet');
  }

  // --- the match category (stage 2 uses it) ------------------------------------------------------------------------

  /** The temporary category for the match channels of a tournament, created on first use; its id is stored. */
  async ensureMatchCategory(tournamentId: string): Promise<CategoryChannel> {
    return this.lock.runExclusive(async () => {
      const loaded = await this.store.load(tournamentId);
      if (!loaded) throw new TournamentGoneError(tournamentId);
      const prepared = await this.ensureCategoryLocked({ record: loaded.record, meta: parseMeta(loaded.record.meta) });
      return prepared.category;
    });
  }

  /**
   * ensureMatchCategory for callers that hold the lock (the runner): a category with room for one more match. When
   * those there are are full, one more is created. A category somebody deleted is created again; the matches that were
   * in it are noticed by the runner (their channels are gone) and start again.
   */
  private async ensureCategoryLocked(
    snapshot: TournamentSnapshot,
  ): Promise<{ category: CategoryChannel; snapshot: TournamentSnapshot }> {
    const { id, name } = snapshot.record;
    const { cache } = this.guild.channels;
    const stored = matchCategoryIds(snapshot.meta.channels);
    const free = stored.find((categoryId) => cache.has(categoryId) && hasRoomForMatch(this.guild, categoryId));
    if (free) return { category: cache.get(free) as CategoryChannel, snapshot };

    let category: CategoryChannel | undefined;
    if (this.unsavedCategory?.tournamentId === id && !stored.includes(this.unsavedCategory.id)) {
      category = cache.get(this.unsavedCategory.id) as CategoryChannel | undefined;
    }
    if (!category) {
      // Whoever asks again after the time limit waits for the same request instead of creating a second category.
      if (this.newCategory?.tournamentId !== id) {
        const request = createMatchCategory(this.client, this.guild, name).then((created) => {
          this.unsavedCategory = { tournamentId: id, id: created.id };
          return created;
        });
        const pending = { tournamentId: id, request };
        this.newCategory = pending;
        const done = (): void => {
          if (this.newCategory === pending) this.newCategory = null;
        };
        request.then(done, done);
      }
      category = await withTimeout(this.newCategory!.request, CATEGORY_WAIT_MS, 'creating the match category');
    }
    const categoryId = category.id;
    const next = await this.mutate(id, (meta) => {
      const { extraMatchCategoryIds: _extra, ...channels } = meta.channels;
      // The ids of categories that are gone are dropped.
      const [first, ...more] = [
        ...matchCategoryIds(meta.channels).filter((known) => known !== categoryId && cache.has(known)),
        categoryId,
      ];
      return {
        ...meta,
        channels: {
          ...channels,
          matchCategoryId: first,
          ...(more.length > 0 ? { extraMatchCategoryIds: more } : {}),
        },
      };
    });
    this.unsavedCategory = null;
    return { category, snapshot: next };
  }

  /**
   * Removes the match categories. Rejects while something in them cannot be deleted, a few times; then the
   * administrators are told and the tournament is closed all the same.
   */
  private async removeMatchCategory(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const { id, name } = snapshot.record;
    const key = `category:${id}`;
    const stored = matchCategoryIds(snapshot.meta.channels);
    const unsaved = this.unsavedCategory?.tournamentId === id ? this.unsavedCategory.id : null;
    if ((stored.length === 0 && !unsaved) || (this.attempts.get(key) ?? 0) >= MAX_ATTEMPTS) return snapshot;
    let complete = true;
    for (const categoryId of new Set([...stored, ...(unsaved ? [unsaved] : [])])) {
      if (!(await removeMatchCategory(this.guild, categoryId))) complete = false;
    }
    if (!complete) {
      const alert = `TOURNAMENT MATCH CATEGORY NOT REMOVED: the channels of ${name}, delete them by hand`;
      if (this.giveUp(key, alert)) return snapshot;
      throw new Error('the match category is not removed yet');
    }
    this.unsavedCategory = null;
    if (stored.length === 0) return snapshot;
    return this.mutate(id, (meta) => {
      const left = matchCategoryIds(meta.channels).filter((categoryId) => !stored.includes(categoryId));
      const { extraMatchCategoryIds: _extra, ...channels } = meta.channels;
      return {
        ...meta,
        channels: {
          ...channels,
          matchCategoryId: left[0] ?? null,
          ...(left.length > 1 ? { extraMatchCategoryIds: left.slice(1) } : {}),
        },
      };
    });
  }

  // --- the tick ----------------------------------------------------------------------------------------------------

  /**
   * Does whatever is due for the tournament of this gamemode, going by the store and the clock. Called every
   * TICK_INTERVAL_MS, once right after startup, and after a creation. Never throws.
   */
  async tick(): Promise<void> {
    await this.clicksInTime();
    await this.lock.runExclusive(() => this.runTick());
  }

  /** The tick, for callers that hold the lock. */
  private async runTick(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.tickAll();
      this.tickFailed = false;
      if (this.deskId === undefined) this.deskId = await this.councilTournament();
      // Outside the lock, and nobody waits for it.
      if (this.deskId) this.desk.request(this.deskId);
      // Also about a tournament that is over, while another one is active.
      this.desk.requestBehind();
      this.desk.requestCycle();
    } catch (error) {
      this.tickFailed = true;
      this.busyAt = this.clock.now();
      console.error(`Tournament tick failed for gamemode ${this.gamemode.id}:`, error);
      alertAdmins(`TOURNAMENT TICK FAILED: gamemode ${this.gamemode.id}, it is tried again with the next tick`, error);
    }
  }

  /** The tournament, then the weekly cycle. A failure of one does not keep the other from its step. */
  private async tickAll(): Promise<void> {
    const steps = new Steps(`Tick of ${this.gamemode.id}`);
    // Before anything else: an update of the ratings that failed is overdue.
    this.ports.refreshRatings();
    await steps.run('tournament', () => this.tickSteps());
    await steps.run('council seats', () => this.syncSeats());
    await steps.run('follow-ups', () => this.followUp());
    let created = false;
    await steps.run('weekly', async () => {
      created = await this.weekly.step();
    });
    if (created) await steps.run('new weekly', () => this.tickSteps());
    // The poll may be due soon.
    if (this.weekly.wantsFrequentTicks()) this.lock.detached(() => this.onActive?.());
    steps.throwFailure();
  }

  /** The tournament a poll led to. Under the lock. */
  private async createWeekly(order: WeeklyOrder): Promise<TournamentSnapshot> {
    const { settings } = order;
    const minTeams = resolveSettings({ gamemode: this.gamemode.tournament?.settings }).minTeams;
    const created = await this.createInLock({
      kind: 'weekly',
      id: order.tournamentId,
      startAt: order.startAt,
      ...(order.teamSizeMode === 'auto' ? {} : { teamSize: order.teamSize }),
      teamSizeMode: order.teamSizeMode ?? 'fixed',
      checkinMinutes: settings.checkinMinutes,
      graceMinutes: settings.graceMinutes,
      timezone: settings.timezone,
      createdBy: 'system',
      ...(settings.autoEnrolVoters ? { voters: order.voters } : {}),
      // What was enough for the poll is enough for the start.
      base: { minTeams: Math.min(minTeams, settings.minTeams), autoEnrollVoters: settings.autoEnrolVoters },
    });
    if (!created.ok) throw new Error(`the weekly tournament could not be created: ${created.error}`);
    return created.value;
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
          `TOURNAMENT NOT LOADED: ${inlineName(record.name, 100)} (${record.id}) ` +
            (error instanceof MetaVersionError ? 'was written by a newer version of the bot' : 'has damaged data'),
          error,
        );
      }
      return;
    }
    let current = this.remember({ record, meta })!;
    current = await this.finishReopening(current);

    // A cancellation that was decided but not finished (the bot went down, or a step failed).
    if (current.meta.phase === 'cancelled') {
      await this.finishCancellation(current);
      return;
    }

    // A tournament that is over but whose finishing work is not done.
    if (current.meta.phase === 'completed') {
      await this.finishCompletion(current);
      return;
    }

    // Each of the following steps on its own: one that fails does not stop the others. The first failure is
    // reported at the end (and the next tick tries again).
    const steps = new Steps(`Tournament tick of ${this.gamemode.id}`);
    const step = (name: string, run: () => Promise<TournamentSnapshot | void>): Promise<boolean> =>
      steps.run(name, async () => {
        current = (await run()) ?? current;
      });
    await step('channel ids', () => this.syncChannelIds(current));
    // Before anything that goes by the settings.
    await step('settings', () => this.syncSettings(current));
    // When the phase cannot be advanced the others go on with the phase as it is (they look at the clock too).
    await step('phase', () => this.advancePhase(current));
    // Too few teams at the start.
    if ((current.meta.phase as string) === 'cancelled') {
      await this.finishCancellation(current);
      return;
    }
    await step('status message', () => this.ensureStatusMessage(current));
    if (current.meta.phase === 'running') {
      // The teams are announced before the first round is.
      await step('announcements', () => this.postAnnouncements(current));
      await step('play', () => this.play(current, (error) => steps.note(error)));
      if ((current.meta.phase as string) === 'completed') {
        await this.finishCompletion(current);
        return;
      }
    }
    await step('announcements', () => this.postAnnouncements(current));
    await step('cached phase', () => this.syncCachedPhase(current));
    await step('check-in notice', () => this.notifyCheckInOpen(current));
    await step('reminders', () => this.sendReminder(current));
    await step('notices', () => this.sendNotices(current));
    this.render();
    steps.throwFailure();
  }

  /**
   * DMs that are sent in the background, a few at a time: nobody (and no lock) waits for them, and one that hangs is
   * not waited for either. Unlike reminders none is left out for taking long altogether: they are not sent again.
   */
  private dmLater(playerIds: readonly string[], content: string | ((playerId: string) => string)): void {
    const ids = [...playerIds];
    if (ids.length === 0) return;
    this.lock.detached(() => {
      void forEachBounded(
        ids,
        { limit: DMS_AT_A_TIME, ms: (ids.length + 1) * DM_MS, what: 'sending DMs' },
        async (playerId) => {
          const text = typeof content === 'string' ? content : content(playerId);
          await withTimeout(this.dm(playerId, text), DM_MS, `the DM to ${playerId}`);
        },
      );
    });
  }

  // --- playing -----------------------------------------------------------------------------------------------------

  /**
   * Waits, outside the lock, for the clicks that were made before a deadline that has come: the end of check-in, the
   * end of the poll. What is due then happens in the step that follows.
   */
  private async clicksInTime(): Promise<void> {
    const now = (): number => this.clock.now();
    const { meta } = this.active ?? {};
    if (meta?.phase === 'checkin' && now() >= closesAt(meta)) await this.clicks.settled(closesAt(meta), now);
    const poll = this.weekly.getPoll();
    if (poll?.state === 'open' && now() >= poll.decidesAt) await this.clicks.settled(poll.closesAt, now);
  }

  /**
   * A match ended (or closed): the next step should not wait for the timer. Runs a tick as soon as the lock is
   * free; requests that come while one is waiting are covered by it. Always called detached from the lock.
   */
  private kick(): void {
    if (this.kickQueued || this.stopped) return;
    this.kickQueued = true;
    void this.clicksInTime()
      .then(() =>
        this.lock.runExclusive(async () => {
          this.kickQueued = false;
          await this.runTick();
        }),
      )
      .catch((error) => {
        this.kickQueued = false;
        console.error(`Tournament step failed for gamemode ${this.gamemode.id}:`, error);
      });
  }

  /**
   * One step of a running tournament (under the lock): the runner brings the matches in line with the log; when
   * the log says the tournament is over, that is stored as the phase `completed` (the finishing work follows).
   */
  private async play(
    snapshot: TournamentSnapshot,
    onFailure: (error: unknown) => void = () => undefined,
  ): Promise<TournamentSnapshot> {
    const result = await this.runner.step(snapshot);
    result.failures.forEach(onFailure);
    this.runState = { tournamentId: snapshot.record.id, state: result.state };
    let current = this.remember(result.snapshot);
    if (getPhase(result.state) === 'completed') {
      const now = this.clock.now();
      current = await this.mutate(current.record.id, (meta) =>
        meta.phase === 'running' && meta.run
          ? {
              ...meta,
              phase: 'completed',
              run: {
                ...meta.run,
                // A tournament that was over before and was changed by the council: the players had their DM.
                completion: { at: now, ...(meta.council?.completedBefore ? { playersNotified: true } : {}) },
              },
            }
          : null,
      );
      console.log(`Tournament ${current.record.name} (${current.record.id}): completed`);
    }
    return current;
  }

  /**
   * The rest of a tournament that is over (`meta.phase === 'completed'`): the final status message, the ranking in
   * the weekly channel, the results channel and the LFG channel, a DM to everybody who played, the players free
   * again, the match category gone, and at last the status in the store. Every step is skipped when it is done, so
   * the tick calls this until it is through. The category is only removed once the last match has closed (the
   * players read the result of the final in its channel for a moment).
   */
  private async finishCompletion(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const { id, name } = snapshot.record;
    // Everything below depends on the log.
    const loaded = await loadLog(this.store, id);
    if (!loaded) throw new TournamentGoneError(id);
    const { state } = loaded;
    this.runState = { tournamentId: id, state };
    const steps = new Steps(`Completion of tournament ${id}`);
    let current = snapshot;
    await steps.run('queue block', () => this.ports.syncQueueBlock({ id, name }, []));

    // The final picture is drawn outside the lock; a kick brings us back here when it is ready.
    const images = this.finalImagesOf(current);
    if (images === 'pending') {
      steps.throwFailure();
      return current;
    }

    await steps.run('status message', () => this.finishStatusMessage(current, images));
    await steps.run('announcements', async () => {
      current = await this.postAnnouncements(current, images);
      const announced = current.meta.announcements.completed;
      if (
        announced?.weeklyMessageId === undefined ||
        announced?.lfgMessageId === undefined ||
        announced?.resultsMessageId === undefined
      ) {
        throw new Error('the final ranking is not announced yet');
      }
    });

    await steps.run('DMs', async () => {
      if (!current.meta.run?.completion || current.meta.run.completion.playersNotified) return;
      // At most once: the flag is stored before the DMs go out.
      current = await this.mutate(id, (meta) =>
        meta.run?.completion && !meta.run.completion.playersNotified
          ? { ...meta, run: { ...meta.run, completion: { ...meta.run.completion, playersNotified: true } } }
          : null,
      );
      const ranking = getFinalRanking(state) ?? [];
      const weeklyChannelId = current.meta.channels.weeklyChannelId;
      this.dmLater(participantsOf(state), (playerId) => {
        const team = state.teams.find((candidate) => candidate.players.includes(playerId));
        const rank = team ? (ranking.find((entry) => entry.teamId === team.id)?.rank ?? null) : null;
        return TEXT.completedDm(name, rank, weeklyChannelId);
      });
    });

    // Matches that still show their result close by themselves in a moment; their close asks for the next step.
    const closing = this.runner.liveMatches().length > 0;
    if (!closing) {
      await steps.run('matches', () => this.runner.endAll(id, 'The tournament is over'));
      await steps.run('results', async () => {
        await this.runner.settleRest(current, state);
        await this.runner.correctResults(id, state);
      });
      await steps.run('match category', async () => {
        current = await this.removeMatchCategory(current);
      });
    }
    // Closed only when all of that is done: afterwards no tick looks at it again.
    steps.throwFailure();
    if (closing) return current;

    const fresh = await this.store.load(id);
    if (!fresh) throw new TournamentGoneError(id);
    if (fresh.record.status === 'active') {
      const closed = await this.store.appendEvents(id, fresh.events.length, [], {
        status: 'completed',
        phase: 'completed',
        updatedAt: this.clock.now(),
      });
      if (!closed.ok) throw new Error(`could not close tournament ${id}: ${closed.error.code}`);
    }
    this.detach();
    this.desk.request(id);
    return { record: { ...current.record, status: 'completed', phase: 'completed' }, meta: current.meta };
  }

  /** The pictures of the final state: null when there are none (text it is), 'pending' while they are drawn. */
  private finalImagesOf(snapshot: TournamentSnapshot): ImageFile[] | null | 'pending' {
    const tournamentId = snapshot.record.id;
    if (this.finalImages?.tournamentId === tournamentId) {
      return this.finalImages.drawn === undefined ? 'pending' : this.finalImages.drawn;
    }
    const set = this.imagesOf(snapshot);
    if (!set) return null;
    const entry: { tournamentId: string; drawn?: ImageFile[] | null } = { tournamentId };
    this.finalImages = entry;
    this.lock.detached(() => {
      void renderImages(set).then((drawn) => {
        entry.drawn = drawn;
        this.kick();
      });
    });
    return 'pending';
  }

  private permanentWeekly(): TextChannel | null {
    if (!this.permanent) return null;
    return (this.guild.channels.cache.get(this.permanent.weekly.id) as TextChannel | undefined) ?? null;
  }

  private councilChannel(): TextChannel | null {
    if (!this.permanent) return null;
    return (this.guild.channels.cache.get(this.permanent.council.id) as TextChannel | undefined) ?? null;
  }

  /**
   * Who is in the council as far as channel permissions say: every member and role that the council text channel
   * lets in by an overwrite (everyone and the bot aside). They get the same access to the match channels.
   */
  private councilAccess(): MatchExtraAccess[] {
    const channel = this.councilChannel();
    if (!channel) return [];
    const access: MatchExtraAccess[] = [];
    for (const overwrite of channel.permissionOverwrites.cache.values()) {
      if (overwrite.id === this.guild.roles.everyone.id || overwrite.id === this.client.user?.id) continue;
      const isRole = overwrite.type === OverwriteType.Role;
      if (overwrite.allow.has(PermissionFlagsBits.ViewChannel)) {
        access.push({ id: overwrite.id, type: isRole ? 'role' : 'member' });
      } else if (!isRole && overwrite.deny.has(PermissionFlagsBits.ViewChannel)) {
        // Somebody a role would make a member of the council, and who was taken out of it by hand.
        access.push({ id: overwrite.id, type: 'member', denied: true });
      }
    }
    return access.sort((a, b) => a.id.localeCompare(b.id));
  }

  private runView(state: TournamentState): RunView {
    return { state, channelOf: (encounterId) => this.runner.channelOf(encounterId) };
  }

  private runViewFor(snapshot: TournamentSnapshot): RunView | undefined {
    return this.runState?.tournamentId === snapshot.record.id ? this.runView(this.runState.state) : undefined;
  }

  /** Tells everybody who is signed up, once and by DM, that check-in is open. */
  private async notifyCheckInOpen(snapshot: TournamentSnapshot): Promise<void> {
    const { record, meta } = snapshot;
    if (meta.phase !== 'checkin' || meta.checkinNotified || !beforeStart(meta, this.clock.now())) return;
    const marked = await this.mutate(record.id, (current) =>
      current.phase === 'checkin' && !current.checkinNotified ? { ...current, checkinNotified: true } : null,
    );
    this.dmLater(
      activeEnrolments(marked.meta).map((enrolment) => enrolment.playerId),
      TEXT.checkinOpenDm(record.name, meta, meta.channels.weeklyChannelId),
    );
  }

  /** The reminder that is due now, if there is one, see reminders.ts. */
  private async sendReminder(snapshot: TournamentSnapshot): Promise<void> {
    const config = this.gamemode.tournament?.reminders;
    const now = this.clock.now();
    const due = (meta: ServiceMeta) => dueReminder(meta, config, snapshot.record.createdAt, now);
    const found = due(snapshot.meta);
    if (!found) return;
    // At most once: stored before the first DM goes out.
    const { record, meta } = await this.mutate(snapshot.record.id, (current) => {
      const still = due(current);
      return still && { ...current, reminded: still.reminded };
    });
    const { reminder } = found;
    const late = (enrolment: Enrolment | undefined): boolean => enrolment?.checkedInAt == null;
    const to = activeEnrolments(meta).filter((enrolment) => reminder.to === 'everybody' || late(enrolment));
    const { weeklyChannelId } = meta.channels;
    const link =
      `https://discord.com/channels/${this.guild.id}/${weeklyChannelId}` +
      (meta.statusMessageId ? `/${meta.statusMessageId}` : '');
    // Outside the lock, a few at a time: check-ins go on meanwhile, and who has checked in by then is left alone.
    this.lock.detached(
      () =>
        void forEachBounded(
          to,
          { limit: DMS_AT_A_TIME, ms: REMINDERS_MS, what: 'reminding players' },
          async (e) => {
            const active = this.active?.record.id === record.id ? this.active.meta : null;
            const current = active?.enrolments[e.playerId];
            if (!active || !isActive(current) || (reminder.to === 'notCheckedIn' && !late(current))) return;
            await withTimeout(
              this.dm(e.playerId, reminderDm(record.name, meta, reminder, current as Enrolment, link)),
              DM_MS,
              'a reminder',
            );
          },
        ),
    );
  }

  /**
   * Moves the start of the tournament to `minutes` from now and opens check-in at once (for trial runs). Only
   * before the start. Returns the tournament, or why not.
   */
  async startNow(input: { by: string; minutes: number }): Promise<ServiceResult<TournamentSnapshot>> {
    return this.lock.runExclusive(async () => {
      const minutes = Math.floor(input.minutes);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_START_NOW_MINUTES) {
        return { ok: false, error: `The start must be between 1 and ${MAX_START_NOW_MINUTES} minutes from now.` };
      }
      const found: { refusal: string | null } = { refusal: null };
      let snapshot: TournamentSnapshot;
      try {
        const record = await this.store.findActiveByGamemode(this.gamemode.id);
        if (!record) return { ok: false, error: 'This gamemode has no active tournament.' };
        const now = this.clock.now();
        snapshot = await this.mutate(record.id, (meta) => {
          found.refusal = null;
          if (meta.phase !== 'registration' && meta.phase !== 'checkin') {
            found.refusal = `**${inlineName(record.name, 100)}** has started already (phase: ${meta.phase}).`;
            return null;
          }
          if (meta.phase === 'checkin' && now >= closesAt(meta)) {
            found.refusal = `**${inlineName(record.name, 100)}** is starting right now.`;
            return null;
          }
          const startAt = now + minutes * 60 * 1000;
          const checkinOpensAt = Math.min(now, meta.checkinOpensAt);
          const checkinMinutes = Math.max(0, Math.round((startAt - checkinOpensAt) / 60000));
          const moved = withAction(meta, {
            at: now,
            by: input.by,
            type: 'startMoved',
            before: startTimesOf(meta),
            after: { startAt, checkinOpensAt, checkinMinutes },
          });
          return {
            ...moved,
            phase: 'checkin',
            startAt,
            timesSetAt: now,
            checkinOpensAt,
            // The players get the new time (and that check-in is open) by the DM below.
            checkinNotified: true,
            checkin: {
              ...(meta.checkin && meta.phase === 'checkin' ? meta.checkin : { openedAt: now, seenAt: now, downMs: 0 }),
              // The administrator decided on this time: it is not postponed for being short.
              shortenedTo: minutes + graceMinutesOf(meta),
            },
            checkinMinutes,
          };
        });
      } catch (error) {
        console.error(`Could not move the start of the tournament of ${this.gamemode.id}:`, error);
        return {
          ok: false,
          error:
            '⚠️ The start may not have been moved (the storage failed). Look at the tournament message or at ' +
            '/tournament_info in a moment, and try again if it still shows the old time.',
        };
      }
      if (found.refusal !== null) return { ok: false, error: found.refusal };
      console.log(`Tournament ${snapshot.record.id}: start moved to ${snapshot.meta.startAt} by ${input.by}`);
      const channel = this.weeklyChannel(snapshot.meta);
      try {
        await channel?.send({
          content:
            `⏩ **${inlineName(snapshot.record.name, 100)}** now starts ${discordTimeWithRelative(snapshot.meta.startAt)}. ` +
            `Check-in is open${closing(snapshot.meta)}: press **Check in** on the tournament message.`,
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        console.error('Could not announce the new start time:', error);
      }
      this.dmLater(
        activeEnrolments(snapshot.meta).map((enrolment) => enrolment.playerId),
        TEXT.startMovedDm(snapshot.record.name, snapshot.meta, snapshot.meta.channels.weeklyChannelId, ''),
      );
      await this.runTick();
      return { ok: true, value: this.active ?? snapshot };
    });
  }

  /**
   * Looks after the permanent channels: recreates what somebody deleted, keeps the council channel private and the
   * council voice channel in step with it. Every part on its own, and none of them stops the tick: check-in has to
   * open also while a lounge cannot be recreated. Never throws; a problem is alerted once until it is solved.
   */
  private async repairChannels(): Promise<void> {
    const { permanent } = this;
    if (!permanent) return;
    const attempt = async (what: string, work: () => Promise<void>): Promise<void> => {
      const key = `channels:${what}`;
      try {
        await work();
        this.reported.delete(key);
      } catch (error) {
        console.error(`Tournament channels of ${this.gamemode.id}: could not repair ${what}:`, error);
        if (this.reported.has(key)) return;
        this.reported.add(key);
        alertAdmins(`TOURNAMENT CHANNEL PROBLEM: could not repair ${what} (gamemode ${this.gamemode.id})`, error);
      }
    };

    const recreated: string[] = [];
    let councilGone = false;
    for (const key of ['weekly', 'council', 'lounge', 'councilVoice'] as PermanentChannelKey[]) {
      const { name } = permanent[key];
      if (this.guild.channels.cache.has(permanent[key].id)) continue;
      await attempt(`the deleted channel ${name}`, async () => {
        console.error(`Tournament channel ${name} of ${this.gamemode.id} is gone and is created again`);
        const ensured = await ensurePermanentChannel(this.client, this.guild, this.category, this.gamemode.id, key);
        (permanent as unknown as Record<PermanentChannelKey, unknown>)[key] = ensured.channel;
        recreated.push(name);
        if (key === 'council' && ensured.created) councilGone = true;
      });
    }
    if (recreated.length > 0) {
      alertAdmins(
        `TOURNAMENT CHANNEL RECREATED: ${recreated.join(', ')} (gamemode ${this.gamemode.id}) was deleted and has ` +
          `been created again.${councilGone ? ' The new council channel is empty: hand out the access to it again.' : ''}`,
      );
    }

    if (!this.guild.channels.cache.has(permanent.council.id)) return;
    const botId = this.client.user!.id;
    await attempt('the privacy of the council channel', async () => {
      const open = openToEveryone(permanent.council, this.guild);
      if (!(await repairCouncilChannel(permanent.council, this.guild, botId)) || !open) return;
      alertAdmins(
        `TOURNAMENT COUNCIL CHANNEL WAS OPEN TO EVERYONE: ${permanent.council.name} (gamemode ${this.gamemode.id}) is ` +
          'private again. To add somebody to the council, give that member or role access to the channel.',
      );
    });
    if (!this.guild.channels.cache.has(permanent.councilVoice.id)) return;
    await attempt('the permissions of the council voice channel', async () => {
      await syncCouncilVoice(permanent.council, permanent.councilVoice, this.guild, botId);
    });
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
      const channels = { ...meta.channels, ...this.channelIds(meta.channels.matchCategoryId) };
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
        meta.phase === 'registration' && now >= meta.checkinOpensAt
          ? { ...meta, phase: 'checkin', checkin: { ...meta.checkin, openedAt: now, seenAt: now, downMs: 0 } }
          : null,
      );
      if (current.meta.phase === 'checkin') {
        console.log(`Tournament ${current.record.name} (${current.record.id}): check-in is open`);
      }
    }
    if (current.meta.phase !== 'checkin') return current;
    if (now >= closesAt(current.meta)) {
      if (this.clicks.waiting(closesAt(current.meta), now)) {
        // Somebody checked in (or signed up) in time and is still waiting for the lock: the next step starts it.
        this.lock.detached(() => this.kick());
        return current;
      }
      return this.onStartDue(current);
    }
    current = await this.decideSize(current);
    const seenAt = current.meta.checkin?.seenAt;
    if (seenAt === undefined || now - seenAt < CHECKIN_NOTE_MS) return current;
    return this.mutate(current.record.id, (meta) =>
      meta.phase === 'checkin' && meta.checkin ? { ...meta, checkin: noteCheckin(meta.checkin, now) } : null,
    );
  }

  /** Check-in is open: the one time an automatic team size looks at the number of players, see decideAtCheckin. */
  private async decideSize(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const sizes = sizesOf(this.gamemode);
    const now = this.clock.now();
    if (!decideAtCheckin(snapshot.meta, capacityRulesOf(snapshot.record), sizes, now)) return snapshot;
    let effect: SizeEffect | undefined;
    const decided = await this.mutate(snapshot.record.id, (meta, record) => {
      const result = decideAtCheckin(meta, capacityRulesOf(record), sizes, now);
      effect = result?.effect;
      if (!result || !effect) return result?.meta ?? null;
      const reason = SIZE_TEXT.enough(result.players);
      return withAction(result.meta, { at: now, by: 'system', type: 'effect', effect, reason });
    });
    if (effect) this.tellConversion(decided, effect, SIZE_TEXT.enough(activeEnrolments(decided.meta).length));
    return decided;
  }

  /** The teams have another size: a post for everybody, and DMs to those whose team it changes something for. */
  private tellConversion({ record, meta }: TournamentSnapshot, effect: SizeEffect, why?: string): void {
    console.log(`Tournament ${record.name} (${record.id}): ${describeSize(effect)}`);
    this.postLater(this.weeklyChannel(meta), sizeAnnouncement(record, meta, effect, why));
    const texts = sizeDms(record, meta, effect);
    this.dmLater([...texts.keys()], (playerId) => texts.get(playerId) as string);
  }

  /**
   * Check-in is to close, but the bot was not there while the players should have checked in: they get the time they
   * missed, and the start moves. Goes only by when the bot was there; nothing a player does can cause it. Null when
   * the tournament is to start now: the players had their time, an administrator wanted it this short, or it was
   * postponed often enough.
   */
  private async postponeStart(snapshot: TournamentSnapshot): Promise<TournamentSnapshot | null> {
    const { record, meta } = snapshot;
    if (!meta.checkin) return null;
    const now = this.clock.now();
    const { minCheckinMinutes } = runSettingsOf(settingsOf(record));
    const isDue = (current: ServiceMeta): boolean => {
      const { checkin, checkinOpensAt } = current;
      const closes = closesAt(current);
      if (!checkin || (checkin.postponements ?? 0) >= MAX_POSTPONEMENTS) return false;
      const { openedAt, downMs } = noteCheckin(checkin, closes);
      const real = Math.max(0, closes - openedAt - downMs);
      // Never more than was planned: check-in may be shorter than the minimum on purpose.
      const planned = closes - Math.max(checkinOpensAt, record.createdAt);
      const owed = Math.min(minCheckinMinutes * 60_000, planned, (checkin.shortenedTo ?? Infinity) * 60_000);
      return real + CHECKIN_TOLERANCE_MS < owed;
    };
    if (!isDue(meta)) return null;
    // The time after the start counts: players can check in then, too. The new start itself is ahead in any case.
    const ahead = Math.max(1, minCheckinMinutes - graceMinutesOf(meta)) * 60_000;
    const startAt = Math.ceil((now + ahead) / POSTPONED_STEP_MS) * POSTPONED_STEP_MS;
    const postponed = await this.mutate(record.id, (current) => {
      if (current.phase !== 'checkin' || !isDue(current)) return null;
      const count = (current.checkin?.postponements ?? 0) + 1;
      const checkinMinutes = Math.max(0, Math.round((startAt - current.checkinOpensAt) / 60000));
      return {
        ...withAction(current, {
          at: now,
          by: 'system',
          type: 'startMoved',
          reason: 'the bot was not available during check-in',
          before: startTimesOf(current),
          after: { startAt, checkinOpensAt: current.checkinOpensAt, checkinMinutes },
        }),
        startAt,
        timesSetAt: now,
        checkinMinutes,
        checkinNotified: true,
        checkin: { openedAt: now, seenAt: now, downMs: 0, postponements: count },
        announcements: {
          ...current.announcements,
          // The post about the new time says that check-in is open.
          checkin: { weeklyMessageId: null, lfgMessageId: null, ...current.announcements.checkin },
        },
      };
    });
    if (postponed.meta.startAt !== startAt) return postponed;
    console.log(
      `Tournament ${record.name} (${record.id}): the bot was down during check-in, start moved to ${startAt}`,
    );
    alertAdmins(
      `TOURNAMENT POSTPONED: ${inlineName(record.name, 100)} starts ${discordTime(startAt, 'f')}, the bot was down during check-in`,
    );
    this.dmLater(
      activeEnrolments(postponed.meta).map((enrolment) => enrolment.playerId),
      TEXT.startMovedDm(
        record.name,
        postponed.meta,
        postponed.meta.channels.weeklyChannelId,
        ', because the bot was not available during check-in',
      ),
    );
    return postponed;
  }

  /**
   * Check-in closes (`closesAt`: the start plus the grace). Who did not check in is dropped (a recorded no-show), the checked-in
   * players are admitted in list order as far as they fill complete teams, the rest is on standby. With fewer than
   * `minTeams` teams the tournament is cancelled (the same path as `cancel()`); otherwise the teams are drafted,
   * the layout is frozen and the first round is paired, all in ONE append to the core's log, and then the phase
   * becomes `running`.
   *
   * Happens once: the log is the witness. If the bot dies between the append and the phase change, the next tick
   * finds the layout in the log and only changes the phase. Runs under the lock, so a check-in or withdrawal that
   * races the deadline is either before it (and counts) or after it (and is refused).
   */
  private async onStartDue(due: TournamentSnapshot): Promise<TournamentSnapshot> {
    const now = this.clock.now();
    let snapshot = due;
    const { id } = due.record;
    const loaded = await loadLog(this.store, id);
    if (!loaded) throw new TournamentGoneError(id);

    if (!loaded.state.layout) {
      const postponed = await this.postponeStart(snapshot);
      if (postponed) return postponed;
    }

    const left = loaded.state.layout ? new Set<string>() : await this.checkedInButGone(due.meta);
    if (!loaded.state.layout) snapshot = await this.fallBackToSmall(snapshot, left);
    const { record, meta } = snapshot;
    const settings = settingsOf(record);
    const outcome = closeCheckIn(meta, capacityRulesOf(record), left);
    const names: Record<string, string> = {};
    let state = loaded.state;
    let tooNew: ReadonlySet<string> = new Set();
    if (!state.layout) {
      if (!outcome.canStart) {
        const reason = TEXT.tooFewTeams(outcome.teamCount, settings.minTeams, settings.teamSize);
        console.log(`Tournament ${record.name} (${record.id}): cancelled at the start, ${reason}`);
        return this.mutate(record.id, (current) =>
          current.phase === 'checkin'
            ? { ...current, phase: 'cancelled', cancellation: { at: now, by: 'system', reason, from: current.phase } }
            : null,
        );
      }

      const counted = await this.countVoters(snapshot, left);
      if (counted === 'wait') return this.mutate(record.id, () => null);
      tooNew = counted;
      Object.assign(names, await this.lookUpNames([...outcome.admitted, ...outcome.standby]));
      let ordinals = new Map<string, number>();
      if (settings.draftMethod === 'fair') {
        try {
          ordinals = await this.ports.ratingOrdinals(outcome.admitted);
        } catch (error) {
          // Better a draft without ratings than no tournament.
          console.error(`Tournament ${record.id}: could not read the ratings for the draft:`, error);
          alertAdmins(
            `TOURNAMENT DRAFT WITHOUT RATINGS: ${inlineName(record.name, 100)}, the ratings could not be read`,
            error,
          );
        }
      }
      const patch = sizeForLog(loaded.state.settings, record, meta);
      const size = patch ? { settings: patch } : {};
      const together = runSettingsOf(settings).premadeTeams ? outcome.teams : [];
      const teams = buildTeams({
        seed: record.config.seed,
        settings,
        players: outcome.admitted,
        ordinals,
        names: new Map(Object.entries(names)),
        premade: together.map(({ id, players }) => ({ id, players, name: teamById(meta, id)?.name ?? id })),
      });
      const appended = await appendToLog(
        this.store,
        record.id,
        (current) => {
          if (current.layout) return [];
          const system = { now, actor: 'system', role: 'system' as const };
          const batch = new EventBatch(current);
          for (const playerId of outcome.dropped) {
            batch.run((before) => recordNoShow(before, { kind: 'missedCheckIn', playerId }, system));
          }
          for (const playerId of outcome.gone) {
            batch.run((before) => recordNoShow(before, { kind: 'other', playerId, note: LEFT_SERVER }, system));
          }
          const steps = [
            batch.run((before) => finaliseTeams(before, { teams, standby: outcome.standby, ...size }, system)),
            batch.run((before) => freezeLayout(before, system)),
            batch.advance(now),
          ];
          const failed = steps.find((result) => !result.ok);
          if (failed && !failed.ok) {
            throw new Error(`the tournament cannot start: ${failed.error.code}: ${failed.error.message}`);
          }
          return batch.events;
        },
        (current) => ({ status: current.status, phase: 'running', updatedAt: now }),
      );
      state = appended.state;
    } else {
      // The bot died right after the draft. Nobody waits now: what cannot be counted at once counts.
      const counted = await this.countVoters(snapshot, left, 0);
      if (counted !== 'wait') tooNew = counted;
      Object.assign(names, await this.lookUpNames(participantsOf(state)));
    }
    this.runState = { tournamentId: record.id, state };

    // The votes are counted once, here. Nobody can vote since check-in closed, so counting again after a crash gives the same.
    const run = runSettingsOf(settings);
    const goneVoters = new Set([...(await this.goneOf(votersIn(meta))), ...tooNew]);
    const known = knownMapsOf(this.gamemode, settings.teamSize);
    // From the log: the same after a crash. Who only waits as a substitute has no say in who gets a seat.
    const admitted = new Set(state.teams.flatMap((team) => team.players));
    const started = await this.mutate(record.id, (current) => {
      if (current.phase !== 'checkin') return null;
      const mapPool = run.mapVoting
        ? chosenMaps(current, { size: run.mapPoolSize, minimum: run.minVotedMaps }, known, goneVoters)
        : null;
      return {
        ...current,
        phase: 'running',
        // The log knows the size of the teams by now.
        ...(current.size ? { settings: state.settings } : {}),
        run: { startedAt: now, names, announced: {}, ...(mapPool ? { mapPool } : {}) },
        ...(run.councilElection
          ? {
              election: countElection(
                current,
                { seats: run.councilSeats, minVotes: run.councilMinVotes },
                admitted,
                goneVoters,
                now,
              ),
            }
          : {}),
      };
    });
    if (started.meta.phase !== 'running') return started;
    console.log(
      `Tournament ${record.name} (${record.id}): started with ${plural(state.teams.length, 'team')}, ` +
        `${state.standby.length} standby, ${outcome.dropped.length} dropped, ${outcome.gone.length} left the server`,
    );

    // Out of the queues before anything else; the DMs go out in the background.
    const kept = keptOutOf(state, started.meta, this.clock.now());
    await this.ports.syncQueueBlock({ id: record.id, name: record.name }, kept.players, kept.byCouncil);
    const started_state = state;
    this.dmLater(participantsOf(state), (playerId) => {
      const team = started_state.teams.find((candidate) => candidate.players.includes(playerId));
      if (!team) return TEXT.standbyDm(record.name, started_state.standby.indexOf(playerId) + 1);
      return TEXT.startedDm(
        record.name,
        team.name,
        team.players.filter((id) => id !== playerId),
      );
    });
    this.dmLater(outcome.dropped, TEXT.droppedNoCheckinDm(record.name));
    return started;
  }

  /** Too few checked in for teams of three (an automatic size), but enough for teams of two, see fallBack. */
  private async fallBackToSmall(snapshot: TournamentSnapshot, left: ReadonlySet<string>): Promise<TournamentSnapshot> {
    const sizes = sizesOf(this.gamemode);
    const now = this.clock.now();
    if (!fallBack(snapshot.meta, capacityRulesOf(snapshot.record), sizes, left, now)) return snapshot;
    let effect: SizeEffect | undefined;
    let why = '';
    const small = await this.mutate(snapshot.record.id, (meta, record) => {
      const result = fallBack(meta, capacityRulesOf(record), sizes, left, now);
      effect = result?.effect;
      if (!result) return null;
      why = SIZE_TEXT.tooFew(result.players);
      return withAction(result.meta, { at: now, by: 'system', type: 'effect', effect: result.effect, reason: why });
    });
    // Everybody gets their team by DM in a moment.
    if (effect) this.postLater(this.weeklyChannel(small.meta), sizeAnnouncement(small.record, small.meta, effect, why));
    return small;
  }

  /** What the council has decided about who may vote, for a tournament that is created now. */
  private async voteRuleNow(): Promise<Pick<ServiceMeta, 'voteRule'>> {
    try {
      return { voteRule: councilRule(await this.weekly.read()) };
    } catch (error) {
      // Written by a newer bot: hands off, but it does not keep a tournament from being created.
      if (error instanceof MetaVersionError) return {};
      throw error;
    }
  }

  /** The rated queue matches it takes to vote and contribute in this tournament. */
  private minimumIn({ record, meta }: TournamentSnapshot): number {
    return this.weekly.minimumFor({ at: record.createdAt, rule: meta.voteRule });
  }

  /**
   * Who voted on the maps or the council, or stands for it, and played too few rated matches for that, see
   * eligibility.ts. 'wait': that cannot be read, and the start waits for it. Only for minutes, everybody is there.
   */
  private async countVoters(
    { record, meta }: TournamentSnapshot,
    gone: ReadonlySet<string>,
    patienceMs = startPatienceMs(this.gamemode),
  ): Promise<ReadonlySet<string> | 'wait'> {
    const voters = votersIn(meta).filter((playerId) => !gone.has(playerId));
    if (voters.length === 0) return new Set();
    // As it is stored: the minimum of an older tournament follows from the decisions.
    await this.weekly.read();
    const counted = await this.eligibility.count(voters, this.minimumIn({ record, meta }), {
      failedAt: meta.checkin?.countFailedAt,
      dueAt: closesAt(meta),
      patienceMs,
      now: () => this.clock.now(),
    });
    if (counted.kind === 'known') return counted.tooNew;
    const what = `the matches of the voters of ${inlineName(record.name, 100)} (${record.id}) cannot be counted`;
    console.error(`Tournament: ${what}:`, counted.error);
    if (counted.kind === 'everybody') {
      alertAdmins(`TOURNAMENT VOTES COUNTED WITHOUT THE MINIMUM OF MATCHES: ${what}`, counted.error);
      return new Set();
    }
    if (counted.first) {
      await this.mutate(record.id, (current) =>
        current.phase === 'checkin' && current.checkin
          ? { ...current, checkin: { ...current.checkin, countFailedAt: counted.since } }
          : null,
      );
      const minutes = Math.round(patienceMs / 60_000);
      alertAdmins(
        `TOURNAMENT START WAITS: ${what}. It starts in ${plural(minutes, 'minute')} at the latest`,
        counted.error,
      );
    }
    return 'wait';
  }

  private rememberName(interaction: CouncilInteraction): void {
    const member = interaction.member;
    const name = member && 'displayName' in member ? member.displayName : null;
    if (typeof name === 'string') this.displayNames.set(interaction.user.id, name);
  }

  /**
   * The display names of these players, '' for one that cannot be found. A few lookups at a time and only for a few
   * seconds (the start holds the lock meanwhile); who was not reached by then has the name the bot saw last.
   */
  private async lookUpNames(playerIds: readonly string[]): Promise<Record<string, string>> {
    await forEachBounded(
      playerIds,
      { limit: NAME_LOOKUPS, ms: NAME_LOOKUP_MS, what: 'looking up the names of the players' },
      async (playerId) => {
        const simulated = testPlayerName(playerId);
        if (simulated) {
          this.displayNames.set(playerId, simulated);
          return;
        }
        const member = await fetchMember(this.guild, playerId);
        const name = member?.displayName ?? member?.user.username;
        if (name) this.displayNames.set(playerId, name);
      },
    );
    return Object.fromEntries(playerIds.map((playerId) => [playerId, this.displayNames.get(playerId) ?? '']));
  }

  /**
   * Who checked in but is not a member of the server any more. Discord is asked for each of them, for a limited time;
   * only its clear "no such member" counts. Nobody is out because a lookup failed.
   */
  private checkedInButGone(meta: ServiceMeta): Promise<Set<string>> {
    const checkedIn = activeEnrolments(meta).filter((enrolment) => enrolment.checkedInAt != null);
    return this.goneOf(checkedIn.map((enrolment) => enrolment.playerId));
  }

  private async goneOf(playerIds: readonly string[]): Promise<Set<string>> {
    const gone = new Set<string>();
    await forEachBounded(
      playerIds,
      { limit: NAME_LOOKUPS, ms: NAME_LOOKUP_MS, what: 'checking that the players are still in the server' },
      async (playerId) => {
        const member = await lookUpMember(this.guild, playerId);
        if (member === 'gone') gone.add(playerId);
        else if (member !== 'unknown') this.displayNames.set(playerId, member.displayName ?? member.user.username);
      },
    );
    return gone;
  }

  /**
   * Whom the newest election gave a seat, and their access to the council channel. In every tick, whether there is a
   * tournament or not: a seat lasts until the next election.
   */
  private async syncSeats(): Promise<void> {
    const channel = this.councilChannel();
    const botId = this.client.user?.id;
    if (!channel || !botId) return;
    let known: ReturnType<typeof seatsOf>;
    try {
      known = seatsOf(await this.weekly.read());
    } catch (error) {
      // Written by a newer bot: hands off. The weekly cycle tells the administrators.
      if (error instanceof MetaVersionError) return;
      throw error;
    }

    const views: ElectionView[] = [];
    const active = this.active;
    if (active?.meta.election?.result) {
      const { id } = active.record;
      const run = this.runState?.tournamentId === id ? this.runState : await loadLog(this.store, id);
      const view = run && electionViewOf(id, active.meta, run.state);
      if (view) views.push(view);
    }
    let missed = false;
    if (this.electionsStale) {
      const recent = (await this.store.listRecent(this.gamemode.id, ELECTIONS_BACK)).map((record) => record.id);
      for (const id of new Set([...recent, ...(known ? [known.tournamentId] : [])])) {
        const loaded = id === active?.record.id ? null : await this.loadQuietly(id, () => (missed = true));
        if (!loaded?.meta.election?.result) continue;
        const run = await loadLog(this.store, id);
        const view = run && electionViewOf(id, loaded.meta, run.state);
        if (view) views.push(view);
      }
    }
    // What an administrator decided comes first: the seats go around it.
    if (Object.keys(accessTodoOf(await this.weekly.read())).length > 0) await this.access.carryOut(channel);
    // The newest last: that is the one that stays.
    for (const view of views.sort((a, b) => a.at - b.at)) {
      await this.weekly.mutate((data) =>
        withElection(data, view, channel.id, (playerId) => looksOurs(channel, playerId)),
      );
    }
    // What could not be read is read with the next tick.
    this.electionsStale = missed;
    await this.seatAccess.sync({
      channel,
      botId,
      now: () => this.clock.now(),
      mutate: (change) => this.weekly.mutate(change),
    });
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
   * Looks for the stored status message and works on it from then on. 'gone': there is none (never posted, or it or
   * its channel was deleted). 'failed': Discord did not say; the stored id is kept and the next tick asks again.
   */
  private async findStatusMessage(snapshot: TournamentSnapshot): Promise<'attached' | 'gone' | 'failed'> {
    const { record, meta } = snapshot;
    // Posted, but its id is not stored yet.
    if (this.unsavedStatusMessage?.tournamentId === record.id && this.status.messageId !== null) return 'attached';
    const channel = this.weeklyChannel(meta);
    if (!channel || !meta.statusMessageId || this.goneMessages.has(meta.statusMessageId)) return 'gone';
    try {
      this.status.attach(await channel.messages.fetch(meta.statusMessageId));
      return 'attached';
    } catch (error) {
      if (isGone(error)) return 'gone';
      console.error(`Could not fetch the status message of tournament ${record.id}:`, error);
      return this.status.messageId === meta.statusMessageId ? 'attached' : 'failed';
    }
  }

  /** Attaches to the stored status message, or posts a new one (and stores its id) when there is none any more. */
  private async ensureStatusMessage(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const { record, meta } = snapshot;
    const channel = this.weeklyChannel(meta);
    if (!channel) return snapshot;
    // A message that was posted but whose id could not be stored is not posted a second time.
    let message = this.unsavedStatusMessage?.tournamentId === record.id ? this.unsavedStatusMessage.message : null;
    if (message && this.goneMessages.has(message.id)) message = null;
    if (!message) {
      if ((await this.findStatusMessage(snapshot)) !== 'gone') return snapshot;
      if (meta.statusMessageId) {
        console.log(`The status message of tournament ${record.id} was deleted; posting a new one`);
      }
      // Text only: the pictures follow in a moment, drawn outside the lock.
      const payload = renderStatus(record, meta, this.clock.now(), this.runViewFor(snapshot));
      const prefix = buttonId(record.id, '');
      const earlier = await this.own.find(
        channel,
        (post) => post.embeds.length > 0 && customIdsOf(post).some((customId) => customId.startsWith(prefix)),
        record.createdAt,
      );
      message = earlier ?? (await channel.send({ ...payload }));
      this.unsavedStatusMessage = { tournamentId: record.id, message };
      this.status.attach(message, earlier ? null : payload);
    }
    const messageId = message.id;
    const stored = await this.mutate(record.id, (current) => ({ ...current, statusMessageId: messageId }));
    this.unsavedStatusMessage = null;
    return stored;
  }

  private detach(): void {
    this.status.detach();
    this.active = null;
    this.runState = null;
    this.finalImages = null;
    this.unsavedStatusMessage = null;
  }

  /** What the status message of this tournament shows: the text (short or full) and the pictures. */
  private viewOf(snapshot: TournamentSnapshot): StatusView {
    const { record, meta } = snapshot;
    const now = this.clock.now();
    const run = this.runViewFor(snapshot);
    return {
      payload: (withImages) => renderStatus(record, meta, now, run, { withImages }),
      images: this.imagesOf(snapshot),
    };
  }

  /** The pictures of a tournament right now; null when there are none (cancelled, or the bot cannot draw). */
  private imagesOf(snapshot: TournamentSnapshot): ImageSet | null {
    const { record, meta } = snapshot;
    const now = this.clock.now();
    const renderer = this.images;
    try {
      if (!renderer.available()) return null;
      if (meta.phase === 'registration' || meta.phase === 'checkin') {
        return registrationImages({
          record,
          meta,
          now,
          renderer,
          namesOf: async (playerIds) => {
            const names = Object.entries(await this.lookUpNames(playerIds));
            return new Map(names.filter(([, name]) => name !== ''));
          },
        });
      }
      const state = this.runState?.tournamentId === record.id ? this.runState.state : null;
      if (!state || (meta.phase !== 'running' && meta.phase !== 'completed')) return null;
      return overviewImages({ record, meta, state, now, renderer });
    } catch (error) {
      console.error(`Could not prepare the images of tournament ${record.id}:`, error);
      return null;
    }
  }

  /** Shows the tournament as last seen in its status message (debounced; nothing happens when nothing changed). */
  private render(): void {
    const { active } = this;
    if (!active || this.stopped || this.status.messageId === null) return;
    if (this.status.messageId !== active.meta.statusMessageId) return;
    // The edits and uploads happen later, in timers that must not look like "inside the lock".
    this.lock.detached(() => this.status.update(this.viewOf(active)));
  }

  // --- announcements and DMs ---------------------------------------------------------------------------------------

  /**
   * Posts the announcements that are due and not posted yet, and stores the ids of the posts. A post that fails is
   * tried again with the next tick (a few times); one whose channel does not exist is recorded as skipped, and so is
   * a call to sign up or to check in that is not true any more (the bot was down until after the start). A post
   * whose id cannot be stored is remembered in memory and stored later, see `postedIds`.
   */
  private async postAnnouncements(
    snapshot: TournamentSnapshot,
    images: ImageFile[] | null = null,
  ): Promise<TournamentSnapshot> {
    const { record, meta } = snapshot;
    const due: AnnouncementKind[] = ['created', 'checkin'];
    const open = signUpOpen(meta, this.clock.now());
    if (open && meta.phase === 'registration') due.pop();
    // Only the last one still says when it starts.
    const postponements = meta.checkin?.postponements ?? 0;
    if (open && postponements > 0) due.push(postponements === 1 ? 'postponed1' : 'postponed2');
    if (meta.phase === 'cancelled') due.push('cancelled');
    const state = this.runState?.tournamentId === record.id ? this.runState.state : null;
    if (meta.phase === 'running' && state) due.push('started');
    if (meta.phase === 'completed' && state) due.push('completed');

    /** From when on a post of this kind can be about this occasion: a tournament can be cancelled (or end) twice. */
    const since = (kind: AnnouncementKind): number => {
      if (kind === 'cancelled') return meta.cancellation?.at ?? record.createdAt;
      if (kind === 'completed') return meta.run?.completion?.at ?? record.createdAt;
      return record.createdAt;
    };

    const posted: Partial<Record<AnnouncementKind, AnnouncementState>> = {};
    const post = async (
      kind: AnnouncementKind,
      key: keyof AnnouncementState,
      channelId: string | null,
      content: () => string,
      extra: { roleId?: string; files?: ImageFile[] | null } = {},
    ): Promise<void> => {
      if (meta.announcements[kind]?.[key] !== undefined) return;
      const channel = channelId ? (this.guild.channels.cache.get(channelId) as TextChannel | undefined) : undefined;
      const postKey = `${record.id}:${kind}:${key}`;
      const note = (value: string | null): void => {
        posted[kind] = { ...posted[kind], [key]: value };
        this.postedIds.set(postKey, value);
      };
      const known = this.postedIds.get(postKey);
      if (known !== undefined) return note(known);
      if (!channel || ((kind === 'created' || kind === 'checkin') && !open)) return note(null);
      // A picture that Discord did not take is left out the next time.
      const files = extra.files && !this.attempts.has(postKey) ? extra.files : null;
      try {
        // The first line says what it is about; what follows (who is signed up) may have changed since.
        const text = content();
        const [line] = text.split('\n');
        const earlier = await this.own.find(channel, (message) => message.content.split('\n')[0] === line, since(kind));
        if (earlier) return note(earlier.id);
        const message = await channel.send({
          content: text,
          allowedMentions: extra.roleId ? { roles: [extra.roleId] } : { parse: [] },
          ...(files ? uploadOf(files) : {}),
        });
        note(message.id);
      } catch (error) {
        console.error(`Could not post the ${kind} announcement of tournament ${record.id} (${key}):`, error);
        const alert = `TOURNAMENT ANNOUNCEMENT NOT POSTED: ${kind} of ${inlineName(record.name, 100)} in <#${channel.id}>`;
        if (errorCode(error) === UNKNOWN_CHANNEL) this.attempts.set(postKey, MAX_ATTEMPTS);
        if (this.giveUp(postKey, alert, error)) note(null);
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
          role ? { roleId: role.id } : {},
        );
      } else if (kind === 'checkin') {
        await post(kind, 'weeklyMessageId', weeklyChannelId, () => checkinAnnouncement(record, meta, 'weekly'));
        await post(kind, 'lfgMessageId', lfgChannelId, () => checkinAnnouncement(record, meta, 'lfg'));
      } else if (kind === 'postponed1' || kind === 'postponed2') {
        await post(kind, 'weeklyMessageId', weeklyChannelId, () => postponedAnnouncement(record, meta, 'weekly'));
        await post(kind, 'lfgMessageId', lfgChannelId, () => postponedAnnouncement(record, meta, 'lfg'));
      } else if (kind === 'started') {
        if (!state) continue;
        const gone = state.noShows
          .filter((noShow) => noShow.kind === 'other' && noShow.note === LEFT_SERVER && noShow.playerId !== undefined)
          .map((noShow) => noShow.playerId as string);
        const dropped = state.noShows
          .filter((noShow) => noShow.kind === 'missedCheckIn' && noShow.playerId !== undefined)
          .map((noShow) => noShow.playerId as string);
        await post(kind, 'weeklyMessageId', weeklyChannelId, () =>
          startedAnnouncement(record, state, dropped, gone, decidedLines(meta)),
        );
      } else if (kind === 'completed') {
        if (!state) continue;
        // No pings anywhere: the players get a DM.
        const text = (): string => completedAnnouncement(record, state, meta.council?.completedBefore === true);
        await post(kind, 'weeklyMessageId', weeklyChannelId, text, { files: images });
        await post(kind, 'resultsMessageId', this.ports.resultsChannel()?.id ?? null, text, { files: images });
        await post(kind, 'lfgMessageId', lfgChannelId, text, { files: images });
      } else {
        await post(kind, 'weeklyMessageId', weeklyChannelId, () => cancelledAnnouncement(record, meta));
        await post(kind, 'lfgMessageId', lfgChannelId, () => cancelledAnnouncement(record, meta));
      }
    }
    if (Object.keys(posted).length === 0) return snapshot;
    const stored = await this.mutate(record.id, (current) => {
      const announcements = { ...current.announcements };
      for (const kind of Object.keys(posted) as AnnouncementKind[]) {
        // What is stored already wins: it was posted.
        announcements[kind] = { ...posted[kind], ...announcements[kind] };
      }
      return { ...current, announcements };
    });
    for (const [kind, state] of Object.entries(posted)) {
      for (const key of Object.keys(state)) this.postedIds.delete(`${record.id}:${kind}:${key}`);
    }
    return stored;
  }

  /** Tells the players whom somebody else's sign-up or withdrawal moved, see NOTICE_SETTLE_MS. */
  private async sendNotices(snapshot: TournamentSnapshot): Promise<void> {
    const { record, meta } = snapshot;
    const now = this.clock.now();
    // Not after the start: "you are enrolled now" would come too late.
    if (!signUpOpen(meta, now)) return;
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
    const texts = new Map<string, string>();
    for (const notice of notices) {
      const enrolment = marked.meta.enrolments[notice.playerId];
      if (!enrolment || enrolment.notified !== notice.status) continue;
      if (notice.status === 'enrolled') {
        texts.set(notice.playerId, TEXT.promotedDm(record.name, meta.startAt));
      } else if (wasEnrolled.has(notice.playerId)) {
        texts.set(notice.playerId, TEXT.demotedDm(record.name, notice.waitlistPosition, view));
      } else {
        texts.set(notice.playerId, TEXT.waitlisted(record.name, notice.waitlistPosition, view));
      }
    }
    this.dmLater([...texts.keys()], (playerId) => texts.get(playerId) as string);
  }

  /** A DM, best effort: closed DMs or a user who is gone are only logged. Never throws. */
  private async dm(userId: string, content: string): Promise<boolean> {
    if (isTestPlayer(userId)) return false;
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
      this.deskId = snapshot.record.id;
      if (appeared) this.stir();
    } else if (this.active?.record.id === snapshot.record.id) {
      this.active = null;
      this.electionsStale = true;
    }
    return snapshot;
  }

  /**
   * What the store has of a tournament; null when it has nothing or cannot be read (which is only logged). `onFailure`:
   * the store failed, so it is worth asking again. Data of a newer bot stays unreadable.
   */
  private async loadQuietly(tournamentId: string, onFailure?: () => void): Promise<TournamentSnapshot | null> {
    try {
      const loaded = await this.store.load(tournamentId);
      return loaded ? { record: loaded.record, meta: parseMeta(loaded.record.meta) } : null;
    } catch (error) {
      console.error(`Could not read tournament ${tournamentId}:`, error);
      if (!(error instanceof MetaVersionError)) onFailure?.();
      return null;
    }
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
      const changed = change(meta, record);
      if (changed === null) return this.remember({ record, meta });
      // Whoever withdrew, was removed or brought back: the teams follow.
      const teamed = settleTeams(changed);
      // A complete team is not torn apart for the last place, so making or leaving one can move other players.
      const settled =
        teamed.premade && (teamed.phase === 'registration' || teamed.phase === 'checkin')
          ? resettle(teamed, capacityRulesOf(withMeta(record, teamed)), this.clock.now())
          : teamed;
      const next = settled.sims ? this.withSimsMoves(settled, withMeta(record, settled)) : settled;
      const stored = toStoredMeta(next);
      const result = await this.store.updateMeta(tournamentId, record.metaVersion, stored, this.clock.now());
      if (result.ok) {
        if (record.status === 'active') this.stir();
        else this.electionsStale = true;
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

  // --- simulated players, see sims.ts ------------------------------------------------------------------------------

  private withSimsMoves(meta: ServiceMeta, record: TournamentRecord): ServiceMeta {
    const settings = settingsOf(record);
    return playAlong(meta, {
      seed: record.config.seed,
      settings: runSettingsOf(settings),
      knownMaps: knownMapsOf(this.gamemode, settings.teamSize),
      rules: capacityRulesOf(record),
      at: this.clock.now(),
    });
  }

  /** The active tournament if it may have simulated players, else why not. Asked again under the lock. */
  private async trialTournament(): Promise<{ record: TournamentRecord } | { refusal: string }> {
    if (!this.testPlayers) return { refusal: SIM_TEXT.off };
    const record = await this.store.findActiveByGamemode(this.gamemode.id);
    if (!record) return { refusal: 'This gamemode has no active tournament.' };
    return isUnrated(record) ? { record } : { refusal: SIM_TEXT.rated(record.name) };
  }

  /** Signs simulated players up for the active tournament. For administrators; the caller checks that. */
  async fillWithSims(input: { count: number; premade: boolean; options: SimsMeta }): Promise<string> {
    try {
      return await this.lock.runExclusive(async () => {
        const found = await this.trialTournament();
        if ('refusal' in found) return found.refusal;
        const { record } = found;
        const { teamSize } = settingsOf(record);
        let refusal: string | null = null;
        let added: string[] = [];
        const snapshot = await this.mutate(record.id, (meta) => {
          refusal = null;
          if (!signUpOpen(meta, this.clock.now())) refusal = SIM_TEXT.closed(record.name);
          else if (simsOf(meta).length + input.count > MAX_SIMS) refusal = SIM_TEXT.tooMany(simsOf(meta).length);
          if (refusal !== null) return null;
          const filled = addSims(meta, { ...input, teamSize }, capacityRulesOf(record), this.clock.now());
          added = filled.added;
          return filled.meta;
        });
        if (refusal !== null) return refusal;
        console.log(`Tournament ${record.id}: ${added.length} simulated players signed up`);
        const view = rosterOf(snapshot.record, snapshot.meta);
        return SIM_TEXT.filled(added, view.enrolled.length, view.capacity.teamCount, view.capacity.canStart);
      });
    } catch (error) {
      console.error(`Could not fill the tournament of ${this.gamemode.id}:`, error);
      return TEXT.notStored;
    } finally {
      this.render();
    }
  }

  /** Makes a simulated player do something else than play along. Without a number: all of them, where that makes sense. */
  async directSim(action: SimAction, number: number | null): Promise<string> {
    if (number === null && (action === 'miss_ready' || action === 'withdraw')) return SIM_TEXT.which;
    try {
      const found = await this.trialTournament();
      if ('refusal' in found) return found.refusal;
      const { record } = found;
      const meta = parseMeta(record.meta);
      const wanted = number === null ? null : testPlayerId(number);
      if (wanted !== null && !simsOf(meta).includes(wanted)) return SIM_TEXT.unknown(number as number);
      if (wanted === null && simsOf(meta).length === 0) return SIM_TEXT.none;
      if (meta.phase === 'running' && (action === 'withdraw' || action === 'remove')) {
        if (wanted === null) return SIM_TEXT.notAll;
        let done = false;
        const answer = await this.withdrawRunning(record.id, wanted, () => (done = true));
        return done ? SIM_TEXT.withdrawn(wanted) : answer === TEXT.notStored ? answer : SIM_TEXT.notPlaying(wanted);
      }
      return await this.lock.runExclusive(() => this.directSimLocked(record.id, action, wanted));
    } catch (error) {
      console.error(`Could not direct a simulated player of ${this.gamemode.id}:`, error);
      return TEXT.notStored;
    } finally {
      this.render();
    }
  }

  private async directSimLocked(tournamentId: string, action: SimAction, wanted: string | null): Promise<string> {
    const loaded = await loadLog(this.store, tournamentId);
    if (!loaded) return TEXT.unknownTournament;
    let answer = TEXT.failed;
    const snapshot = await this.mutate(tournamentId, (meta, record) => {
      if (record.status !== 'active' || !meta.sims || meta.phase === 'completed' || meta.phase === 'cancelled') {
        answer = SIM_TEXT.none;
        return null;
      }
      const who = wanted ?? 'All simulated players';
      switch (action) {
        case 'miss_ready':
          answer = SIM_TEXT.willMiss(who);
          return { ...meta, sims: orderMiss(meta.sims, loaded.state, who) };
        case 'refuse_vote':
        case 'vote_again': {
          const about = wanted === null ? simsOf(meta) : [wanted];
          const others = (meta.sims.refuseVote ?? []).filter((playerId) => !about.includes(playerId));
          answer = action === 'refuse_vote' ? SIM_TEXT.refuses(who) : SIM_TEXT.votesAgain(who);
          return {
            ...meta,
            sims: { ...meta.sims, refuseVote: action === 'refuse_vote' ? [...others, ...about] : others },
          };
        }
        case 'withdraw':
        case 'remove': {
          if (!signUpOpen(meta, this.clock.now())) {
            answer = SIM_TEXT.closed(record.name);
            return null;
          }
          const about = activeSims(meta).filter((playerId) => wanted === null || playerId === wanted);
          if (about.length === 0) {
            answer = SIM_TEXT.notPlaying(who);
            return null;
          }
          answer = SIM_TEXT.withdrawn(who);
          return withdrawSims(meta, about, action === 'withdraw', capacityRulesOf(record), this.clock.now());
        }
      }
    });
    // A game that waits for a vote hears of it at once.
    if (snapshot.meta.phase === 'running') await this.play(snapshot);
    return answer;
  }

  // --- the council's decisions -------------------------------------------------------------------------------------

  /**
   * Copies the settings the log says into the meta, for everything that goes by the record alone. Runs with the
   * decision that changed them, and with the tick should the bot have died in between.
   */
  private async syncSettings(snapshot: TournamentSnapshot, known?: TournamentState): Promise<TournamentSnapshot> {
    const { id, eventCount, config } = snapshot.record;
    if (eventCount === 0) return snapshot;
    if (!known && this.settingsChecked?.tournamentId === id && this.settingsChecked.events === eventCount) {
      return snapshot;
    }
    const state = known ?? (await loadLog(this.store, id))?.state;
    if (!state) return snapshot;
    const wanted = JSON.stringify(state.settings);
    const stored = await this.mutate(id, (meta) =>
      JSON.stringify(meta.settings ?? config.settings ?? {}) === wanted ? null : { ...meta, settings: state.settings },
    );
    this.settingsChecked = { tournamentId: id, events: state.events.length };
    return stored;
  }

  /**
   * A decision made a tournament that was over go on. Its log says so (the cached phase, which is stored together with
   * the decision); this brings the meta and what is remembered of the end in line. Comes before anything else that is
   * done with the tournament, also after a restart in between.
   */
  private async finishReopening(snapshot: TournamentSnapshot): Promise<TournamentSnapshot> {
    const { id, phase, status } = snapshot.record;
    if (phase !== REOPENED || status !== 'active') return snapshot;
    const wasCancelled = snapshot.meta.phase === 'cancelled';
    const state = (await loadLog(this.store, id))?.state;
    if (!state) throw new TournamentGoneError(id);
    const current = await this.mutate(id, (meta) => this.reopenedMeta(meta));
    for (const key of [`final:${id}`, `category:${id}`]) this.attempts.delete(key);
    for (const key of [...this.postedIds.keys()]) {
      if (key.startsWith(`${id}:cancelled:`) || key.startsWith(`${id}:completed:`)) this.postedIds.delete(key);
    }
    this.finalImages = null;
    this.runner.reopen(id, state);
    if (wasCancelled) this.announceGoesOn(current, state);
    const synced = await this.syncCachedPhase(current);
    if (synced.record.phase === REOPENED) throw new Error(`tournament ${id} could not be opened again yet`);
    return synced;
  }

  /** Stored before a decision about a tournament that stays over, see FollowUp. */
  private async noteFollowUp(tournamentId: string, events: number): Promise<void> {
    this.followUpsLeft = true;
    await this.weekly.mutate((data) => {
      const known = data.followUps?.[tournamentId]?.events ?? events;
      return withFollowUp(data, tournamentId, { events: Math.min(known, events) });
    });
  }

  /**
   * What decisions about tournaments that are over leave to do: the stored results (and with them the ratings) follow
   * the log, the corrected ranking is posted, and the council gets its audit post. Repeated until it is done, however
   * often the bot dies in between.
   */
  private async followUp(): Promise<void> {
    if (!this.followUpsLeft) return;
    const { followUps } = await this.weekly.mutate(() => null);
    // One that keeps failing does not keep the others from theirs.
    const steps = new Steps(`Follow-ups of ${this.gamemode.id}`);
    for (const [id, { events }] of Object.entries(followUps ?? {})) {
      await steps.run(id, () => this.followUpOn(id, events));
    }
    this.followUpsLeft = Object.keys((await this.weekly.mutate(() => null)).followUps ?? {}).length > 0;
    steps.throwFailure();
  }

  private async followUpOn(id: string, events: number): Promise<void> {
    const loaded = await loadLog(this.store, id);
    const { record, state } = loaded ?? {};
    // An active one goes on (or is finished) by its own steps.
    if (record && state && record.status !== 'active' && state.events.length !== events) {
      await this.runner.correctResults(id, state);
      if (getPhase(state) === 'completed') {
        await this.postCorrectedRanking({ record, meta: parseMeta(record.meta) }, state);
      }
      if (!this.desk.hasPosted(id, state.events.length)) {
        this.desk.request(id);
        return;
      }
    }
    await this.weekly.mutate((data) => withFollowUp(data, id, null));
  }

  private async postCorrectedRanking(snapshot: TournamentSnapshot, state: TournamentState): Promise<void> {
    const { record, meta } = snapshot;
    const content = completedAnnouncement(record, state, true);
    const channels = { weekly: this.weeklyChannel(meta), results: this.ports.resultsChannel() };
    for (const where of ['weekly', 'results'] as const) {
      const { followUps } = await this.weekly.mutate(() => null);
      const followUp = followUps?.[record.id];
      if (!followUp || followUp.told?.[where]) continue;
      const key = `corrected:${record.id}:${state.events.length}:${where}`;
      if (!this.postedIds.has(key)) {
        try {
          const channel = channels[where];
          const [line] = content.split('\n');
          // The newest one is what everybody reads: if it says the same, it is there.
          const newest = channel && (await this.own.newest(channel, (post) => post.content.split('\n')[0] === line));
          const message =
            newest?.content === content ? newest : await channel?.send({ content, allowedMentions: { parse: [] } });
          this.postedIds.set(key, message?.id ?? null);
        } catch (error) {
          console.error('Could not post the corrected ranking:', error);
          if (!this.giveUp(key, `CORRECTED RANKING NOT POSTED: ${inlineName(record.name, 100)}`, error)) throw error;
        }
      }
      await this.weekly.mutate((data) => {
        const known = data.followUps?.[record.id];
        return known ? withFollowUp(data, record.id, { ...known, told: { ...known.told, [where]: true } }) : null;
      });
    }
  }

  /** The meta of a tournament that was over and goes on; null when it is in that state already. */
  private reopenedMeta(meta: ServiceMeta): ServiceMeta | null {
    const now = this.clock.now();
    if (meta.phase === 'completed') {
      const { completed: _completed, ...announcements } = meta.announcements;
      const { completion: _completion, ...run } = meta.run ?? { startedAt: now, names: {}, announced: {} };
      return {
        ...meta,
        phase: 'running',
        announcements,
        run,
        council: { ...meta.council, completedBefore: true },
      };
    }
    if (meta.phase !== 'cancelled') return null;
    const { cancellation, ...rest } = meta;
    const { cancelled: _cancelled, ...announcements } = meta.announcements;
    if (meta.run) return { ...rest, phase: 'running', announcements };
    const phase = cancellation?.from === 'checkin' ? 'checkin' : 'registration';
    // Nobody could check in meanwhile: there is time for it once more.
    const startAt = Math.max(meta.startAt, now + MIN_NOTICE_MINUTES * 60_000);
    return moveStart({ ...rest, phase, announcements }, { ...startTimesOf(meta), startAt }, now);
  }

  /** See DeskHost.decideInLog. Rejects with a RefusedError when nothing was changed. */
  private async decideInLog(decision: LogDecision): Promise<void> {
    const id = decision.tournamentId;
    await this.lock.runExclusive(async () => {
      const first = await this.store.load(id);
      if (!first) throw new RefusedError(TEXT.unknownTournament);
      let snapshot: TournamentSnapshot = await this.finishReopening({
        record: first.record,
        meta: parseMeta(first.record.meta),
      });
      if (first.record.status === 'active' && snapshot.meta.phase === 'running') {
        // A game that was decided before this counts; the decision must not turn it into something else.
        await this.runner.storeDecided(snapshot);
        if (this.runner.pendingOutcomes() > 0) {
          throw new RefusedError('A result is waiting to be saved (the storage fails). Please try again in a moment.');
        }
      }
      const loaded = await loadLog(this.store, id);
      if (!loaded) throw new RefusedError(TEXT.unknownTournament);
      const before = loaded.state;
      const wasCancelled = before.cancelled !== null;
      const isOver =
        loaded.record.status !== 'active' || snapshot.meta.phase === 'cancelled' || snapshot.meta.phase === 'completed';
      let cache = { status: loaded.record.status, phase: loaded.record.phase };
      let reopened = false;
      let detail = false;
      if (isOver) {
        if (snapshot.meta.phase === 'cancelled' && !wasCancelled) {
          throw new RefusedError('The tournament is being cancelled right now.');
        }
        const preview = applyEvents(before, decision.change(before));
        if (!preview.ok) throw new RefusedError(`That is not possible: ${preview.error.message}.`);
        detail =
          decision.detail === true &&
          loaded.record.status === 'active' &&
          snapshot.meta.phase === 'completed' &&
          rankingLines(preview.state).join() === rankingLines(before).join();
        // What is undone in a cancelled tournament only changes its log.
        if (!preview.state.cancelled && !detail) {
          const other = await this.store.findActiveByGamemode(this.gamemode.id);
          if (!other || other.id === id) reopened = true;
          else if (wasCancelled || getPhase(preview.state) !== 'completed') {
            throw new RefusedError(
              `The tournament would have to go on, but **${inlineName(other.name, 100)}** is active in this gamemode. ` +
                'Two tournaments cannot run at the same time: this can be done when that one is over.',
            );
          }
        }
      }
      // With this phase the log says by itself that the meta has yet to follow, see finishReopening.
      if (reopened) cache = { status: 'active', phase: REOPENED };
      else if (isOver && !detail) await this.noteFollowUp(id, before.events.length);

      let attempted: TournamentEvent[] = [];
      let state: TournamentState;
      try {
        const outcome = await appendToLog(
          this.store,
          id,
          (current) => (attempted = decision.change(current)),
          () => ({ ...cache, updatedAt: this.clock.now() }),
        );
        state = outcome.state;
      } catch (error) {
        if (error instanceof RefusedError) throw error;
        // The events may have arrived although the answer did not.
        const now = attempted.length > 0 ? await loadLog(this.store, id) : null;
        const arrived = now?.events.find((event) => event.id === attempted[0].id);
        if (!now || arrived?.at !== attempted[0].at || arrived.actor !== attempted[0].actor) throw error;
        state = now.state;
      }
      console.log(
        `Tournament ${id}: council decision by ${decision.by}: ${attempted.map((event) => `${event.id} ${event.type}`).join(', ')}`,
      );

      this.tellAboutFinalists(id, before, state);

      if (detail) {
        // The message is finished once more, with the new state.
        this.finalImages = null;
        this.attempts.delete(`final:${id}`);
        await this.runTick();
        return;
      }

      // The decision stands. What follows is repeated by the tick should it fail.
      try {
        await this.followDecision(id, { before, state, by: decision.by, reason: decision.reason, isOver, reopened });
      } catch (error) {
        console.error(`Tournament ${id}: the step after a council decision failed, the tick repeats it:`, error);
      }
    });
  }

  /**
   * A score came in, was corrected or was undone, and other teams are on top of the finished main stage because of it: the
   * council hears it at once. It is one number typed by one player, and it can decide who plays the final.
   */
  private tellAboutFinalists(tournamentId: string, before: TournamentState, after: TournamentState): void {
    const changed = after.cancelled ? null : finalistsByScore(before, after);
    if (!changed) return;
    const names = (ids: readonly string[]): string => ids.map((id) => `**${teamLabel(after, id)}**`).join(' and ');
    const final = after.final && after.encounters[after.final.encounterId];
    const then = final
      ? `The final is paired already and stands: ${names([final.teamA, final.teamB as string])}.`
      : 'The final is paired with them when the time to enter scores is over.';
    const text =
      `⚠️ **A score changes who is on top** of the main stage: ${names(changed.is)} (before: ${names(changed.was)}). ` +
      `${then} If a score is wrong: **Matches & results** → the match → **Set the score**.`;
    this.lock.detached(() => void this.desk.tell(tournamentId, text));
  }

  /** Everything that follows a decision that is in the log (under the lock). */
  private async followDecision(
    id: string,
    done: {
      before: TournamentState;
      state: TournamentState;
      by: string;
      reason: string | undefined;
      isOver: boolean;
      reopened: boolean;
    },
  ): Promise<void> {
    const { before, state } = done;
    const loaded = await this.store.load(id);
    if (!loaded) return;
    let snapshot: TournamentSnapshot = { record: loaded.record, meta: parseMeta(loaded.record.meta) };
    snapshot = await this.finishReopening(snapshot);
    snapshot = await this.syncSettings(snapshot, state);

    if (done.reopened) {
      await this.runTick();
    } else if (done.isOver) {
      // Another tournament is active, or it stays cancelled: only the results (and the ranking) are corrected.
      await this.followUp();
      this.electionsStale = true;
      await this.syncSeats();
    } else if (state.cancelled && !before.cancelled) {
      // A cancellation that had been undone is back.
      snapshot = await this.mutate(id, (meta) =>
        meta.phase === 'cancelled' || meta.phase === 'completed'
          ? null
          : {
              ...meta,
              phase: 'cancelled',
              cancellation: {
                at: this.clock.now(),
                by: done.by,
                reason: plainName(state.cancelled?.reason ?? done.reason ?? '', 300),
                from: meta.phase,
              },
            },
      );
      await this.finishCancellation(snapshot);
      return;
    } else {
      await this.runTick();
    }
    this.tellAboutTeams(snapshot, before, state);
  }

  /** DMs to the players whom a decision put into a team or took out of one, or whose team is out or back. */
  private tellAboutTeams(snapshot: TournamentSnapshot, before: TournamentState, after: TournamentState): void {
    if (after.cancelled || before.teams.length === 0 || getPhase(after) === 'completed') return;
    const { name } = snapshot.record;
    const texts = new Map<string, string>();
    const teamOf = (state: TournamentState, playerId: string) =>
      state.teams.find((team) => team.players.includes(playerId));
    const everybody = (state: TournamentState): string[] => [
      ...state.standby,
      ...state.teams.flatMap((team) => team.players),
    ];
    for (const playerId of new Set([...everybody(before), ...everybody(after)])) {
      const [was, is] = [teamOf(before, playerId), teamOf(after, playerId)];
      if (is && !is.withdrawn && was?.id !== is.id) texts.set(playerId, TEXT.putIntoTeamDm(name, is.name));
      else if (!is && !was && after.standby.includes(playerId) && !before.standby.includes(playerId))
        texts.set(playerId, TEXT.broughtInDm(name, after.standby.indexOf(playerId) + 1));
      else if (!is && !after.standby.includes(playerId)) texts.set(playerId, TEXT.removedByCouncilDm(name));
      else if (!is && was) texts.set(playerId, TEXT.standbyDm(name, after.standby.indexOf(playerId) + 1));
      else if (is && was && isShort(after, is.id) && is.players.length < was.players.length)
        texts.set(playerId, TEXT.teamShortDm(name, is.name));
      else if (is && was && is.withdrawn && !was.withdrawn) texts.set(playerId, TEXT.teamOutByCouncilDm(name, is.name));
      else if (is && was && !is.withdrawn && was.withdrawn) texts.set(playerId, TEXT.teamBackDm(name, is.name));
    }
    this.dmLater([...texts.keys()], (playerId) => texts.get(playerId) as string);
  }

  /** A cancellation was undone: said in the weekly channel, and to the players by DM. Best effort, in the background. */
  private announceGoesOn(snapshot: TournamentSnapshot, state: TournamentState): void {
    const { record, meta } = snapshot;
    const players = meta.run ? participantsOf(state) : activeEnrolments(meta).map((enrolment) => enrolment.playerId);
    const start = meta.run
      ? ''
      : ` It starts ${discordTimeWithRelative(meta.startAt)}.` +
        (meta.phase === 'checkin' ? ' Check-in is open: press **Check in** on the tournament message.' : '');
    this.dmLater(players, TEXT.goesOnDm(record.name, meta.channels.weeklyChannelId) + start);
    this.postLater(
      this.weeklyChannel(meta),
      `▶️ **${inlineName(record.name, 100)} goes on after all**: the council has taken the cancellation back.${start}`,
    );
  }

  /** A post nobody waits for (and no lock); a failure is only logged. */
  private postLater(channel: TextChannel | null, content: string): void {
    this.lock.detached(() => {
      void channel
        ?.send({ content, allowedMentions: { parse: [] } })
        .catch((error) => console.error('Could not post to the weekly channel:', error));
    });
  }

  /** See DeskHost.decideInMeta. Rejects with a RefusedError when nothing was changed. */
  private async decideInMeta(decision: MetaDecision): Promise<void> {
    const id = decision.tournamentId;
    await this.lock.runExclusive(async () => {
      let attempted: ServiceMeta | null = null;
      const last = (meta: ServiceMeta | null) => meta?.council?.actions?.[meta.council.actions.length - 1];
      let snapshot: TournamentSnapshot;
      try {
        snapshot = await this.mutate(id, (meta, record) => {
          if (record.status !== 'active' && !decision.whenOver) {
            throw new RefusedError(TEXT.over(record.name, record.status));
          }
          attempted = decision.change(meta);
          return attempted;
        });
      } catch (error) {
        if (error instanceof RefusedError) throw error;
        // The write may have arrived although its answer did not.
        const stored = await this.loadQuietly(id);
        const [wanted, found] = [last(attempted), last(stored?.meta ?? null)];
        if (!stored || !wanted || found?.id !== wanted.id || found.at !== wanted.at || found.by !== wanted.by) {
          throw error;
        }
        snapshot = this.remember(stored);
      }
      const { record, meta } = snapshot;
      const action = last(meta);
      console.log(`Tournament ${id}: council decision by ${action?.by}: ${action?.id} ${action?.type}`);
      if (action?.after) {
        const open = meta.phase === 'checkin';
        this.postLater(
          this.weeklyChannel(meta),
          `⏰ **${inlineName(record.name, 100)}** now starts ${discordTimeWithRelative(meta.startAt)}. ` +
            (open
              ? `Check-in is open${closing(meta)}: press **Check in** on the tournament message.`
              : action.checkins
                ? `Check-in is closed until ${discordTime(meta.checkinOpensAt, 'f')}: everybody checks in then, also who has already.`
                : `Check-in opens ${discordTime(meta.checkinOpensAt, 'f')}.`),
        );
        this.dmLater(
          activeEnrolments(meta).map((enrolment) => enrolment.playerId),
          open
            ? TEXT.startMovedDm(record.name, meta, meta.channels.weeklyChannelId, '')
            : (playerId) =>
                TEXT.startMovedLaterDm(
                  record.name,
                  meta.startAt,
                  meta.checkinOpensAt,
                  (action.checkins?.[playerId] ?? 0) > 0,
                ),
        );
      } else if (action?.effect?.kind === 'graceSet') {
        this.postLater(
          this.weeklyChannel(meta),
          `⏰ **${inlineName(record.name, 100)}**: check-in closes ${discordTimeWithRelative(closesAt(meta))}. Then the ` +
            `teams are drawn and the first matches start. The start stays ${discordTime(meta.startAt, 't')}.`,
        );
      } else if (action?.effect?.kind === 'sizeSet') {
        this.tellConversion(snapshot, action.effect);
      } else if (action?.effect?.kind === 'teamDissolved') {
        this.dmLater(action.effect.members, PLAYER_TEXT.takenOutDm(action.effect.team, record.name));
      } else if (action?.effect?.kind === 'checkedIn' || action?.effect?.kind === 'checkedOut') {
        const { kind, playerId } = action.effect;
        this.dmLater(
          [playerId],
          kind === 'checkedIn'
            ? TEXT.checkedInByCouncilDm(record.name, meta)
            : TEXT.checkedOutByCouncilDm(record.name, meta, meta.channels.weeklyChannelId),
        );
      } else if (action?.effect?.kind === 'queueLocked') {
        this.dmLater([action.effect.playerId], TEXT.queueLockedDm(record.name));
      } else if (action?.effect?.kind === 'queueReleased') {
        this.dmLater([action.effect.playerId], TEXT.queueReleasedDm(record.name));
      } else if (action?.type === 'removed' && action.playerId) {
        this.dmLater([action.playerId], TEXT.removedByCouncilDm(record.name));
      }
      await this.runTick();
    });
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
          : '') +
        this.weekly.info()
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
      // In the weekly channel the status message is the announcement; the start is only posted there.
      return [
        ...(kind === 'created' ? [] : [`weekly ${show(state?.weeklyMessageId)}`]),
        ...(kind === 'started' ? [] : [`lfg ${show(state?.lfgMessageId)}`]),
        ...(kind === 'completed' ? [`results ${show(state?.resultsMessageId)}`] : []),
      ].join(', ');
    };
    const kinds: Array<[AnnouncementKind, string]> = [
      ['created', 'created'],
      ['checkin', 'check-in'],
      ['postponed1', 'postponed'],
      ['postponed2', 'postponed again'],
      ['started', 'started'],
      ['completed', 'completed'],
      ['cancelled', 'cancelled'],
    ];
    // The end of a tournament is only listed when it has one.
    const relevant = kinds.filter(
      ([kind]) => kind === 'created' || kind === 'checkin' || kind === meta.phase || meta.announcements[kind],
    );
    const withdrawn = Object.values(meta.enrolments).filter((enrolment) => enrolment.status === 'withdrawn').length;
    const removed = Object.values(meta.enrolments).filter((enrolment) => enrolment.status === 'removed').length;
    return [
      `**${plainName(record.name, MAX_NAME_LENGTH)}** · ${record.kind}${record.number !== undefined ? ` #${record.number}` : ''} · ` +
        `${settings.rated ? 'rated' : 'unrated'} · teams of ${settings.teamSize}${modeOf(meta) === 'auto' ? ' (automatic)' : ''}, at least ${plural(settings.minTeams, 'team')}`,
      `id \`${record.id}\` · slug \`${record.slug}\` · gamemode \`${record.gamemodeId}\``,
      `status \`${record.status}\` · phase \`${meta.phase}\` (cached \`${record.phase}\`) · meta v${meta.v}, ` +
        `version ${record.metaVersion} · ${record.eventCount} events`,
      `start: ${local(meta.startAt)}`,
      `check-in opens: ${local(meta.checkinOpensAt)} (${meta.checkinMinutes} min before)`,
      `check-in closes, first matches: ${local(closesAt(meta))} (${graceMinutesOf(meta)} min after the start)`,
      `created: ${discordTimeWithRelative(record.createdAt)} by ${meta.createdBy === 'system' ? 'the bot' : `<@${meta.createdBy}>`}`,
      `players: ${view.enrolled.length} enrolled (${plural(view.capacity.teamCount, 'team')}), ${view.waitlist.length} waiting, ` +
        `${withdrawn} withdrawn, ${removed} removed · can run: ${view.capacity.canStart ? 'yes' : 'no'}`,
      `channels: weekly <#${meta.channels.weeklyChannelId}> · council <#${meta.channels.councilChannelId}> · ` +
        `voice <#${meta.channels.loungeVoiceId}> / <#${meta.channels.councilVoiceId}> · ` +
        `lfg ${meta.channels.lfgChannelId ? `<#${meta.channels.lfgChannelId}>` : 'none'} · ` +
        `match category ${
          matchCategoryIds(meta.channels)
            .map((id) => `\`${id}\``)
            .join(' ') || 'none'
        }`,
      `status message: ${meta.statusMessageId ? `\`${meta.statusMessageId}\`` : 'not posted'}`,
      ...(meta.cancellation
        ? [
            `cancelled: ${local(meta.cancellation.at)}, being finished · reason: ${plainName(meta.cancellation.reason, 200)}`,
          ]
        : []),
      `announcements: ${relevant.map(([kind, label]) => `${label} (${announcement(kind)})`).join(' · ')}`,
    ].join('\n');
  }
}
