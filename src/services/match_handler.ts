import {
  Client,
  Guild,
  CategoryChannel,
  TextChannel,
  VoiceChannel,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ButtonInteraction,
  Message,
  PermissionFlagsBits,
  MessageFlags,
  OverwriteType,
  OverwriteResolvable,
} from 'discord.js';
import {
  IMatch,
  MatchState,
  TeamName,
  getTeamName,
  IMatchResult,
  MatchContext,
  MatchOutcome,
  MatchResultSource,
  IMatchMapSelection,
} from '../types';
import { Match } from '../models/Match';
import { MatchResult } from '../models/MatchResult';
import { PlayerService } from './players';
import { evaluateVotes } from './match_votes';
import { mention } from '../utils/test_players';
import {
  BanState,
  DEFAULT_MAP_SELECTION_CONFIG,
  MapSelectionConfig,
  VoteState,
  applyBan,
  applyBanTimeout,
  banTurn,
  castMapVote,
  createBanState,
  createVoteState,
  decidedByBans,
  drawMapFromVotes,
  everyoneVoted,
  firstBanTeam,
  normalizeMapPool,
  remainingMaps,
  resolveMapSelectionConfig,
  tallyMapVotes,
  trimMapPool,
} from './map_selection';
import { clickTime, randomElement } from '../utils';
import { Mutex } from '../utils/mutex';
import { MessageUpdater, repostIn } from '../utils/message_updater';
import { alertAdmins } from './admin_alerts';
import { postMatchResultToWebhook } from './results_webhook';
import { Clicks } from '../utils/clicks';
import { claimInteraction } from '../utils/interactions';
import {
  inlineMap,
  inlineName,
  inlineReason,
  listed,
  plainName,
  plural,
  safeCut,
  titleName,
  wholeLines,
} from '../utils/text';

/** How a match behaves. The defaults are what the queues use. */
export interface MatchHandlerOptions {
  /** How long the players have to ready up. */
  readyTimeoutMs: number;
  /** How long a started match may run without a result before it is cancelled. */
  voteTimeoutMs: number;
  /** Time between the end of a match (completed or cancelled) and its channels being deleted. */
  closeDelayMs: number;
  /**
   * The channels of a match with a result stay this long, when that is longer than `closeDelayMs`. The players are
   * released after `closeDelayMs` all the same.
   */
  resultStaysMs: number;
  /**
   * How long the end of a completed match waits for onMatchResult (the rating update) to settle. After that the
   * match is reported and closed without it, so that a callback that hangs cannot keep the players in the match.
   */
  onMatchResultTimeoutMs: number;
  /** Whether the players can vote to cancel the match. If not, the button is hidden and the vote is rejected. */
  allowCancelVote: boolean;
  /** Whether a voice channel is created per team. */
  createVoiceChannels: boolean;
  /**
   * What happens when not everyone is ready in time. 'cancel': the match is cancelled (reason 'ready_timeout', with
   * the players who were not ready). 'wait': the match stays in the ready-up, `onStalled` is called once and
   * somebody else decides (forceResult / forceCancel); the players can still ready up.
   */
  onReadyTimeout: 'cancel' | 'wait';
  /**
   * What happens when a started match has no result after `voteTimeoutMs`. 'cancel': the match is cancelled (reason
   * 'vote_timeout'). 'wait': the match stays open, `onStalled` is called once and somebody else decides.
   */
  onVoteTimeout: 'cancel' | 'wait';
  /**
   * Whether a match that was cancelled (ready timeout, vote timeout, cancel vote) is posted to the results channel
   * like a completed one. Off by default: the results channel shows results. A force-cancelled match is never posted.
   */
  postCancelledToResultsChannel: boolean;
  /**
   * How the map is decided, see MapSelectionConfig. With 'ban' or 'vote' the match goes through MAP_SELECTION
   * between the ready-up and the start, selecting from `match.mapPool`; a match that already has a map, or whose
   * pool has a single map, skips it.
   */
  mapSelection: MatchMapSelectionOptions;
}

/** The map selection of one match: the configuration plus what the caller knows about this particular match. */
export interface MatchMapSelectionOptions extends MapSelectionConfig {
  /** For `firstBan: 'lowerRated'`: the team that is rated lower. Without it the first ban is drawn at random. */
  lowerRatedTeam?: 1 | 2 | null;
}

/** What can be passed as MatchHandlerConfig.options: any part of the options, and any part of the map selection. */
export type MatchHandlerOptionOverrides = Partial<Omit<MatchHandlerOptions, 'mapSelection'>> & {
  mapSelection?: Partial<MatchMapSelectionOptions>;
};

export const DEFAULT_MATCH_HANDLER_OPTIONS: Readonly<MatchHandlerOptions> = Object.freeze({
  readyTimeoutMs: 3 * 60 * 1000, // 3 minutes (the queue penalises the players who are not ready by then)
  voteTimeoutMs: 2 * 60 * 60 * 1000, // 2 hours
  closeDelayMs: 10 * 1000,
  resultStaysMs: 0,
  onMatchResultTimeoutMs: 30 * 1000,
  allowCancelVote: true,
  createVoiceChannels: true,
  onReadyTimeout: 'cancel',
  onVoteTimeout: 'cancel',
  postCancelledToResultsChannel: false,
  mapSelection: DEFAULT_MAP_SELECTION_CONFIG,
});

/**
 * The `map` of the MatchResult of a match that got its result (forceResult) before its map was banned or voted:
 * a result always names a map.
 */
export const UNDECIDED_MAP = 'undecided';

/**
 * Why a match ended.
 * - completed: 'votes' (the players voted a winner), 'forced_result' (forceResult was called)
 * - cancelled: 'ready_timeout', 'vote_timeout', 'cancel_vote', 'force_cancel' (forceCancel: admin, shutdown, or the
 *   rollback of a match that could not be set up)
 */
export type MatchEndReason =
  | 'votes'
  | 'forced_result'
  | 'ready_timeout'
  | 'vote_timeout'
  | 'cancel_vote'
  | 'force_cancel';

/** What onMatchEnd is called with. */
export interface MatchEndEvent {
  matchId: string;
  outcome: MatchOutcome;
  reason: MatchEndReason;
  /** Free text given to forceResult / forceCancel, if any. */
  detail?: string;
  /** Completed matches only. */
  winningTeam?: 1 | 2;
  /** Completed matches only: where the result came from. */
  resultSource?: MatchResultSource;
  /** Discord id of who forced the result, when forceResult was told. */
  forcedBy?: string;
  /**
   * Completed matches only: false if the MatchResult could not be stored. The match still counts as completed and
   * `winningTeam` is what was decided, but onMatchResult was NOT called (no rating update) and nothing was sent to
   * the results webhook.
   */
  resultSaved?: boolean;
  /** Only for reason 'ready_timeout': the players who had not readied up, in match order. */
  notReadyPlayers?: string[];
}

/** What onStalled is called with: a timeout ran out in a match that waits instead of cancelling. */
export interface MatchStalledEvent {
  matchId: string;
  kind: 'ready_timeout' | 'vote_timeout';
  /** Only for 'ready_timeout': the players who had not readied up, in match order. */
  notReadyPlayers?: string[];
}

/** A user or a role that is given access to the channels of a match without playing in it. */
export interface MatchExtraAccess {
  id: string;
  type: 'member' | 'role';
  /** Kept out instead, although a role in the list would let them in. */
  denied?: true;
}

/**
 * How a match that is not a plain queue match shows itself. Everything is optional; without it the match is named
 * after its id (`match-<id8>`, "Match <id8> - Red") as every queue match is.
 */
export interface MatchDisplay {
  /** The title of the match embed and how the match is called in the results channel, instead of "Match <id8>". */
  title?: string;
  /** Name of the text channel. */
  textChannelName?: string;
  /** Names of the voice channels of team 1 and team 2. */
  voiceChannelNames?: [string, string];
  /** Names of team 1 (Red) and team 2 (Blue), shown next to the colour. */
  teamNames?: [string, string];
}

/** Everything a MatchHandler needs. Only client, guild, category and match are required. */
export interface MatchHandlerConfig {
  client: Client;
  guild: Guild;
  /** The category the match channels are created in. */
  category: CategoryChannel;
  /** The match to run, with its teams already set. The handler takes ownership of this object. */
  match: IMatch;
  /** Channel that gets a summary of every completed match (and of cancelled ones with postCancelledToResultsChannel). */
  resultsChannel?: TextChannel | null;
  /** Re-queues the players who asked for auto-join after the match is closed. Without it the button is not shown. */
  onPlayersJoinQueue?: ((playerIds: string[], queueId: string) => Promise<boolean>) | null;
  /** Called exactly once, when the match is closed (players released, channels deleted). */
  onMatchClose?: ((matchId: string) => void) | null;
  /**
   * Called with the stored result of a completed match, before the match is closed. Not called for cancelled
   * matches, and not called if the result could not be stored.
   */
  onMatchResult?: ((matchResult: IMatchResult) => Promise<void>) | null;
  /**
   * Called exactly once per match, when it reaches COMPLETED or CANCELLED - whatever the reason (votes, forced
   * result, ready timeout, vote timeout, cancel vote, forceCancel).
   *
   * Order of the callbacks of one match: onMatchResult (completed and stored only) -> onMatchEnd -> onMatchClose
   * -> onPlayersJoinQueue. onMatchEnd comes after the outcome is persisted and announced and, for a completed
   * match, after onMatchResult has settled (or was given up on after `onMatchResultTimeoutMs`); the close (and
   * onMatchClose) follows `closeDelayMs` later, or right away for forceCancel. This order holds whoever asks for
   * the close: a forceCancel that arrives while the end of the match is still being reported waits for onMatchEnd
   * first. The players are still marked as being in this match until onMatchClose.
   *
   * It is not awaited: a returned promise is only watched for a rejection (which is logged), so a slow or hanging
   * callback cannot delay the close.
   */
  onMatchEnd?: ((event: MatchEndEvent) => void | Promise<void>) | null;
  /**
   * Called (at most once per kind) when a timeout runs out in a match whose option says 'wait', see
   * MatchHandlerOptions.onReadyTimeout / onVoteTimeout. Not awaited; what it throws is logged.
   */
  onStalled?: ((event: MatchStalledEvent) => void | Promise<void>) | null;
  /** See MatchDisplay. */
  display?: MatchDisplay;
  /**
   * Users and roles that are not players of the match but see its text channel and may join both voice channels
   * (the tournament council). Can be changed while the match runs, see setExtraAccess.
   */
  extraAccess?: readonly MatchExtraAccess[];
  /**
   * false: the result does not count for the ratings (an unrated tournament). It is stored with `rated: false`,
   * which everything that reads results for ratings honours. Absent/true: an ordinary rated result, stored exactly
   * as it always was.
   */
  rated?: boolean;
  /**
   * true: somebody else decides whether the result counts (the tournament: its log may have moved on). The result is
   * then stored as `acceptance: 'pending'` and not rated, and neither onMatchResult nor the results webhook hear of
   * it from here: whoever settles it does that. So a result that is refused was never rated, whenever the bot dies.
   */
  resultNeedsAcceptance?: boolean;
  /** The database did not take the result of the match: whoever has to accept it saves it when they do. */
  onResultNotStored?: (result: { save(): Promise<unknown> }) => void;
  /** false: no "Match Found" DM to the players (the tournament sends its own). */
  notifyPlayers?: boolean;
  /**
   * Voice channels of an earlier match to go on with instead of creating new ones, for team 1 and team 2 (the next
   * game of a best-of: whoever sits in them stays). They get the permissions of this match. A channel that does not
   * exist any more is created as usual.
   */
  voiceChannelIds?: readonly [string, string];
  /**
   * Called when the match closes, right before its voice channels are deleted, so that whoever is in them can be moved
   * away first. 'keep' leaves the channels alone: they belong to the caller from then on. Waited for, but not longer
   * than VOICE_CLOSE_TIMEOUT_MS; when it fails or takes too long the channels are deleted.
   */
  onVoiceClosing?: ((channelIds: [string | null, string | null]) => Promise<'delete' | 'keep'>) | null;
  /** Simulated players without an account who play along (a trial tournament); default none. See StandIn. */
  standIns?: readonly StandIn[];
  /** Overrides for DEFAULT_MATCH_HANDLER_OPTIONS. */
  options?: MatchHandlerOptionOverrides;
}

/**
 * A simulated player in a match with real ones. `match.players` and the teams hold the real players only, so whatever
 * goes by those (permissions, DMs, results, ratings, exports) never meets one. A stand-in is named in the embeds and
 * counts for the ready-up and the majority: ready from the start (or not at all), and voting like the real players.
 */
export interface StandIn {
  id: string;
  team: 1 | 2;
  /** false: never ready, so the match runs into its ready timeout. */
  ready: boolean;
  /** false: does not vote. */
  votes: boolean;
}

/** A channel name within Discord's 100 UTF-16 units, never cut in the middle of a character. */
function cutChannelName(name: string): string {
  let result = '';
  for (const character of name) {
    if (result.length + character.length > 100) break;
    result += character;
  }
  return result;
}

/** The waits between the attempts to post the message with the Ready button; after the last one the setup fails. */
const FIRST_MESSAGE_RETRY_MS = [1000, 3000];

/** Discord's error code for a channel that does not exist any more. */
const UNKNOWN_CHANNEL = 10003;

/** How long the close of a match waits for `onVoiceClosing`. */
export const VOICE_CLOSE_TIMEOUT_MS = 15 * 1000;

/** setTimeout fires immediately for delays beyond a signed 32 bit integer. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function resolveOptions(overrides: MatchHandlerOptionOverrides = {}): MatchHandlerOptions {
  // Explicit `undefined` values must not shadow the defaults.
  const { mapSelection, ...given } = Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined),
  ) as MatchHandlerOptionOverrides;
  // The map selection is validated and completed where every map selection configuration is.
  const { lowerRatedTeam, ...selection } = mapSelection ?? {};
  const options: MatchHandlerOptions = {
    ...DEFAULT_MATCH_HANDLER_OPTIONS,
    ...given,
    mapSelection: {
      ...resolveMapSelectionConfig(selection),
      ...(lowerRatedTeam === 1 || lowerRatedTeam === 2 ? { lowerRatedTeam } : {}),
    },
  };

  for (const key of [
    'readyTimeoutMs',
    'voteTimeoutMs',
    'closeDelayMs',
    'resultStaysMs',
    'onMatchResultTimeoutMs',
  ] as const) {
    const value = options[key];
    const min = key === 'closeDelayMs' || key === 'resultStaysMs' ? 0 : 1;
    if (!Number.isFinite(value) || value < min || value > MAX_TIMER_MS) {
      throw new Error(`MatchHandler option ${key} must be between ${min} and ${MAX_TIMER_MS} ms, got ${value}`);
    }
  }
  for (const key of ['onReadyTimeout', 'onVoteTimeout'] as const) {
    if (options[key] !== 'cancel' && options[key] !== 'wait') {
      throw new Error(`MatchHandler option ${key}: unsupported value ${options[key]}`);
    }
  }
  return options;
}

/** Discord rejects a message with an embed field value that is empty or longer than this. */
const EMBED_FIELD_VALUE_LIMIT = 1024;
/** Shown for a team without players (the one-player test queue has one), as a field value must not be empty. */
const EMPTY_TEAM_PLACEHOLDER = '—';

/** Makes lines fit into an embed field: whole lines only, and how many more there are. */
function fitFieldValue(lines: readonly string[]): string {
  return wholeLines(lines, EMBED_FIELD_VALUE_LIMIT, (left) => `… +${left} more`);
}

/** The players of a team as an embed field value, one mention per line: never empty, never too long. */
function formatPlayerList(playerIds: readonly string[]): string {
  if (playerIds.length === 0) return EMPTY_TEAM_PLACEHOLDER;
  return fitFieldValue(playerIds.map(mention));
}

/** Discord rejects a button whose label is longer than this. */
const BUTTON_LABEL_LIMIT = 80;
/** Discord allows this many buttons in one row. */
const BUTTONS_PER_ROW = 5;

function fitButtonLabel(label: string): string {
  return safeCut(label, BUTTON_LABEL_LIMIT);
}

/** How Discord is asked to show a point in time (ms) as "in 20 seconds". */
function relativeTimestamp(at: number): string {
  return `<t:${Math.ceil(at / 1000)}:R>`;
}

function durationText(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return plural(seconds, 'second');
}

/** Discord rejects a message whose content is longer than this. */
const MESSAGE_CONTENT_LIMIT = 2000;

/**
 * The line above the match embed that mentions (and so pings) the players. A lobby whose mentions do not all fit
 * into one message (about 85 players and up) gets as many mentions as fit, followed by how many players are left
 * out; those still get their DM and see the channel. A mention is never cut in half.
 */
export function matchFoundContent(playerIds: string[]): string {
  const prefix = 'Match found!';
  const full = [prefix, ...playerIds.map((id) => `<@${id}>`)].join(' ');
  if (full.length <= MESSAGE_CONTENT_LIMIT) return full;

  const suffix = (left: number) => ` and ${plural(left, 'more player')}`;
  let content = prefix;
  let mentioned = 0;
  for (const id of playerIds) {
    const next = `${content} <@${id}>`;
    // Leaving one more player out can only make the suffix longer by the digits of the count: reserve for the worst.
    if (next.length + suffix(playerIds.length).length > MESSAGE_CONTENT_LIMIT) break;
    content = next;
    mentioned++;
  }
  return content + suffix(playerIds.length - mentioned);
}

/** A click on a button of the match: when it was made, and what to call as soon as its effect is decided. */
interface Click {
  at: number;
  decided: () => void;
}

export class MatchHandler {
  private client: Client;
  private guild: Guild;
  private category: CategoryChannel;
  private match: IMatch;
  private channel: TextChannel | null = null;
  private resultsChannel: TextChannel | null = null;
  private voiceChannel1: VoiceChannel | null = null;
  private voiceChannel2: VoiceChannel | null = null;
  private matchMessage: Message | null = null;
  private messageUpdater: MessageUpdater | null = null;
  private playerService: PlayerService;
  private readyTimeout: NodeJS.Timeout | null = null;
  private voteTimeout: NodeJS.Timeout | null = null;
  /** The ban turn or the vote window of the map selection that is running. */
  private mapTimeout: NodeJS.Timeout | null = null;
  /** When `mapTimeout` fires (ms), for the players to see. */
  private mapDeadline: number | null = null;
  /** The clicks on the buttons of this match that are not dealt with yet; a timeout waits for those made before it. */
  private readonly clicks = new Clicks();
  /** A click made after this is too late, whatever the state is by the time it is its turn. */
  private readyDeadline = Infinity;
  private voteDeadline = Infinity;
  /** Counts the arming of `mapTimeout`: a timer callback that is not the latest one does nothing. */
  private mapTimerToken = 0;
  /** The state of the map selection (see map_selection.ts) once the phase has started; null before and without. */
  private mapState: BanState | VoteState | null = null;
  private closeTimeout: NodeJS.Timeout | null = null;
  /** Releases the players of a match whose channels stay longer. */
  private releaseTimeout: NodeJS.Timeout | null = null;
  /** When the close is scheduled for, while `closeTimeout` is set. */
  private closesAt = 0;
  /** The earliest it can be, see closeSoon. */
  private closeFrom = 0;
  /**
   * The end-of-match reporting (outcome persisted and announced, result saved, onMatchResult, results channel,
   * onMatchEnd), set in the same tick in which the match becomes COMPLETED or CANCELLED. It never rejects. The
   * close waits for it, so that nothing is closed while the result is still being written.
   */
  private endPromise: Promise<void> | null = null;
  /** Set as soon as the close is asked for, so that the match is closed exactly once. */
  private closePromise: Promise<void> | null = null;
  private queueAutojoin: Set<string> = new Set();
  private onPlayersJoinQueue: ((playerIds: string[], queueId: string) => Promise<boolean>) | null = null;
  private onMatchClose: ((matchId: string) => void) | null = null;
  private onMatchResult: ((matchResult: IMatchResult) => Promise<void>) | null = null;
  private onMatchEnd: ((event: MatchEndEvent) => void | Promise<void>) | null = null;
  private onStalled: ((event: MatchStalledEvent) => void | Promise<void>) | null = null;
  private readonly display: MatchDisplay;
  /** The extra access every channel of the match has (see setExtraAccess for one that could not be updated). */
  private extraAccess: MatchExtraAccess[];
  /** The access each channel was last given, as a key; a channel that is missing here has `extraAccess`. */
  private readonly channelAccess = new Map<'text' | 'voice1' | 'voice2', string>();
  private readonly rated: boolean;
  private readonly resultNeedsAcceptance: boolean;
  private readonly onResultNotStored: MatchHandlerConfig['onResultNotStored'];
  private readonly notifyPlayers: boolean;
  private readonly voiceChannelIds: readonly [string, string] | null;
  private readonly onVoiceClosing: MatchHandlerConfig['onVoiceClosing'];
  /** Players who left while the match goes on, see retirePlayer. */
  private readonly retired = new Set<string>();
  private readonly standIns: StandIn[];
  private endReported = false;
  /** Whether the message with the result (and the reason) got into the match channel. */
  private resultAnnounced = false;
  /** Why an administrator cancelled the match, for the players to read: their channel is gone by then. */
  private cancelReason: string | null = null;
  /** The players who were told `cancelReason` by DM. */
  private toldReason = 0;
  private interactionListener: ((interaction: any) => Promise<void>) | null = null;
  private playerNotificationMessages: Map<string, Message> = new Map();

  private readonly options: MatchHandlerOptions;

  constructor(config: MatchHandlerConfig) {
    this.options = resolveOptions(config.options);
    this.client = config.client;
    this.guild = config.guild;
    this.category = config.category;
    this.match = config.match;
    this.match.startedAt = null; // Initialize as null
    this.prepareMapSelection();
    this.resultsChannel = config.resultsChannel || null;
    this.playerService = PlayerService.getInstance();
    this.onPlayersJoinQueue = config.onPlayersJoinQueue || null;
    this.onMatchClose = config.onMatchClose || null;
    this.onMatchResult = config.onMatchResult || null;
    this.onMatchEnd = config.onMatchEnd || null;
    this.onStalled = config.onStalled || null;
    this.display = config.display ?? {};
    this.extraAccess = this.cleanExtraAccess(config.extraAccess ?? []);
    this.rated = config.rated !== false;
    this.resultNeedsAcceptance = config.resultNeedsAcceptance === true;
    this.onResultNotStored = config.onResultNotStored;
    this.notifyPlayers = config.notifyPlayers !== false;
    this.voiceChannelIds = config.voiceChannelIds ?? null;
    this.onVoiceClosing = config.onVoiceClosing ?? null;
    this.standIns = (config.standIns ?? []).map((standIn) => ({ ...standIn }));
  }

  /** Who plays in a team, with the stand-ins. */
  private lineup(team: 1 | 2): string[] {
    const real = team === 1 ? this.match.teams.team1 : this.match.teams.team2;
    return [...real, ...this.standIns.filter((standIn) => standIn.team === team).map(({ id }) => id)];
  }

  private playerCount(): number {
    return this.match.players.length + this.standIns.length;
  }

  private notReady(): string[] {
    return [
      ...this.match.players.filter((id) => !this.match.readyPlayers.includes(id)),
      ...this.standIns.filter(({ ready }) => !ready).map(({ id }) => id),
    ];
  }

  /** The votes that count: those of the players, and the stand-ins on the side that leads among them. */
  private countedVotes(): IMatch['votes'] {
    const { team1, team2, cancel } = this.match.votes;
    const voting = this.standIns.filter(({ id, votes }) => votes && !this.retired.has(id)).map(({ id }) => id);
    if (voting.length === 0 || team1.length === team2.length) return this.match.votes;
    return team1.length > team2.length
      ? { team1: [...team1, ...voting], team2, cancel }
      : { team1, team2: [...team2, ...voting], cancel };
  }

  /** The stand-ins and the votes that count, for who shows the match elsewhere. */
  getStandIns(): { players: string[]; votes: IMatch['votes'] } {
    return { players: this.standIns.map(({ id }) => id), votes: this.countedVotes() };
  }

  /** Lets a stand-in vote or not. Resolves when what follows from it (the end of the match, even) is reported. */
  async setStandInVotes(playerId: string, votes: boolean): Promise<void> {
    const standIn = this.standIns.find(({ id }) => id === playerId);
    if (!standIn || standIn.votes === votes) return;
    standIn.votes = votes;
    await (this.applyVotes() ?? this.updateMatchMessage());
  }

  private isTournamentMatch(): boolean {
    return this.match.tournamentId != null || this.match.encounterId != null;
  }

  /** Who can force a result: the council in a tournament, administrators everywhere else. */
  private decidedBy(): string {
    return this.isTournamentMatch() ? 'the tournament council' : 'an administrator';
  }

  /** "Red", or "Red (<team name>)": the winner in an announcement. */
  private winnerText(team: 1 | 2): string {
    const name = this.display.teamNames?.[team - 1];
    return name ? `${getTeamName(team)} (${inlineName(name, 60)})` : getTeamName(team);
  }

  /** "Match <id8>", or the title the match was given (a tournament game). */
  private matchTitle(): string {
    const { title } = this.display;
    return title ? safeCut(titleName(title, 200), 256) : `Match ${this.match.id.slice(0, 8)}`;
  }

  /** "Red", or "Red · <team name>" for a match whose teams have names. */
  private teamLabel(team: 1 | 2): string {
    const name = this.display.teamNames?.[team - 1];
    return name ? safeCut(`${getTeamName(team)} · ${titleName(name)}`, 256) : getTeamName(team);
  }

  private textOverwrites(extraAccess: readonly MatchExtraAccess[] = this.extraAccess): OverwriteResolvable[] {
    return [
      {
        id: this.guild.roles.everyone.id,
        type: OverwriteType.Role,
        deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
      },
      {
        id: this.client.user!.id,
        type: OverwriteType.Member,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels],
      },
      ...this.match.players.map((playerId) => ({
        id: playerId,
        type: OverwriteType.Member as const,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
      })),
      ...extraAccess.map((extra) => ({
        id: extra.id,
        type: extra.type === 'role' ? (OverwriteType.Role as const) : (OverwriteType.Member as const),
        ...(extra.denied
          ? { deny: [PermissionFlagsBits.ViewChannel] }
          : { allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] }),
      })),
    ];
  }

  private voiceOverwrites(
    team: string[],
    extraAccess: readonly MatchExtraAccess[] = this.extraAccess,
  ): OverwriteResolvable[] {
    return [
      {
        id: this.guild.roles.everyone.id,
        type: OverwriteType.Role,
        deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
      },
      {
        id: this.client.user!.id,
        type: OverwriteType.Member,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels],
      },
      ...team.map((playerId) => ({
        id: playerId,
        type: OverwriteType.Member as const,
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
      })),
      ...extraAccess
        .filter((extra) => !team.includes(extra.id))
        .map((extra) => ({
          id: extra.id,
          type: extra.type === 'role' ? (OverwriteType.Role as const) : (OverwriteType.Member as const),
          ...(extra.denied
            ? { deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] }
            : { allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] }),
        })),
    ];
  }

  /** Without duplicates, the players themselves (they have their access anyway), @everyone and the bot. */
  private cleanExtraAccess(extra: readonly MatchExtraAccess[]): MatchExtraAccess[] {
    const seen = new Set<string>([...this.match.players, this.guild.roles.everyone.id, this.client.user?.id ?? '']);
    const cleaned: MatchExtraAccess[] = [];
    for (const entry of extra) {
      if (!entry || typeof entry.id !== 'string' || seen.has(entry.id)) continue;
      seen.add(entry.id);
      cleaned.push({
        id: entry.id,
        type: entry.type === 'role' ? 'role' : 'member',
        ...(entry.denied ? { denied: true } : {}),
      });
    }
    return cleaned;
  }

  /** Who sees the match without playing in it, see MatchHandlerConfig.extraAccess. */
  getExtraAccess(): MatchExtraAccess[] {
    return this.extraAccess.map((entry) => ({ ...entry }));
  }

  /**
   * Replaces the extra access (see MatchHandlerConfig.extraAccess) and gives the channels of the match the matching
   * permissions: who is new gets access, who is no longer listed loses it. Does nothing for a channel that has this
   * list already, or once the match is being closed. Returns whether anything was changed.
   *
   * A channel that cannot be updated is logged and keeps counting as not updated: the next call with the same list
   * tries it again, and getExtraAccess goes on returning the old list until every channel has the new one.
   */
  async setExtraAccess(extra: readonly MatchExtraAccess[]): Promise<boolean> {
    if (this.closePromise || this.match.state === MatchState.CLOSED) return false;
    const next = this.cleanExtraAccess(extra);
    const keyOf = (list: MatchExtraAccess[]): string =>
      list
        .map((entry) => `${entry.type}:${entry.id}${entry.denied ? ':denied' : ''}`)
        .sort()
        .join('|');
    const wanted = keyOf(next);
    const current = keyOf(this.extraAccess);
    const targets = [
      ['text', this.channel, () => this.textOverwrites(next)],
      ['voice1', this.voiceChannel1, () => this.voiceOverwrites(this.match.teams.team1, next)],
      ['voice2', this.voiceChannel2, () => this.voiceOverwrites(this.match.teams.team2, next)],
    ] as const;
    let changed = false;
    let complete = true;
    for (const [name, channel, overwrites] of targets) {
      if (!channel || (this.channelAccess.get(name) ?? current) === wanted) continue;
      try {
        await channel.permissionOverwrites.set(overwrites());
        this.channelAccess.set(name, wanted);
        changed = true;
      } catch (error) {
        complete = false;
        // What the channel has now is unknown when only the answer got lost: whatever is asked next is written.
        this.channelAccess.set(name, 'unknown');
        console.error(`Error updating who sees the channels of match ${this.match.id}, it is tried again:`, error);
      }
    }
    if (complete) {
      this.extraAccess = next;
      this.channelAccess.clear();
    }
    return changed;
  }

  /**
   * Settles, before anything is stored or shown, how this match gets its map:
   * - it has one already (the caller picked it): nothing to do, whatever the options say;
   * - 'random', or a pool of a single map: the map is picked here and now;
   * - 'ban' / 'vote': `match.mapPool` (cut down to `poolSize`) is what the players select from after the ready-up.
   */
  private prepareMapSelection(): void {
    if (this.match.map) {
      this.match.mapSelection = undefined;
      return;
    }
    this.match.map = null;

    const selection = this.options.mapSelection;
    const fullPool = normalizeMapPool(this.match.mapPool ?? []);
    if (fullPool.length === 0) {
      throw new Error(`Match ${this.match.id} has neither a map nor a map pool to select one from`);
    }
    if (selection.mode === 'random') {
      this.match.map = randomElement(fullPool);
      this.match.mapSelection = undefined;
      return;
    }
    // The caller may have trimmed the pool already (the queue does, preferring maps that were not played recently).
    const pool = trimMapPool(fullPool, selection.poolSize, [], Math.random);
    if (pool.length === 1) {
      this.match.map = pool[0];
      this.match.mapSelection = undefined;
      return;
    }
    this.match.mapPool = pool;
    this.match.mapSelection = { mode: selection.mode, bans: [], votes: [] };
  }

  /** Whether the map of this match is still to be banned or voted. */
  private needsMapSelection(): boolean {
    return !this.match.map && this.match.mapSelection != null && (this.match.mapPool?.length ?? 0) > 1;
  }

  /**
   * The map selection as it is stored on the Match, with only the fields that are set: a match whose map was picked
   * at random is stored without them, exactly as before the map selection existed.
   */
  private mapSelectionFields(): { mapPool?: string[]; mapSelection?: IMatchMapSelection } {
    if (!this.match.mapSelection) return {};
    return { mapPool: this.match.mapPool ?? [], mapSelection: this.match.mapSelection };
  }

  async initialize(): Promise<void> {
    await this.saveMatch();
    await this.createMatchChannel();
    if (this.options.createVoiceChannels) {
      await this.createVoiceChannels();
    }
    this.setupInteractionHandlers();
    this.match.state = MatchState.CREATED;
    await this.updateMatch();
    await this.startReadyPhase();
    // Last: nobody is told about a match that could still fail to be set up.
    if (this.notifyPlayers) await this.notifyPlayersOfMatchChannel();
  }

  private async saveMatch(): Promise<void> {
    try {
      const matchDoc = new Match({
        matchId: this.match.id,
        queueId: this.match.queueId,
        gamemodeId: this.match.gamemodeId,
        players: this.match.players,
        teams: this.match.teams,
        map: this.match.map,
        state: this.match.state,
        discordChannelId: this.match.discordChannelId,
        discordVoiceChannel1Id: this.match.discordVoiceChannel1Id,
        discordVoiceChannel2Id: this.match.discordVoiceChannel2Id,
        readyPlayers: this.match.readyPlayers,
        votes: this.match.votes,
        startedAt: this.match.startedAt,
        outcome: this.match.outcome ?? null,
        winningTeam: this.match.winningTeam ?? null,
        resultSource: this.match.resultSource ?? null,
        ...this.matchContext(),
        ...this.mapSelectionFields(),
      });
      await matchDoc.save();
    } catch (error) {
      console.error('Error saving match:', error);
      throw error;
    }
  }

  private async updateMatch(): Promise<void> {
    try {
      await Match.updateOne(
        { matchId: this.match.id },
        {
          queueId: this.match.queueId,
          gamemodeId: this.match.gamemodeId,
          players: this.match.players,
          teams: this.match.teams,
          map: this.match.map,
          state: this.match.state,
          discordChannelId: this.match.discordChannelId,
          discordVoiceChannel1Id: this.match.discordVoiceChannel1Id,
          discordVoiceChannel2Id: this.match.discordVoiceChannel2Id,
          readyPlayers: this.match.readyPlayers,
          votes: this.match.votes,
          startedAt: this.match.startedAt,
          outcome: this.match.outcome ?? null,
          winningTeam: this.match.winningTeam ?? null,
          resultSource: this.match.resultSource ?? null,
          ...this.matchContext(),
          ...this.mapSelectionFields(),
        },
      );
    } catch (error) {
      console.error('Error updating match:', error);
    }
  }

  /**
   * The tournament context of the match, with only the fields that are set: a queue match has none, and must be
   * stored, and its result stored and sent to the webhook, without them.
   */
  private matchContext(): MatchContext {
    const { tournamentId, encounterId, gameNumber } = this.match;
    return {
      ...(tournamentId != null ? { tournamentId } : {}),
      ...(encounterId != null ? { encounterId } : {}),
      ...(gameNumber != null ? { gameNumber } : {}),
    };
  }

  private async createMatchChannel(): Promise<void> {
    try {
      const channelName = this.display.textChannelName ?? `match-${this.match.id.slice(0, 8)}`;

      this.channel = await this.guild.channels.create({
        name: channelName,
        type: ChannelType.GuildText,
        parent: this.category,
        permissionOverwrites: this.textOverwrites(),
      });

      this.match.discordChannelId = this.channel.id;
      console.log(`Created match channel: ${channelName}`);
    } catch (error) {
      console.error('Error creating match channel:', error);
      throw error;
    }
  }

  private async createVoiceChannels(): Promise<void> {
    try {
      const baseChannelName = `Match ${this.match.id.slice(0, 8)}`;
      const names = this.display.voiceChannelNames ?? [
        `${baseChannelName} - ${TeamName.TEAM1}`,
        `${baseChannelName} - ${TeamName.TEAM2}`,
      ];

      this.voiceChannel1 =
        (await this.takeOverVoiceChannel(0, this.match.teams.team1)) ??
        (await this.guild.channels.create({
          name: cutChannelName(names[0]),
          type: ChannelType.GuildVoice,
          parent: this.category,
          permissionOverwrites: this.voiceOverwrites(this.match.teams.team1),
        }));
      this.match.discordVoiceChannel1Id = this.voiceChannel1.id;

      this.voiceChannel2 =
        (await this.takeOverVoiceChannel(1, this.match.teams.team2)) ??
        (await this.guild.channels.create({
          name: cutChannelName(names[1]),
          type: ChannelType.GuildVoice,
          parent: this.category,
          permissionOverwrites: this.voiceOverwrites(this.match.teams.team2),
        }));
      this.match.discordVoiceChannel2Id = this.voiceChannel2.id;

      console.log(`Created voice channels for match ${this.match.id}`);
    } catch (error) {
      console.error('Error creating voice channels:', error);
      throw error;
    }
  }

  /** The voice channel of an earlier match (see MatchHandlerConfig.voiceChannelIds), made this team's; else null. */
  private async takeOverVoiceChannel(index: 0 | 1, team: string[]): Promise<VoiceChannel | null> {
    const id = this.voiceChannelIds?.[index];
    const channel = id ? this.guild.channels.cache.get(id) : undefined;
    if (!channel || channel.type !== ChannelType.GuildVoice) return null;
    try {
      await channel.permissionOverwrites.set(this.voiceOverwrites(team));
      return channel;
    } catch (error) {
      console.error(`Could not take over voice channel ${id} for match ${this.match.id}, creating a new one:`, error);
      return null;
    }
  }

  /** Asks whoever looks after the voice channels what becomes of them, see MatchHandlerConfig.onVoiceClosing. */
  private async voiceClosing(): Promise<'delete' | 'keep'> {
    if (!this.onVoiceClosing || (!this.voiceChannel1 && !this.voiceChannel2)) return 'delete';
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.onVoiceClosing([this.voiceChannel1?.id ?? null, this.voiceChannel2?.id ?? null]),
        new Promise<'delete'>((resolve) => {
          timer = setTimeout(() => resolve('delete'), VOICE_CLOSE_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      console.error(`Error before deleting the voice channels of match ${this.match.id}:`, error);
      return 'delete';
    } finally {
      clearTimeout(timer);
    }
  }

  private createMatchEmbed(): EmbedBuilder {
    const embed = new EmbedBuilder()
      .setTitle(this.matchTitle())
      .setDescription(this.mapDescription())
      .setColor(0x0099ff)
      .setTimestamp();

    if (this.match.state === MatchState.MAP_SELECTION) {
      embed.addFields(
        { name: this.teamLabel(1), value: formatPlayerList(this.lineup(1)), inline: true },
        { name: this.teamLabel(2), value: formatPlayerList(this.lineup(2)), inline: true },
        this.mapSelectionField(),
      );
    } else if (this.match.state === MatchState.READY_UP) {
      const notReadyPlayers = this.notReady();
      const playerCount = this.playerCount();
      const readyStatusValue =
        notReadyPlayers.length === 0
          ? `✅ All players ready! (${playerCount}/${playerCount})`
          : fitFieldValue([
              `${playerCount - notReadyPlayers.length}/${playerCount}`,
              '',
              '**Waiting for:**',
              ...notReadyPlayers.map(mention),
            ]);

      embed.addFields(
        { name: this.teamLabel(1), value: formatPlayerList(this.lineup(1)), inline: true },
        { name: this.teamLabel(2), value: formatPlayerList(this.lineup(2)), inline: true },
        {
          name: 'Ready Status',
          value: readyStatusValue,
          inline: true,
        },
      );
    } else if (this.match.state === MatchState.IN_PROGRESS) {
      const votes = this.countedVotes();
      const team1Votes = votes.team1.length;
      const team2Votes = votes.team2.length;
      const cancelVotes = votes.cancel.length;

      embed.addFields(
        { name: this.teamLabel(1), value: formatPlayerList(this.lineup(1)), inline: true },
        { name: this.teamLabel(2), value: formatPlayerList(this.lineup(2)), inline: true },
        {
          name: 'Votes',
          value:
            `${TeamName.TEAM1}: ${team1Votes}\n${TeamName.TEAM2}: ${team2Votes}` +
            (this.options.allowCancelVote ? `\nCancel: ${cancelVotes}` : ''),
          inline: true,
        },
      );
    } else if (this.match.state === MatchState.COMPLETED) {
      const votes = this.countedVotes();
      const team1Votes = votes.team1.length;
      const team2Votes = votes.team2.length;
      // The stored winner counts; the vote counts are only a fallback and say nothing about a forced result.
      const winningTeam = this.match.winningTeam ?? (team1Votes > team2Votes ? 1 : 2);
      const resultDetails =
        this.match.resultSource === 'forced'
          ? `Result set by ${this.decidedBy()}.`
          : `Final Votes:\n${TeamName.TEAM1}: ${team1Votes}\n${TeamName.TEAM2}: ${team2Votes}`;

      embed.setColor(0xffd700).addFields(
        { name: this.teamLabel(1), value: formatPlayerList(this.lineup(1)), inline: true },
        { name: this.teamLabel(2), value: formatPlayerList(this.lineup(2)), inline: true },
        {
          name: '🏆 Result',
          value: `**${getTeamName(winningTeam)} Wins!**\n\n${resultDetails}`,
          inline: true,
        },
      );
    } else if (this.match.state === MatchState.CANCELLED) {
      embed
        .setColor(0xff0000)
        .addFields(
          { name: this.teamLabel(1), value: formatPlayerList(this.lineup(1)), inline: true },
          { name: this.teamLabel(2), value: formatPlayerList(this.lineup(2)), inline: true },
          { name: '❌ Status', value: '**Match Cancelled**\n\nVoting is no longer available.', inline: true },
        );
    }

    return embed;
  }

  /** The first line(s) of the match embed: the map, or how it will be decided, and what was banned or voted. */
  private mapDescription(): string {
    const selection = this.match.mapSelection;
    if (this.match.map) {
      const decided = `Map: **${inlineMap(this.match.map)}**`;
      if (!selection) return decided;
      const summary = this.mapSelectionSummary();
      return summary ? `${decided}\n${summary}` : decided;
    }
    // A match can only be without a map while (or because) its map selection has not finished.
    const pool = `Map pool: ${listed((this.match.mapPool ?? []).map(inlineMap), 3500)}`;
    if (this.match.state === MatchState.MAP_SELECTION) return `Map: *being decided*\n${pool}`;
    if (this.hasEnded() || this.match.state === MatchState.CLOSED) return 'Map: *not decided*';
    return selection?.mode === 'vote'
      ? `Map: *decided by a vote once everyone is ready*\n${pool}`
      : `Map: *decided by map bans once everyone is ready*\n${pool}`;
  }

  /** One line about the bans or the votes so far; '' if there is nothing to say. Never longer than a field value. */
  private mapSelectionSummary(): string {
    const selection = this.match.mapSelection;
    if (!selection) return '';
    if (selection.mode === 'ban') {
      if (selection.bans.length === 0) return '';
      const bans = selection.bans.map(
        (ban) =>
          `~~${inlineMap(ban.map)}~~ (${getTeamName(ban.team)}${ban.auto && !this.banningStandIn(ban.team) ? ', timed out' : ''})`,
      );
      return `Banned: ${listed(bans, 1000)}`;
    }
    if (selection.votes.length === 0) return 'Nobody voted for a map: it was drawn at random.';
    const counts = new Map<string, number>();
    for (const vote of selection.votes) counts.set(vote.map, (counts.get(vote.map) ?? 0) + 1);
    const tally = (this.match.mapPool ?? [])
      .filter((map) => counts.has(map))
      .map((map) => `${inlineMap(map)} ${counts.get(map)}`);
    return `Map votes: ${listed(tally, 1000)}`;
  }

  /** The stand-in who bans for a team without real players, by name; null for any other team. */
  private banningStandIn(team: 1 | 2): string | null {
    const real = team === 1 ? this.match.teams.team1 : this.match.teams.team2;
    const standIn = this.standIns.find((candidate) => candidate.team === team);
    return real.length === 0 && standIn ? mention(standIn.id) : null;
  }

  /** The embed field of the running map selection: whose turn it is, until when, and what happened so far. */
  private mapSelectionField(): { name: string; value: string; inline: boolean } {
    const state = this.mapState;
    const deadline = this.mapDeadline !== null ? relativeTimestamp(this.mapDeadline) : 'soon';
    if (state?.mode === 'ban') {
      const turn = banTurn(state);
      const lines = [
        turn !== null
          ? `**${getTeamName(turn)}** bans a map. Otherwise a random map is banned for them ${deadline}.`
          : 'The map is decided.',
      ];
      if (state.bans.length > 0) {
        lines.push('', '**Banned:**');
        for (const ban of state.bans) {
          lines.push(
            `~~${inlineMap(ban.map)}~~ by ${getTeamName(ban.team)} (${ban.by ? mention(ban.by) : (this.banningStandIn(ban.team) ?? 'timed out')})`,
          );
        }
      }
      return { name: 'Map Ban', value: fitFieldValue(lines), inline: true };
    }
    if (state?.mode === 'vote') {
      const voted = new Set(state.votes.map((vote) => vote.player));
      const lines = [
        `Vote for the map you want to play. The vote closes ${deadline}.`,
        '',
        `${this.match.players.filter((id) => voted.has(id)).length}/${this.match.players.length} voted`,
        ...tallyMapVotes(state).map((entry) => `${inlineMap(entry.map)}: ${entry.votes}`),
      ];
      return { name: 'Map Vote', value: fitFieldValue(lines), inline: true };
    }
    return { name: 'Map', value: 'The map is being decided.', inline: true };
  }

  /** One button per map that can still be picked, five per row: at most four rows (MAX_MAP_SELECTION_POOL). */
  private createMapButtons(): ActionRowBuilder<ButtonBuilder>[] {
    const state = this.mapState;
    if (!state) return [];
    const available = new Set(state.mode === 'ban' ? remainingMaps(state) : state.pool);
    const buttons = state.pool
      .map((map, index) => ({ map, index }))
      .filter(({ map }) => available.has(map))
      .map(({ map, index }) =>
        new ButtonBuilder()
          // The position in the pool, not the name: a map name can be anything, a custom id cannot.
          .setCustomId(`map_pick_${this.match.id}_${index}`)
          .setLabel(fitButtonLabel(state.mode === 'ban' ? `Ban ${plainName(map, 64)}` : plainName(map, 64)))
          .setStyle(state.mode === 'ban' ? ButtonStyle.Danger : ButtonStyle.Primary),
      );
    const rows: ActionRowBuilder<ButtonBuilder>[] = [];
    for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
      rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + BUTTONS_PER_ROW)));
    }
    return rows;
  }

  private createMatchButtons(): ActionRowBuilder<ButtonBuilder> | null {
    const refreshButton = new ButtonBuilder()
      .setCustomId(`refresh_match_${this.match.id}`)
      .setLabel('🔄 Refresh')
      .setStyle(ButtonStyle.Secondary);

    if (this.match.state === MatchState.MAP_SELECTION) {
      const rows = [...this.createMapButtons(), new ActionRowBuilder<ButtonBuilder>().addComponents(refreshButton)];
      return rows as any; // Several rows, like the voting phase
    } else if (this.match.state === MatchState.READY_UP) {
      return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`ready_${this.match.id}`).setLabel('Ready Up!').setStyle(ButtonStyle.Success),
        refreshButton,
      );
    } else if (this.match.state === MatchState.IN_PROGRESS) {
      const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`vote_team1_${this.match.id}`)
          .setLabel(`${TeamName.TEAM1} Wins`)
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`vote_team2_${this.match.id}`)
          .setLabel(`${TeamName.TEAM2} Wins`)
          .setStyle(ButtonStyle.Primary),
      );
      if (this.options.allowCancelVote) {
        row1.addComponents(
          new ButtonBuilder()
            .setCustomId(`vote_cancel_${this.match.id}`)
            .setLabel('Cancel Match')
            .setStyle(ButtonStyle.Secondary),
        );
      }

      const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(refreshButton);

      return [row1, row2] as any; // Return multiple rows for voting phase
    } else if (this.match.state === MatchState.COMPLETED || this.match.state === MatchState.CANCELLED) {
      if (this.onPlayersJoinQueue) {
        // we only show autojoin if we have a callback to rejoin!
        return new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`autojoin_queue_${this.match.id}`)
            .setLabel('🔄 Auto-join Next Queue')
            .setStyle(ButtonStyle.Secondary),
          refreshButton,
        );
      } else {
        return new ActionRowBuilder<ButtonBuilder>().addComponents(refreshButton);
      }
    }

    return null;
  }

  private setupInteractionHandlers(): void {
    const m = new Mutex();

    this.interactionListener = async (interaction) => {
      if (!interaction.isButton()) return;

      const { customId } = interaction;

      // Map customId → handler. Match BEFORE acking so we don't defer on
      // buttons that aren't ours.
      let handler: (() => Promise<void>) | null = null;
      // `decided` is filled in below, once the click is known to be one of ours.
      const click: Click = { at: clickTime(interaction.createdTimestamp, Date.now()), decided: () => undefined };
      if (customId === `ready_${this.match.id}`) {
        handler = () => this.handleReady(interaction, click);
      } else if (customId === `vote_team1_${this.match.id}`) {
        handler = () => this.handleVote(interaction, 'team1', click);
      } else if (customId === `vote_team2_${this.match.id}`) {
        handler = () => this.handleVote(interaction, 'team2', click);
      } else if (customId === `vote_cancel_${this.match.id}`) {
        handler = () => this.handleVote(interaction, 'cancel', click);
      } else if (customId === `autojoin_queue_${this.match.id}`) {
        handler = () => this.handleAutojoinRegistration(interaction);
      } else if (customId === `refresh_match_${this.match.id}`) {
        handler = () => this.handleRefreshMatch(interaction);
      } else if (customId.startsWith(`map_pick_${this.match.id}_`)) {
        // The rest is the position of the map in the pool. Anything else is not a button of ours.
        const position = customId.slice(`map_pick_${this.match.id}_`.length);
        if (/^\d{1,2}$/.test(position)) {
          handler = () => this.handleMapPick(interaction, Number(position), click);
        }
      }
      if (!handler) return;
      claimInteraction(interaction);
      // Its place among the clicks, and what a timeout waits for: see Clicks.
      const place = this.clicks.arrive(click.at);
      click.decided = place.done;

      // Ack within Discord's 3s window BEFORE the mutex, so mutex contention
      // can never expire the interaction token. Handlers use editReply.
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      } catch (error) {
        console.error('Failed to ack interaction:', error);
        place.done();
        return;
      }

      try {
        await place.turn;
        const handled = m.runExclusive(handler);
        place.leave();
        await handled;
      } catch (error) {
        // The handlers catch their own errors; this only keeps a bug in one of them from becoming an unhandled
        // rejection of the event listener.
        console.error(`Error handling interaction ${customId}:`, error);
      } finally {
        place.done();
      }
    };

    this.client.on('interactionCreate', this.interactionListener);
  }

  private cleanupInteractionHandlers(): void {
    if (this.interactionListener) {
      this.client.removeListener('interactionCreate', this.interactionListener);
      this.interactionListener = null;
      console.log(`Cleaned up interaction listeners for match ${this.match.id}`);
    }
  }

  private async handleAutojoinRegistration(interaction: ButtonInteraction): Promise<void> {
    // Interaction is already deferred by the listener; use editReply.
    try {
      const { user } = interaction;

      if (!this.match.players.includes(user.id)) {
        await interaction.editReply({ content: 'You were not in this match!' });
        return;
      }

      // The auto-join button is only shown once the match is over, and closeMatch reads the list exactly once.
      if (this.closePromise || !this.hasEnded()) {
        await interaction.editReply({ content: 'Auto-join is only available once the match has ended.' });
        return;
      }

      if (this.queueAutojoin.has(user.id)) {
        this.queueAutojoin.delete(user.id);
        await interaction.editReply({
          content: '❌ Removed from auto-join list. You will not automatically rejoin the queue.',
        });
      } else {
        this.queueAutojoin.add(user.id);
        await interaction.editReply({
          content: '✅ Added to auto-join list! You will automatically rejoin the queue when this match closes.',
        });
      }
    } catch (error) {
      console.error('Error handling autojoin registration:', error);
      try {
        await interaction.editReply({ content: 'An error occurred while registering for auto-join.' });
      } catch {}
    }
  }

  private async handleRefreshMatch(interaction: ButtonInteraction): Promise<void> {
    try {
      await this.updateMatchMessage();
      await interaction.editReply({ content: '🔄 Refreshed!' });
    } catch (error) {
      console.error('Error handling match refresh:', error);
      try {
        await interaction.editReply({ content: 'An error occurred while refreshing the match.' });
      } catch {}
    }
  }

  /**
   * Opens the ready-up. The timer is only armed once the message with the Ready button exists: rejects when Discord
   * keeps refusing it, and the match is rolled back by whoever set it up (nobody could have readied up).
   */
  private async startReadyPhase(): Promise<void> {
    this.match.state = MatchState.READY_UP;
    await this.updateMatch();
    await this.postMatchMessage();
    // Ended while the message was being posted (a shutdown, an administrator): nothing to time.
    if (this.match.state !== MatchState.READY_UP) return;

    const deadline = Date.now() + this.options.readyTimeoutMs;
    // Whoever is late in a match that waits can still ready up.
    if (this.options.onReadyTimeout === 'cancel') this.readyDeadline = deadline;
    this.readyTimeout = setTimeout(() => {
      this.readyTimeout = null;
      this.runGuarded('ready timeout', async () => {
        await this.clicks.settled(deadline, Date.now);
        if (this.match.state !== MatchState.READY_UP) return;
        if (this.options.onReadyTimeout === 'wait') await this.stall('ready_timeout');
        else await this.cancelMatch('Ready timeout exceeded', 'ready_timeout');
      });
    }, this.options.readyTimeoutMs);
  }

  // --- map selection -----------------------------------------------------------------------------------------------
  // The rules are in map_selection.ts; here they are wired to the buttons, the timers and the Match document. As
  // everywhere in this class, a step is decided synchronously (state, timers) and only then persisted and shown.

  private teamOf(playerId: string): 1 | 2 | null {
    if (this.match.teams.team1.includes(playerId)) return 1;
    if (this.match.teams.team2.includes(playerId)) return 2;
    return null;
  }

  /** Copies the state of the map selection onto the match, which is what gets stored and shown. */
  private syncMapSelection(): void {
    const state = this.mapState;
    if (!state) return;
    this.match.mapSelection =
      state.mode === 'ban'
        ? { mode: 'ban', bans: state.bans.map((ban) => ({ ...ban })), votes: [], firstBanTeam: state.firstTeam }
        : { mode: 'vote', bans: [], votes: state.votes.map((vote) => ({ ...vote })) };
  }

  /** (Re)arms the one timer of the map selection: the current ban turn, or the vote window. */
  private armMapTimer(ms: number): void {
    if (this.mapTimeout) clearTimeout(this.mapTimeout);
    const token = ++this.mapTimerToken;
    const deadline = Date.now() + ms;
    this.mapDeadline = deadline;
    this.mapTimeout = setTimeout(() => {
      this.mapTimeout = null;
      this.runGuarded('map selection timeout', async () => {
        await this.clicks.settled(deadline, Date.now);
        await this.handleMapTimeout(token);
      });
    }, ms);
  }

  private clearMapTimer(): void {
    if (this.mapTimeout) clearTimeout(this.mapTimeout);
    this.mapTimeout = null;
    this.mapDeadline = null;
    // Whatever timer callback is still on its way belongs to a turn that is over.
    this.mapTimerToken++;
  }

  /** READY_UP -> MAP_SELECTION, synchronously. A ban whose turns all time out at once can end the phase right here. */
  private beginMapSelection(): void {
    if (this.readyTimeout) {
      clearTimeout(this.readyTimeout);
      this.readyTimeout = null;
    }
    const selection = this.options.mapSelection;
    const pool = this.match.mapPool ?? [];

    this.match.state = MatchState.MAP_SELECTION;
    if (this.match.mapSelection?.mode === 'vote') {
      this.mapState = createVoteState(pool);
      this.syncMapSelection();
      // Armed before anything is awaited, so that the phase can never be left without its timeout.
      this.armMapTimer(selection.voteWindowMs);
    } else {
      const first = firstBanTeam(selection.firstBan, Math.random, selection.lowerRatedTeam);
      this.mapState = createBanState(pool, first);
      this.continueBans();
    }
  }

  /**
   * After the ban state changed (and at the start): ends the phase when one map is left, otherwise starts the turn
   * of the next team with its timeout. A team without players cannot ban: its turn times out on the spot.
   * Synchronous.
   */
  private continueBans(): void {
    let state = this.mapState;
    if (state?.mode !== 'ban') return;

    for (let turn = banTurn(state); turn !== null; turn = banTurn(state)) {
      const team = turn === 1 ? this.match.teams.team1 : this.match.teams.team2;
      if (team.length > 0) break;
      const skipped = applyBanTimeout(state, Math.random, new Date());
      if (!skipped) break;
      state = skipped.state;
    }
    this.mapState = state;
    this.syncMapSelection();

    const decided = decidedByBans(state);
    if (decided !== null) {
      this.finishMapSelection(decided);
    } else {
      this.armMapTimer(this.options.mapSelection.turnTimeoutMs);
    }
  }

  /** MAP_SELECTION -> IN_PROGRESS with the map that was decided, synchronously. */
  private finishMapSelection(map: string): void {
    this.clearMapTimer();
    this.match.map = map;
    this.beginMatch();
  }

  /** A ban turn or the vote window ran out. Never called directly: through runGuarded, by the timer. */
  private async handleMapTimeout(token: number): Promise<void> {
    const state = this.mapState;
    if (token !== this.mapTimerToken || this.match.state !== MatchState.MAP_SELECTION || !state) return;

    if (state.mode === 'ban') {
      const timedOut = applyBanTimeout(state, Math.random, new Date());
      if (!timedOut) return;
      this.mapState = timedOut.state;
      this.continueBans();
      console.log(
        `Match ${this.match.id}: team ${timedOut.ban.team} did not ban in time, ${timedOut.ban.map} was banned`,
      );
    } else {
      this.finishMapSelection(drawMapFromVotes(state, this.options.mapSelection.voteResolution, Math.random));
    }
    await this.reportMapSelection(this.isInProgress());
  }

  /**
   * Persists and shows a step of the map selection. `startedMatch` says whether this very step ended the selection:
   * only then is the start of the match announced. The caller reads that off the state in the same tick in which it
   * made the step - by the time this runs (after a slow answer, say) another step may have started the match and
   * announced it.
   */
  private async reportMapSelection(startedMatch: boolean): Promise<void> {
    if (startedMatch) {
      await this.announceMatchStart();
    } else {
      await this.updateMatch();
      await this.updateMatchMessage();
    }
  }

  /**
   * Persists and announces the start of the map selection. `startedMatch`: the selection was over the moment it
   * began (see continueBans), so it is the start of the match that is announced.
   */
  private async announceMapSelection(startedMatch: boolean): Promise<void> {
    if (startedMatch) {
      await this.reportMapSelection(true);
      return;
    }
    const state = this.mapState;
    const selection = this.options.mapSelection;
    const turn = state?.mode === 'ban' ? banTurn(state) : null;
    const content =
      state?.mode === 'vote'
        ? '🗺️ **Everyone is ready - now the map!** Vote for the map you want to play with the buttons above. ' +
          `The vote closes after ${durationText(selection.voteWindowMs)}, or as soon as everyone has voted.`
        : '🗺️ **Everyone is ready - now the map!** The teams take turns banning a map with the buttons above ' +
          `until one is left. ${turn !== null ? `**${getTeamName(turn)}** bans first. ` : ''}` +
          `Every ban has ${durationText(selection.turnTimeoutMs)}.`;

    await this.updateMatch();
    await this.updateMatchMessage();
    if (this.match.state !== MatchState.MAP_SELECTION) return;
    await this.sendToChannel({ content, embeds: [] });
  }

  /** A click on a map button: a ban (ban mode) or a vote (vote mode) for the map at this position of the pool. */
  private async handleMapPick(interaction: ButtonInteraction, position: number, click: Click): Promise<void> {
    try {
      const { user } = interaction;

      if (!this.match.players.includes(user.id)) {
        await interaction.editReply({ content: 'You are not in this match!' });
        return;
      }

      const state = this.mapState;
      if (this.match.state !== MatchState.MAP_SELECTION || !state) {
        await interaction.editReply({
          content:
            this.match.state === MatchState.READY_UP
              ? 'The map is selected once everyone is ready!'
              : 'The map selection of this match is over!',
        });
        await this.updateMatchMessage();
        return;
      }

      // The time is up, and the timeout only waits for the clicks from before.
      if (this.mapDeadline !== null && click.at >= this.mapDeadline) {
        await interaction.editReply({
          content: state.mode === 'ban' ? 'The time for this ban is over!' : 'The map vote is over!',
        });
        return;
      }

      const map = state.pool[position];
      if (map === undefined) {
        await interaction.editReply({ content: 'That map is not in the pool of this match!' });
        return;
      }

      if (state.mode === 'ban') {
        const team = this.teamOf(user.id);
        const turn = banTurn(state);
        if (team === null || turn === null || team !== turn) {
          await interaction.editReply({
            content: turn !== null ? `It is ${getTeamName(turn)}'s turn to ban a map!` : 'The map is already decided!',
          });
          await this.updateMatchMessage();
          return;
        }
        const banned = applyBan(state, { team, map, by: user.id, at: new Date() });
        if (!banned.ok) {
          await interaction.editReply({
            content:
              banned.error === 'map_unavailable'
                ? `**${inlineMap(map)}** is already banned!`
                : banned.error === 'not_your_turn'
                  ? `It is ${getTeamName(turn)}'s turn to ban a map!`
                  : 'The map is already decided!',
          });
          await this.updateMatchMessage();
          return;
        }

        // Decided before anything is awaited: the ban counts, the turn has passed and its timer is replaced (or the
        // match has started), so neither a second click nor the timeout of this turn can ban for this team again.
        this.mapState = banned.state;
        this.continueBans();
        const startedMatch = this.isInProgress();
        click.decided();

        await this.answer(interaction, `You banned **${inlineMap(map)}** for ${getTeamName(team)}.`);
        await this.reportMapSelection(startedMatch);
        return;
      }

      const voted = castMapVote(state, user.id, map);
      if (!voted.ok) {
        await interaction.editReply({ content: 'That map is not in the pool of this match!' });
        return;
      }
      // Decided before anything is awaited, as above: the last vote closes the selection right here.
      this.mapState = voted.state;
      this.syncMapSelection();
      if (everyoneVoted(voted.state, this.match.players)) {
        this.finishMapSelection(drawMapFromVotes(voted.state, this.options.mapSelection.voteResolution, Math.random));
      }
      const startedMatch = this.isInProgress();
      click.decided();

      await this.answer(
        interaction,
        !voted.changed
          ? `You already voted for **${inlineMap(map)}**.`
          : voted.previous !== null
            ? `You changed your vote to **${inlineMap(map)}**.`
            : `You voted for **${inlineMap(map)}**. You can change your vote until the vote closes.`,
      );
      await this.reportMapSelection(startedMatch);
    } catch (error) {
      console.error('Error handling map pick:', error);
      try {
        await interaction.editReply({ content: 'An error occurred while selecting the map.' });
      } catch {}
      await this.updateMatchMessage();
    }
  }

  /** Runs a timer callback so that neither a throw nor a rejection can escape as an unhandled rejection. */
  private runGuarded(what: string, action: () => Promise<void>): void {
    Promise.resolve()
      .then(action)
      .catch((error) => {
        console.error(`Error in ${what} of match ${this.match.id}:`, error);
      });
  }

  /** Asked through a method because the compiler does not see that a call like continueBans() changes the state. */
  private isInProgress(): boolean {
    return this.match.state === MatchState.IN_PROGRESS;
  }

  /** COMPLETED or CANCELLED: the match is decided, its channels are still there until it is closed. */
  private hasEnded(): boolean {
    return this.match.state === MatchState.COMPLETED || this.match.state === MatchState.CANCELLED;
  }

  /** True once nothing can change the outcome any more (COMPLETED, CANCELLED, CLOSED or being closed). */
  private isTerminal(): boolean {
    return this.closePromise !== null || this.hasEnded() || this.match.state === MatchState.CLOSED;
  }

  /** Sends to the match channel; a failure (channel deleted, missing access) is logged and never thrown. */
  private async sendToChannel(payload: any): Promise<boolean> {
    if (!this.channel) return false;
    try {
      // Some of it was typed by somebody (a reason, the name of a team): it mentions nobody.
      await this.channel.send({ allowedMentions: { parse: [] }, ...payload });
      return true;
    } catch (error) {
      console.error(`Error sending to the channel of match ${this.match.id}:`, error);
      return false;
    }
  }

  private closeDelayText(): string {
    const seconds = Math.round(this.options.closeDelayMs / 1000);
    return plural(seconds, 'second');
  }

  /** Schedules the one and only close of this match. Safe to call more than once. */
  private scheduleClose(delayMs = this.closeDelay()): void {
    if (this.closePromise || this.closeTimeout) return;
    if (delayMs > this.options.closeDelayMs && !this.releaseTimeout) {
      this.releaseTimeout = setTimeout(
        () => this.runGuarded('release of the players', () => this.releasePlayers()),
        this.options.closeDelayMs,
      );
    }
    this.closesAt = Date.now() + delayMs;
    this.closeFrom ||= Date.now() + this.options.closeDelayMs;
    this.closeTimeout = setTimeout(() => {
      this.closeTimeout = null;
      this.runGuarded('close timer', () => this.closeMatch());
    }, delayMs);
  }

  private closeDelay(): number {
    const { closeDelayMs, resultStaysMs } = this.options;
    return this.match.state === MatchState.COMPLETED ? Math.max(closeDelayMs, resultStaysMs) : closeDelayMs;
  }

  /**
   * The match has ended and its channels are not wanted any longer than needed (its players have to play again, say): it
   * closes `closeDelayMs` after its end, or now when that is past. Before the match has ended nothing happens.
   */
  closeSoon(): void {
    if (!this.closeTimeout || this.closesAt <= this.closeFrom) return;
    clearTimeout(this.closeTimeout);
    this.closeTimeout = null;
    this.scheduleClose(Math.max(0, this.closeFrom - Date.now()));
  }

  private clearTimers(): void {
    for (const timer of [this.readyTimeout, this.voteTimeout, this.closeTimeout, this.releaseTimeout]) {
      if (timer) clearTimeout(timer);
    }
    this.clearMapTimer();
    this.readyTimeout = null;
    this.voteTimeout = null;
    this.closeTimeout = null;
    this.releaseTimeout = null;
  }

  private async handleReady(interaction: ButtonInteraction, click: Click): Promise<void> {
    try {
      const { user } = interaction;

      if (!this.match.players.includes(user.id)) {
        await interaction.editReply({ content: 'You are not in this match!' });
        return;
      }

      if (this.match.state !== MatchState.READY_UP || click.at >= this.readyDeadline) {
        await interaction.editReply({ content: 'Ready-up is no longer available for this match!' });
        await this.updateMatchMessage();
        return;
      }

      if (this.match.readyPlayers.includes(user.id)) {
        await interaction.editReply({ content: 'You are already ready!' });
        await this.updateMatchMessage();
        return;
      }

      this.match.readyPlayers.push(user.id);

      // Decided before anything is awaited: once everyone is ready the match is in progress (or in its map
      // selection) and the ready timer is gone, so the timer can never cancel a match "nobody was not ready" for.
      // As long as the state is READY_UP there is at least one player who is not ready.
      const allReady = this.notReady().length === 0;
      const selectsMap = allReady && this.needsMapSelection();
      if (selectsMap) this.beginMapSelection();
      else if (allReady) this.beginMatch();
      // Read off here, not after the answer: see reportMapSelection.
      const selectionOverAtOnce = selectsMap && this.isInProgress();

      click.decided();
      await this.answer(interaction, 'You are ready!');

      if (selectsMap) {
        await this.announceMapSelection(selectionOverAtOnce); // this will update the match and the message
      } else if (allReady) {
        await this.announceMatchStart(); // this will update the match and the message
      } else {
        await this.updateMatch();
        await this.updateMatchMessage();
      }
    } catch (error) {
      console.error('Error handling ready:', error);
      try {
        await interaction.editReply({ content: 'An error occurred while readying up.' });
      } catch {}
      await this.updateMatchMessage();
    }
  }

  /**
   * Answers a click whose effect has already been applied. The answer is only a courtesy: if it cannot be sent, the
   * click still counts and its consequences are still persisted.
   */
  private async answer(interaction: ButtonInteraction, content: string): Promise<void> {
    try {
      await interaction.editReply({ content });
    } catch (error) {
      console.error(`Error answering a click in match ${this.match.id}:`, error);
    }
  }

  /** READY_UP (or MAP_SELECTION) -> IN_PROGRESS, synchronously. Follow it with announceMatchStart. */
  private beginMatch(): void {
    if (this.readyTimeout) {
      clearTimeout(this.readyTimeout);
      this.readyTimeout = null;
    }

    this.match.state = MatchState.IN_PROGRESS;
    this.match.startedAt = new Date();

    // Armed before anything is awaited, so that a match can never be left in progress without its timeout.
    const deadline = Date.now() + this.options.voteTimeoutMs;
    if (this.options.onVoteTimeout === 'cancel') this.voteDeadline = deadline;
    this.voteTimeout = setTimeout(() => {
      this.voteTimeout = null;
      this.runGuarded('vote timeout', async () => {
        await this.clicks.settled(deadline, Date.now);
        if (this.match.state !== MatchState.IN_PROGRESS) return;
        if (this.options.onVoteTimeout === 'wait') await this.stall('vote_timeout');
        else await this.cancelMatch('Vote timeout exceeded', 'vote_timeout');
      });
    }, this.options.voteTimeoutMs);
  }

  /**
   * A timeout ran out in a match that waits instead of cancelling (options 'wait'): the match stays as it is, the
   * players are told that somebody else decides now, and onStalled is called. Never throws.
   */
  private async stall(kind: MatchStalledEvent['kind']): Promise<void> {
    if (this.isTerminal()) return;
    if (kind === 'ready_timeout' && this.match.state !== MatchState.READY_UP) return;
    if (kind === 'vote_timeout' && this.match.state !== MatchState.IN_PROGRESS) return;
    const event: MatchStalledEvent = { matchId: this.match.id, kind };
    if (kind === 'ready_timeout') {
      event.notReadyPlayers = this.notReady();
    }
    console.log(`Match ${this.match.id} stalled (${kind}); it stays open`);
    if (this.onStalled) {
      try {
        const pending = this.onStalled(event);
        if (pending && typeof pending.then === 'function') {
          pending.then(undefined, (error) =>
            console.error(`Error in onStalled callback of match ${this.match.id}:`, error),
          );
        }
      } catch (error) {
        console.error(`Error in onStalled callback of match ${this.match.id}:`, error);
      }
    }
    await this.sendToChannel({
      content:
        kind === 'ready_timeout'
          ? '⏳ **Not everyone is ready in time.** The match stays open: the organisers have been told and decide ' +
            'what happens. You can still ready up.'
          : '⏳ **This match has no result yet.** It stays open: the organisers have been told and will set the ' +
            'result if you cannot agree. You can still vote.',
      embeds: [],
    });
  }

  /** Persists and announces the start. The match may already have moved on (a forced result, say): then it is skipped. */
  private async announceMatchStart(): Promise<void> {
    await this.updateMatch();
    await this.updateMatchMessage();
    if (this.match.state !== MatchState.IN_PROGRESS) return;
    // Only a match whose map was banned or voted has something to announce here.
    if (this.mapState && this.match.map) {
      const summary = this.mapSelectionSummary();
      await this.sendToChannel({
        content: `🗺️ **The map is ${inlineMap(this.match.map)}!**` + (summary ? `\n${summary}` : ''),
        embeds: [],
      });
      if (this.match.state !== MatchState.IN_PROGRESS) return;
    }
    await this.sendToChannel({ content: '🎮 **Match started!** Good luck and have fun!', embeds: [] });
  }

  private async handleVote(
    interaction: ButtonInteraction,
    voteType: 'team1' | 'team2' | 'cancel',
    click: Click,
  ): Promise<void> {
    try {
      const { user } = interaction;

      if (!this.match.players.includes(user.id)) {
        await interaction.editReply({ content: 'You are not in this match!' });
        return;
      }

      if (this.match.state === MatchState.MAP_SELECTION) {
        await interaction.editReply({ content: 'The match has not started yet: the map is still being decided!' });
        await this.updateMatchMessage();
        return;
      }

      if (this.match.state !== MatchState.IN_PROGRESS || click.at >= this.voteDeadline) {
        await interaction.editReply({ content: 'Voting is no longer available for this match!' });
        await this.updateMatchMessage();
        return;
      }

      if (this.retired.has(user.id)) {
        await interaction.editReply({
          content: 'You have left this match: a vote you cast before that still counts, but you cannot vote any more.',
        });
        return;
      }

      if (voteType === 'cancel' && !this.options.allowCancelVote) {
        await interaction.editReply({ content: 'This match cannot be cancelled by vote!' });
        return;
      }

      this.match.votes.team1 = this.match.votes.team1.filter((id) => id !== user.id);
      this.match.votes.team2 = this.match.votes.team2.filter((id) => id !== user.id);
      this.match.votes.cancel = this.match.votes.cancel.filter((id) => id !== user.id);

      this.match.votes[voteType].push(user.id);

      // Decided before anything is awaited: a vote that decides the match ends it right here, so neither the vote
      // timeout nor a forced result or cancel can get in between the vote and its consequence.
      const ending = this.applyVotes();
      click.decided();

      const voteLabels = { team1: TeamName.TEAM1, team2: TeamName.TEAM2, cancel: 'Cancel' };
      await this.answer(interaction, `You voted for ${voteLabels[voteType]}!`);

      if (ending) {
        await ending;
      } else {
        await this.updateMatch();
        await this.updateMatchMessage();
      }
    } catch (error) {
      console.error('Error handling vote:', error);
      try {
        await interaction.editReply({ content: 'An error occurred while voting.' });
      } catch {}
    }
  }

  /**
   * A player left (withdrew from the tournament) while the match is in progress and goes on without them: the vote
   * they cast stands, but they can neither cast nor change one any more. The majority is still computed over all
   * players the match started with, so leaving never makes it easier to win a vote. It can make a majority
   * impossible (a 1v1 whose loser leaves without voting): then the vote timeout and whoever decides stalled matches
   * apply. Returns false, and changes nothing, unless the match is in progress and the player is in it.
   */
  retirePlayer(playerId: string): boolean {
    const known = this.match.players.includes(playerId) || this.standIns.some(({ id }) => id === playerId);
    if (this.match.state !== MatchState.IN_PROGRESS || !known) return false;
    this.retired.add(playerId);
    return true;
  }

  /** A player who had left is back while the match still goes on (their withdrawal was undone): they vote again. */
  restorePlayer(playerId: string): boolean {
    return this.match.state === MatchState.IN_PROGRESS && this.retired.delete(playerId);
  }

  /** The players who left while the match went on, see retirePlayer. */
  getRetiredPlayers(): string[] {
    return [...this.retired];
  }

  /**
   * Ends the match if the votes decide it. Synchronous up to and including the state change; returns the reporting
   * of the end (see finalizeResult / cancelMatch), or null while the match is undecided.
   */
  private applyVotes(): Promise<void> | null {
    if (this.match.state !== MatchState.IN_PROGRESS) return null;

    // Without the cancel vote, cancel votes are never counted (none can be cast, but a restored match might have some).
    const counted = this.countedVotes();
    const votes = this.options.allowCancelVote ? counted : { ...counted, cancel: [] };
    const decision = evaluateVotes(votes, this.playerCount());

    if (decision === 'cancel') return this.cancelMatch('Match cancelled by player vote', 'cancel_vote');
    if (decision === 'team1') return this.finalizeResult(1, 'votes');
    if (decision === 'team2') return this.finalizeResult(2, 'votes');
    return null;
  }

  /**
   * The one way a match gets a winner: the players' votes ('votes') or forceResult ('forced'). Stores winner and
   * source on the match, saves the MatchResult, reports it and schedules the close.
   *
   * The match is COMPLETED when this returns (nothing is awaited before that); the returned promise is the
   * reporting and never rejects.
   */
  private finalizeResult(winningTeam: 1 | 2, source: MatchResultSource, detail?: string): Promise<void> {
    if (this.isTerminal()) return Promise.resolve();
    this.clearTimers();

    // The state changes before anything is awaited: from here on no other transition can get in between.
    this.match.state = MatchState.COMPLETED;
    this.match.outcome = 'completed';
    this.match.winningTeam = winningTeam;
    this.match.resultSource = source;

    this.endPromise = this.reportEnd(async () => {
      let resultSaved = false;
      try {
        resultSaved = await this.reportCompletedMatch(winningTeam, source, detail);
      } catch (error) {
        console.error(`Error completing match ${this.match.id}:`, error);
      }
      return {
        matchId: this.match.id,
        outcome: 'completed',
        reason: source === 'forced' ? 'forced_result' : 'votes',
        ...(detail !== undefined ? { detail } : {}),
        winningTeam,
        resultSource: source,
        ...(this.match.forcedBy ? { forcedBy: this.match.forcedBy } : {}),
        resultSaved,
      };
    });
    return this.endPromise;
  }

  /**
   * Runs the reporting of a match that has just ended, then calls onMatchEnd and schedules the close - in that
   * order, whatever `report` does. Never rejects. `report` returns the event for onMatchEnd.
   */
  private async reportEnd(report: () => Promise<MatchEndEvent>, fallback?: MatchEndEvent): Promise<void> {
    let event = fallback;
    try {
      event = await report();
    } catch (error) {
      console.error(`Error reporting the end of match ${this.match.id}:`, error);
    }
    try {
      if (event) this.reportMatchEnd(event);
    } finally {
      this.scheduleClose();
    }
  }

  /** Returns whether the MatchResult was stored. */
  private async reportCompletedMatch(winningTeam: 1 | 2, source: MatchResultSource, detail?: string): Promise<boolean> {
    await this.updateMatch();
    await this.updateMatchMessage();

    // Collect display names for the MatchResult
    const displayNames: { [discordId: string]: string } = {};
    for (const playerId of this.match.players) {
      try {
        const user = await this.client.users.fetch(playerId);
        displayNames[playerId] = user.username;
        console.log(`Collected display name for ${playerId}: ${user.username}`);
      } catch (error) {
        console.warn(`Could not fetch username for user ${playerId}:`, error);
        displayNames[playerId] = playerId; // Fallback to Discord ID
        console.log(`Using fallback display name for ${playerId}: ${playerId}`);
      }
    }

    console.log('Final displayNames object:', displayNames);

    const matchResult = new MatchResult({
      matchId: this.match.id,
      queueId: this.match.queueId,
      gamemodeId: this.match.gamemodeId,
      winningTeam,
      // A result that was forced before the map was banned or voted still has to name one.
      map: this.match.map || UNDECIDED_MAP,
      teams: {
        team1: this.match.teams.team1,
        team2: this.match.teams.team2,
      },
      players: this.match.players,
      displayNames,
      startedAt: this.match.startedAt || new Date(), // Fallback to current time (a result forced during ready-up)
      completedAt: new Date(),
      resultSource: source,
      ...this.matchContext(),
      // Only an unrated match says so: a rated result is stored as it always was.
      ...(this.rated ? {} : { rated: false }),
      // Not rated until somebody has accepted it: see MatchHandlerConfig.resultNeedsAcceptance.
      ...(this.resultNeedsAcceptance
        ? { rated: false, acceptance: 'pending', ...(this.match.forcedBy ? { forcedBy: this.match.forcedBy } : {}) }
        : {}),
      // Only a match whose map was banned or voted: a queue match with a random map is stored as it always was.
      ...(this.match.mapSelection
        ? { mapSelection: { ...this.match.mapSelection, pool: this.match.mapPool ?? [] } }
        : {}),
    });

    let resultSaved = false;
    try {
      await matchResult.save();
      resultSaved = true;
      console.log(`Match ${this.match.id} completed (${source}), team ${winningTeam} wins`);
      console.log('Saved matchResult displayNames:', matchResult.displayNames);
      console.log('Saved matchResult toObject displayNames:', matchResult.toObject().displayNames);
    } catch (error) {
      console.error('Error saving match result:', error);
      this.onResultNotStored?.(matchResult);
    }

    const announcement =
      source === 'forced'
        ? `🏆 **Match result set by ${this.decidedBy()}:** ${this.winnerText(winningTeam)} wins!` +
          (detail ? `\nReason: ${inlineReason(detail)}` : '')
        : `🏆 **Match completed!** ${this.winnerText(winningTeam)} wins!`;
    const closingNote =
      this.closeDelay() > this.options.closeDelayMs
        ? 'GG! This channel is deleted in a few minutes, or earlier when one of you has to play again.'
        : `GG! The match will be closed in ${this.closeDelayText()}.`;
    this.resultAnnounced = await this.sendToChannel({
      content: announcement,
      embeds: [
        new EmbedBuilder()
          .setDescription(
            resultSaved
              ? closingNote
              : this.isTournamentMatch()
                ? `⚠️ The result could not be saved for the ratings yet. It counts for the tournament. ${closingNote}`
                : `⚠️ The result could not be saved, so it does not count for the ratings. ${closingNote}`,
          )
          .setColor(0xffd700),
      ],
    });

    // A result that is not stored is not reported anywhere: no webhook, no onMatchResult (i.e. no rating update).
    // Nor is one that somebody else still has to accept: they do it when they have.
    if (resultSaved && !this.resultNeedsAcceptance) {
      // Post match data to webhook. Not awaited: the ratings and the players do not wait for somebody else's server.
      void postMatchResultToWebhook(matchResult);

      // Call the onMatchResult callback with the result (only for completed matches)
      await this.callOnMatchResult(matchResult);
    }

    // Post to results channel
    await this.postToResultsChannel();

    return resultSaved;
  }

  /**
   * Calls onMatchResult and waits for it, but only for `onMatchResultTimeoutMs`: everything after it (results
   * channel, onMatchEnd, the close that releases the players) would otherwise wait forever for a callback that
   * never settles. Never throws.
   */
  private async callOnMatchResult(matchResult: IMatchResult): Promise<void> {
    if (!this.onMatchResult) return;

    const timeoutMs = this.options.onMatchResultTimeoutMs;
    let timer: NodeJS.Timeout | null = null;
    let timedOut = false;
    try {
      const pending = Promise.resolve(this.onMatchResult(matchResult));
      // Whatever happens to the callback after the timeout is only logged.
      pending.catch((error) => {
        if (timedOut) console.error(`Error in the late onMatchResult callback of match ${this.match.id}:`, error);
      });
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
        }),
      ]);
      if (timedOut) {
        console.error(
          `onMatchResult callback of match ${this.match.id} did not settle within ${timeoutMs} ms. ` +
            'The match is reported and closed without waiting for it any longer; its ratings may be missing or late.',
        );
        alertAdmins(
          `The rating update of match ${this.match.id.slice(0, 8)} did not finish within ${timeoutMs / 1000} seconds. ` +
            'The match was closed without waiting any longer; its ratings may be missing or late.',
        );
      } else {
        console.log('onMatchResult callback received for completed match');
      }
    } catch (error) {
      console.error('Error calling onMatchResult callback:', error);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Calls onMatchEnd, at most once per match. Never throws and never waits for the callback. */
  private reportMatchEnd(event: MatchEndEvent): void {
    if (this.endReported) return;
    this.endReported = true;
    if (!this.onMatchEnd) return;

    const logError = (error: unknown) => {
      console.error(`Error in onMatchEnd callback of match ${this.match.id}:`, error);
    };
    try {
      const pending = this.onMatchEnd(event);
      if (pending && typeof pending.then === 'function') {
        pending.then(undefined, logError);
      }
    } catch (error) {
      logError(error);
    }
  }

  /**
   * Cancels an undecided match. The match is CANCELLED when this returns (nothing is awaited before that); the
   * returned promise is the reporting and never rejects.
   */
  private cancelMatch(reason: string, endReason: MatchEndReason): Promise<void> {
    if (this.isTerminal()) return Promise.resolve();
    this.clearTimers();

    const event: MatchEndEvent = { matchId: this.match.id, outcome: 'cancelled', reason: endReason };
    if (endReason === 'ready_timeout') {
      event.notReadyPlayers = this.notReady();
    }

    // The state changes before anything is awaited: from here on no other transition can get in between.
    this.match.state = MatchState.CANCELLED;
    this.match.outcome = 'cancelled';

    this.endPromise = this.reportEnd(async () => {
      await this.updateMatch();
      await this.updateMatchMessage();

      await this.sendToChannel({
        content: `❌ **Match cancelled:** ${reason}`,
        embeds: [
          new EmbedBuilder()
            .setDescription(
              this.isTournamentMatch()
                ? `The match will be closed in ${this.closeDelayText()}. The tournament goes on: watch its channel.`
                : `You can join queues once this match closes. The match will be closed in ${this.closeDelayText()}.`,
            )
            .setColor(0xff0000),
        ],
      });

      console.log(`Match ${this.match.id} cancelled: ${reason}`);

      if (this.options.postCancelledToResultsChannel) {
        await this.postToResultsChannel();
      }
      return event;
    }, event);
    return this.endPromise;
  }

  /**
   * Closes the match, at most once: every caller gets the same promise, which resolves when the close is done.
   *
   * The close never overtakes the end-of-match reporting. If that is still running (a forceCancel right after the
   * deciding vote, say), the close is claimed now - so that the close timer is not armed any more - and runs as
   * soon as onMatchEnd has been called.
   */
  private closeMatch(): Promise<void> {
    if (!this.closePromise) {
      const reported = this.endPromise ?? Promise.resolve();
      this.closePromise = reported.then(() => this.runClose());
    }
    return this.closePromise;
  }

  /**
   * Releases the players, deletes the channels and tells the queue. Every step is guarded on its own so that one
   * failing Discord or database call cannot keep the others from happening.
   */
  private async runClose(): Promise<void> {
    this.clearTimers();

    // Clean up player notification messages before setting match state (they show the final state)
    try {
      await this.updatePlayerNotifications();
    } catch (error) {
      console.error(`Error updating player notifications of match ${this.match.id}:`, error);
    }

    this.match.state = MatchState.CLOSED;
    await this.updateMatch();

    // Clean up event listeners first
    this.cleanupInteractionHandlers();

    // Clean up message updater
    if (this.messageUpdater) {
      this.messageUpdater.destroy();
      this.messageUpdater = null;
    }

    await this.releasePlayers();

    // A channel whose deletion fails keeps its id in the database, so that it can still be found later.
    if (await this.deleteChannel(this.channel, 'text channel')) {
      this.match.discordChannelId = null;
    }
    this.channel = null;
    const keepVoice = (await this.voiceClosing()) === 'keep';
    if (keepVoice || (await this.deleteChannel(this.voiceChannel1, 'voice channel 1'))) {
      this.match.discordVoiceChannel1Id = null;
    }
    this.voiceChannel1 = null;
    if (keepVoice || (await this.deleteChannel(this.voiceChannel2, 'voice channel 2'))) {
      this.match.discordVoiceChannel2Id = null;
    }
    this.voiceChannel2 = null;
    console.log(`Match ${this.match.id} closed`);
    await this.updateMatch();

    // Notify queue to remove this match handler
    if (this.onMatchClose) {
      try {
        this.onMatchClose(this.match.id);
      } catch (error) {
        console.error(`Error in onMatchClose callback of match ${this.match.id}:`, error);
      }
    }

    // Handle autojoin for registered players as a batch, we add them later so that the old channel is fully deleted first
    if (this.queueAutojoin.size > 0) {
      console.log(`Processing batch autojoin for ${this.queueAutojoin.size} players`);

      try {
        // Use queue callback to handle full join logic for all players at once
        if (this.onPlayersJoinQueue) {
          const autojoinPlayers = Array.from(this.queueAutojoin);
          const success = await this.onPlayersJoinQueue(autojoinPlayers, this.match.queueId);
          if (success) {
            console.log(
              `Successfully processed batch autojoin for ${autojoinPlayers.length} players to queue ${this.match.queueId}`,
            );
          } else {
            console.log(`Batch autojoin failed for players in queue ${this.match.queueId}`);
          }
        }
      } catch (error) {
        console.error(`Failed to process batch autojoin for players in queue:`, error);
      }
    }
  }

  /** Only players who are still in THIS match are released; players the service does not know are skipped. */
  private async releasePlayers(): Promise<void> {
    for (const playerId of this.match.players) {
      try {
        await this.playerService.clearPlayerMatch(playerId, this.match.id);
      } catch (error) {
        console.error(`Error clearing match ${this.match.id} of player ${playerId}:`, error);
        // The match is over whatever the database says: do not keep the player locked in it.
        this.playerService.forgetPlayerMatch(playerId, this.match.id);
      }
    }
  }

  /** Returns true when there was a channel and it is gone now. */
  private async deleteChannel(channel: TextChannel | VoiceChannel | null, what: string): Promise<boolean> {
    if (!channel) return false;
    try {
      await channel.delete();
      return true;
    } catch (error) {
      // Somebody was faster (the category of a tournament that was cancelled, say).
      if ((error as { code?: unknown } | null)?.code === UNKNOWN_CHANNEL) return true;
      console.error(`Error deleting ${what} of match ${this.match.id}:`, error);
      return false;
    }
  }

  /** Posts the match message, trying a few times. Rejects when it cannot be posted. */
  private async postMatchMessage(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      if (this.isTerminal()) return;
      if (!this.channel) throw new Error(`Match ${this.match.id} has no channel to post its message to`);
      try {
        this.matchMessage = await this.channel.send(this.matchMessageOptions());
        const channel = this.channel;
        this.messageUpdater = new MessageUpdater(this.matchMessage, undefined, (options) =>
          repostIn(channel, options, (message) => this.isMatchMessage(message)),
        );
        return;
      } catch (error) {
        console.error(`Error posting the message of match ${this.match.id} (attempt ${attempt + 1}):`, error);
        if (attempt >= FIRST_MESSAGE_RETRY_MS.length) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, FIRST_MESSAGE_RETRY_MS[attempt]));
      }
    }
  }

  /** The message with the state and the buttons of the match: the only one of the bot that has this title. */
  private isMatchMessage(message: Message): boolean {
    return message.author.id === this.client.user?.id && message.embeds[0]?.title === this.matchTitle();
  }

  private matchMessageOptions(): any {
    const embed = this.createMatchEmbed();
    const buttons = this.createMatchButtons();

    const messageOptions: any = {
      content: matchFoundContent(this.match.players),
      embeds: [embed],
    };

    if (buttons) {
      // Handle both single row and multiple rows
      if (Array.isArray(buttons)) {
        messageOptions.components = buttons;
      } else {
        messageOptions.components = [buttons];
      }
    } else {
      messageOptions.components = [];
    }

    return messageOptions;
  }

  /** Shows the state of the match in its message (debounced). Never throws. */
  private async updateMatchMessage(): Promise<void> {
    // Before the message is posted there is nothing to update: it shows the state it is posted in.
    if (!this.channel || !this.messageUpdater) return;
    try {
      this.messageUpdater.update(this.matchMessageOptions());
    } catch (error) {
      console.error('Error updating match message:', error);
    }
  }

  /** Whether the players could read the result (and the reason) in the match channel. */
  wasResultAnnounced(): boolean {
    return this.resultAnnounced;
  }

  /** How many players the reason of forceCancel has reached. */
  playersToldReason(): number {
    return this.toldReason;
  }

  getMatch(): IMatch {
    return this.match;
  }

  getId(): string {
    return this.match.id;
  }

  getState(): MatchState {
    return this.match.state;
  }

  /**
   * Cancels the match and closes it right away, without the usual delay. A match that is already decided
   * (COMPLETED or CANCELLED) keeps its outcome and is only closed early; a closed match is left alone.
   *
   * If the end of the match is still being reported (the result is being saved, onMatchResult is running, another
   * forceCancel is in flight), that is finished first, in the usual callback order, and the match is closed right
   * after it. The returned promise resolves once the match is closed, so a shutdown can wait for it.
   *
   * The match channel is deleted right away, so nobody gets to read a reason there: with `tellPlayers` every player
   * gets it by DM (see playersToldReason).
   */
  async forceCancel(
    reason: string = 'Force cancelled by administrator',
    options: { tellPlayers?: boolean } = {},
  ): Promise<void> {
    console.log(`Force cancelling match ${this.match.id}: ${reason}`);

    if (!this.isTerminal()) {
      if (options.tellPlayers) this.cancelReason = reason;
      this.clearTimers();
      // The state changes before anything is awaited: from here on no other transition can get in between.
      this.match.state = MatchState.CANCELLED;
      this.match.outcome = 'cancelled';

      const event: MatchEndEvent = {
        matchId: this.match.id,
        outcome: 'cancelled',
        reason: 'force_cancel',
        detail: reason,
      };
      this.endPromise = this.reportEnd(async () => {
        await this.updateMatch();

        await this.sendToChannel({
          content: `❌ **Match force cancelled:** ${inlineReason(reason)}`,
          embeds: [
            {
              description: this.isTournamentMatch()
                ? 'This match was ended by the organisers.'
                : 'This match was cancelled by an administrator. You can join queues once this match closes.',
              color: 0xff0000,
            },
          ],
        });
        return event;
      }, event);
    }

    await this.closeMatch();
  }

  /**
   * Sets the result directly instead of waiting for the players' votes (admin, tournament council). Possible while
   * the match is waiting for ready-ups, selecting its map or in progress; returns false, and changes nothing, in any
   * other state. A result that comes before the map is decided is stored with the map UNDECIDED_MAP.
   *
   * From there on it is an ordinary completed match: the MatchResult is stored, onMatchResult (ratings) and
   * onMatchEnd are called, and the match closes after the usual delay. The match records `resultSource: 'forced'`.
   * `reason` is shown to the players and passed on as `detail` in onMatchEnd; `by` is the Discord id of who decided.
   */
  async forceResult(winningTeam: 1 | 2, reason?: string, by?: string): Promise<boolean> {
    if (winningTeam !== 1 && winningTeam !== 2) {
      throw new Error(`forceResult: winningTeam must be 1 or 2, got ${winningTeam}`);
    }
    if (
      this.match.state !== MatchState.READY_UP &&
      this.match.state !== MatchState.MAP_SELECTION &&
      this.match.state !== MatchState.IN_PROGRESS
    ) {
      console.log(`Cannot force a result for match ${this.match.id} in state ${this.match.state}`);
      return false;
    }

    console.log(`Forcing result of match ${this.match.id}: team ${winningTeam} wins (${reason ?? 'no reason given'})`);
    this.match.forcedBy = by;
    await this.finalizeResult(winningTeam, 'forced', reason);
    return true;
  }

  private async notifyPlayersOfMatchChannel(): Promise<void> {
    if (!this.channel) {
      console.error('Cannot notify players: match channel not created');
      return;
    }

    const channelLink = `https://discord.com/channels/${this.guild.id}/${this.channel.id}`;

    for (const playerId of this.match.players) {
      if (this.isTerminal()) return;
      try {
        const user = await this.client.users.fetch(playerId);

        const embed = new EmbedBuilder()
          .setTitle('🎮 Match Found!')
          .setDescription(`Your match is ready! Click the link above to join the match channel.`)
          .addFields(
            { name: 'Match ID', value: this.match.id.slice(0, 8), inline: true },
            { name: 'Map', value: this.match.map ? inlineMap(this.match.map) : this.undecidedMapText(), inline: true },
            { name: 'Players', value: plural(this.match.players.length, 'player'), inline: true },
          )
          .setColor(0x00ff00)
          .setTimestamp();

        const notificationMessage = await user.send({
          content: `**Match Found:** ${channelLink}`,
          embeds: [embed],
        });

        // Store the message reference for later deletion
        this.playerNotificationMessages.set(playerId, notificationMessage);

        console.log(`Sent match notification to ${user.username} (${playerId})`);
      } catch (error) {
        console.log(
          `Could not send match notification to player ${playerId}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  /** What stands in for the map (in a DM, in the results channel) while, or because, it was never decided. */
  private undecidedMapText(): string {
    if (this.hasEnded() || this.match.state === MatchState.CLOSED) return 'Not decided';
    return this.match.mapSelection?.mode === 'vote' ? 'Decided by a map vote' : 'Decided by map bans';
  }

  /** DMs the reason of a cancelled match to every player. Best effort; one who takes no DMs is not counted as told. */
  private async tellCancelReason(reason: string): Promise<void> {
    const content = `❌ **${this.matchTitle()} was cancelled by an administrator.**\nReason: ${inlineReason(reason)}`;
    const told = await Promise.all(
      this.match.players.map(async (playerId) => {
        try {
          const user = await this.client.users.fetch(playerId);
          await user.send({ content, allowedMentions: { parse: [] } });
          return true;
        } catch (error) {
          console.log(
            `Could not tell player ${playerId} why match ${this.match.id} was cancelled:`,
            error instanceof Error ? error.message : String(error),
          );
          return false;
        }
      }),
    );
    this.toldReason = told.filter(Boolean).length;
  }

  private async updatePlayerNotifications(): Promise<void> {
    if (this.cancelReason !== null) await this.tellCancelReason(this.cancelReason);
    if (this.playerNotificationMessages.size === 0) {
      return;
    }

    console.log(`Updating ${this.playerNotificationMessages.size} player notification messages with match status`);

    for (const [playerId, message] of this.playerNotificationMessages) {
      try {
        await this.updatePlayerNotificationWithStatus(playerId, message);
        console.log(`Updated notification message for player ${playerId} with match status`);
      } catch (error) {
        console.log(
          `Could not update notification message for player ${playerId}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    this.playerNotificationMessages.clear();
  }

  private async buildMatchNotificationMessage(
    playerId: string | null,
  ): Promise<{ content: string; embeds: EmbedBuilder[] }> {
    let statusTitle: string;
    let statusDescription: string;
    let statusColor: number;
    let result = '';

    if (this.match.state === MatchState.COMPLETED) {
      // The winner is stored on the match (set by the votes or by forceResult).
      const winningTeam = this.match.winningTeam;
      if (winningTeam === 1 || winningTeam === 2) {
        if (playerId) {
          // Player-specific message
          const winnerTeam = winningTeam === 1 ? this.match.teams.team1 : this.match.teams.team2;
          const isWinner = winnerTeam.includes(playerId);

          if (isWinner) {
            statusTitle = 'Match Won! 🎉';
            statusDescription = `Congratulations! You won the match!`;
            statusColor = 0x00ff00; // Green
          } else {
            statusTitle = 'Match Lost 😞';
            statusDescription = `You lost the match. Better luck next time!`;
            statusColor = 0xff0000; // Red
          }
        } else {
          // Results channel message
          statusTitle = 'Match Completed 🏆';
          statusDescription = `${this.matchTitle()} has finished!`;
          statusColor = 0xffd700; // Gold
        }
        result = `${this.winnerText(winningTeam)} won`;
      } else {
        // Fallback if the winner is unknown (should not happen)
        if (playerId) {
          statusTitle = 'Match Completed ✅';
          statusDescription = `Your match has been completed.`;
        } else {
          statusTitle = 'Match Completed ✅';
          statusDescription = `${this.matchTitle()} has finished!`;
        }
        statusColor = 0x0099ff; // Blue
        result = 'Match completed';
      }
    } else if (this.match.state === MatchState.CANCELLED) {
      if (playerId) {
        statusTitle = 'Match Cancelled ❌';
        statusDescription = `Your match was cancelled.`;
      } else {
        statusTitle = 'Match Cancelled ❌';
        statusDescription = `${this.matchTitle()} was cancelled.`;
      }
      statusColor = 0xffa500; // Orange
      result = 'Match cancelled';
    } else {
      if (playerId) {
        statusTitle = 'Match Closed';
        statusDescription = `Your match has been closed.`;
      } else {
        statusTitle = 'Match Closed';
        statusDescription = `${this.matchTitle()} has been closed.`;
      }
      statusColor = 0x808080; // Grey
      result = 'Match closed';
    }

    const embed = new EmbedBuilder()
      .setTitle(statusTitle)
      .setDescription(statusDescription)
      .addFields(
        { name: 'Match ID', value: this.match.id.slice(0, 8), inline: true },
        { name: 'Map', value: this.match.map ? inlineMap(this.match.map) : this.undecidedMapText(), inline: true },
        { name: 'Result', value: result, inline: true },
        { name: this.teamLabel(1), value: formatPlayerList(this.lineup(1)), inline: true },
        { name: this.teamLabel(2), value: formatPlayerList(this.lineup(2)), inline: true },
      )
      .setColor(statusColor)
      .setTimestamp();

    const content = playerId ? `**Match History**` : ``;
    return { content, embeds: [embed] };
  }

  private async updatePlayerNotificationWithStatus(playerId: string, message: any): Promise<void> {
    const messageData = await this.buildMatchNotificationMessage(playerId);
    await message.edit(messageData);
  }

  private async postToResultsChannel(): Promise<void> {
    if (!this.resultsChannel) {
      return; // No results channel available
    }

    try {
      const messageData = await this.buildMatchNotificationMessage(null);
      await this.resultsChannel.send({ ...messageData, allowedMentions: { parse: [] } });
      console.log(`Posted match result to results channel for match ${this.match.id}`);
    } catch (error) {
      console.error(`Error posting result to results channel for match ${this.match.id}:`, error);
    }
  }

  static async cleanupMatchChannels(
    guild: Guild,
    match: {
      matchId: string;
      discordChannelId: string | null;
      discordVoiceChannel1Id: string | null;
      discordVoiceChannel2Id: string | null;
    },
  ): Promise<number> {
    let deletedChannels = 0;

    try {
      // Delete text channel
      if (match.discordChannelId) {
        try {
          const textChannel = await guild.channels.fetch(match.discordChannelId);
          if (textChannel) {
            await textChannel.delete();
            deletedChannels++;
            console.log(`Deleted text channel ${match.discordChannelId} for match ${match.matchId}`);
          }
        } catch (error) {
          console.log(`Text channel ${match.discordChannelId} no longer exists`);
        }
      }

      // Delete voice channel 1
      if (match.discordVoiceChannel1Id) {
        try {
          const voiceChannel1 = await guild.channels.fetch(match.discordVoiceChannel1Id);
          if (voiceChannel1) {
            await voiceChannel1.delete();
            deletedChannels++;
            console.log(`Deleted voice channel 1 ${match.discordVoiceChannel1Id} for match ${match.matchId}`);
          }
        } catch (error) {
          console.log(`Voice channel 1 ${match.discordVoiceChannel1Id} no longer exists`);
        }
      }

      // Delete voice channel 2
      if (match.discordVoiceChannel2Id) {
        try {
          const voiceChannel2 = await guild.channels.fetch(match.discordVoiceChannel2Id);
          if (voiceChannel2) {
            await voiceChannel2.delete();
            deletedChannels++;
            console.log(`Deleted voice channel 2 ${match.discordVoiceChannel2Id} for match ${match.matchId}`);
          }
        } catch (error) {
          console.log(`Voice channel 2 ${match.discordVoiceChannel2Id} no longer exists`);
        }
      }
    } catch (error) {
      console.error(`Error deleting channels for match ${match.matchId}:`, error);
    }

    return deletedChannels;
  }
}
