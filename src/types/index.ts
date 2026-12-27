import type { MapSelectionConfig } from '../services/map_selection';
import type { SettingsOverrides } from '../tournament/types';
import type { TeamSizeMode } from '../tournament/service/team_size';

export interface IPlayer {
  discordId: string;
  username: string;
  displayName?: string;
  currentQueues: string[];
  currentMatch: string | null;
  /**
   * Queue penalty state (see services/queue_penalties.ts). All optional: absent means "no block, no misses", which
   * is what a player stored before these fields existed has.
   */
  /** Until when the player may not join any queue; null/absent or in the past: not blocked. */
  queueBlockedUntil?: Date | null;
  /** Why the player is blocked; only meaningful while queueBlockedUntil is in the future. */
  queueBlockReason?: QueueBlockReason | null;
  /** How many ready-ups the player missed in a row (the row ends after a day without a miss). */
  readyMisses?: number;
  /** When the player last missed a ready-up. */
  lastReadyMissAt?: Date | null;
}

/**
 * Why a player is kept out of the queues for a while.
 * - 'ready_miss': they did not ready up in time (escalating ban)
 * - 'match_cancelled': their match was cancelled by its players or ran into the vote timeout (short cooldown)
 */
export type QueueBlockReason = 'ready_miss' | 'match_cancelled';

export interface IGamemode {
  id: string;
  displayName: string;
  discordCategoryId?: string;
}

export interface IQueue {
  id: string;
  gamemodeId: string;
  displayName: string;
  mapPool: string[];
  playerCount: number;
  matchmakingAlgorithm: string;
  discordChannelId?: string;
  players: string[];
  disabled?: boolean;
  /** How the map of a match is decided, see QueueConfig.mapSelection. */
  mapSelection?: Partial<MapSelectionConfig>;
}

export interface IMatch {
  id: string;
  queueId: string;
  gamemodeId: string;
  players: string[];
  teams: {
    team1: string[];
    team2: string[];
  };
  /**
   * The map that is played. Null while it is not decided: a match whose map is banned or voted for (see
   * `mapSelection`) only gets it at the end of the map-selection phase.
   */
  map: string | null;
  state: MatchState;
  discordChannelId: string | null;
  discordVoiceChannel1Id: string | null;
  discordVoiceChannel2Id: string | null;
  readyPlayers: string[];
  votes: {
    team1: string[];
    team2: string[];
    cancel: string[];
  };
  createdAt: Date;
  startedAt: Date | null;
  updatedAt: Date;
  /**
   * How the match ended. Set when the match reaches COMPLETED or CANCELLED and kept when the state moves on to
   * CLOSED, so that the outcome of a closed match is not lost. Null/absent while the match is undecided.
   */
  outcome?: MatchOutcome | null;
  /** The winner of a completed match; null/absent otherwise. */
  winningTeam?: 1 | 2 | null;
  /** Where the result of a completed match came from; null/absent otherwise. */
  resultSource?: MatchResultSource | null;
  /** Discord id of who forced the result, if known. In memory only: the MatchResult of a tournament game stores it. */
  forcedBy?: string | null;
  /**
   * Tournament context, see MatchContext. All null/absent for a queue match. A tournament match has no queue: its
   * `queueId` is a synthetic id (see tournamentQueueId), never the id of a real queue.
   */
  tournamentId?: string | null;
  encounterId?: string | null;
  gameNumber?: number | null;
  /**
   * The maps the map of this match is selected from by ban or vote. Absent for a match whose map was picked when it
   * was created ('random' map selection), which is every match stored before the map selection existed.
   */
  mapPool?: string[];
  /** What happened in the map selection so far. Absent like `mapPool`. */
  mapSelection?: IMatchMapSelection | null;
}

/** One map taken out of the pool during a map ban. */
export interface IMapBan {
  map: string;
  /** The team the ban counts for. */
  team: 1 | 2;
  /** Discord id of who banned; null for an automatic ban. */
  by: string | null;
  at: Date;
  /** True: the team did not ban in time, so a random map was banned for it. */
  auto: boolean;
}

/** A player's vote for a map (their last one). */
export interface IMapVote {
  player: string;
  map: string;
}

/** The map selection of a match as it is stored: on the Match while it runs, and on the MatchResult. */
export interface IMatchMapSelection {
  mode: 'ban' | 'vote';
  /** 'ban': the bans so far, oldest first. */
  bans: IMapBan[];
  /** 'vote': the votes so far. */
  votes: IMapVote[];
  /** 'ban': the team that had the first ban. Absent until the phase has started. */
  firstBanTeam?: 1 | 2;
}

/** What a MatchResult keeps of the map selection: the pool it started with and what the players did. */
export interface IMatchResultMapSelection extends IMatchMapSelection {
  pool: string[];
}

/**
 * Links a match (and its result) to the tournament encounter it is a game of. An encounter is "team A vs team B,
 * best of N" and spawns one match per game.
 */
export interface MatchContext {
  tournamentId?: string | null;
  encounterId?: string | null;
  /** 1-based number of the game within the encounter. */
  gameNumber?: number | null;
}

/**
 * The `queueId` of a match that belongs to a tournament instead of a queue. `queueId` stays a required string
 * everywhere (schemas, exports, results webhook); the prefix cannot collide with a configured queue id as long as
 * those contain no colon.
 */
export const TOURNAMENT_QUEUE_ID_PREFIX = 'tournament:';
export const tournamentQueueId = (tournamentId: string): string => `${TOURNAMENT_QUEUE_ID_PREFIX}${tournamentId}`;

export type MatchOutcome = 'completed' | 'cancelled';

/** 'votes': the players voted. 'forced': set directly through MatchHandler.forceResult (admin, tournament council). */
export type MatchResultSource = 'votes' | 'forced';

export interface IMatchResult {
  matchId: string;
  gamemodeId: string;
  queueId: string;
  winningTeam: 1 | 2;
  map: string;
  teams: {
    team1: string[];
    team2: string[];
  };
  players: string[];
  displayNames: { [discordId: string]: string };
  startedAt: Date;
  completedAt: Date;
  /** Where the result came from. Absent on results stored before this field existed (those were all 'votes'). */
  resultSource?: MatchResultSource | null;
  /** Tournament context, copied from the match. Absent for a queue match. */
  tournamentId?: string | null;
  encounterId?: string | null;
  gameNumber?: number | null;
  /**
   * false: the result does not count for the ratings, the win counts and the tier list (a game of an unrated
   * tournament). Absent or true: an ordinary rated result; no queue result has this field.
   */
  rated?: boolean | null;
  /**
   * Tournament results only: whether the tournament has taken the result into its log. Until it has ('pending') and
   * when it has not ('refused', with the reason) the result is stored with `rated: false`.
   */
  acceptance?: 'pending' | 'accepted' | 'refused' | null;
  refusedReason?: string | null;
  /** Tournament results only: Discord id of who forced the result. */
  forcedBy?: string | null;
  /** Corrections made to this result after the fact, oldest first. Absent/empty if it was never corrected. */
  edits?: IMatchResultEdit[];
  /** The map ban or vote that decided `map`. Absent for a match whose map was picked at random. */
  mapSelection?: IMatchResultMapSelection;
}

/** One correction of a stored result (audit trail). */
export interface IMatchResultEdit {
  at: Date;
  /** Discord id of who made the correction. */
  by: string;
  /** The winner before this correction. */
  previousWinningTeam: 1 | 2;
  reason?: string;
}

export interface RatingValue {
  mu: number;
  sigma: number;
}

export interface IRating {
  player: string;
  gamemode: string;
  matchId: string;
  date: Date;
  before: RatingValue;
  after: RatingValue;
  ordinalBefore: number;
  ordinalAfter: number;
  ordinalDiff: number;
}

export enum MatchState {
  INITIAL = 'initial',
  CREATED = 'created',
  READY_UP = 'ready_up',
  /** Everyone is ready and the teams ban or vote the map. Only matches with a 'ban' or 'vote' map selection. */
  MAP_SELECTION = 'map_selection',
  IN_PROGRESS = 'in_progress',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
  CLOSED = 'closed',
}

export enum TeamName {
  TEAM1 = 'Red',
  TEAM2 = 'Blue',
}

export const getTeamName = (teamNumber: 1 | 2): string => {
  return teamNumber === 1 ? TeamName.TEAM1 : TeamName.TEAM2;
};

export interface QueueConfig {
  id: string;
  displayName: string;
  mapPool: string[];
  playerCount: number;
  matchmakingAlgorithm: string;
  /**
   * How the map of a match is decided. Defaults to `{ mode: 'random' }`: the map is picked when the match is
   * created. What is left out takes its default from DEFAULT_MAP_SELECTION_CONFIG (services/map_selection.ts).
   */
  mapSelection?: Partial<MapSelectionConfig>;
}

export type Weekday = 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday';

/** A moment of every week, in the time zone of the weekly tournament. */
export interface WeeklyMoment {
  weekday: Weekday;
  /** 24 hours, `HH:mm`. */
  time: string;
}

/** The self-running weekly tournament of a gamemode: a poll about the time, then the tournament. */
export interface WeeklyConfig {
  /** Off unless this is true. */
  enabled: boolean;
  /** IANA time zone of the times below. Defaults to `tournament.timezone`, else Europe/Berlin. */
  timezone?: string;
  /** When the poll closes. Defaults to Monday 20:00. */
  pollClose?: WeeklyMoment;
  /** The start times players choose from, 1 to 25. Defaults to Friday to Sunday at 19:00, 20:00 and 21:00. */
  slots?: WeeklyMoment[];
  /** Minutes between the close of the poll and the decision. Defaults to 0. */
  lockDelayMinutes?: number;
  /** A time needs enough voters for this many teams, otherwise the week is skipped. Defaults to 4. */
  minTeams?: number;
  /**
   * The older name of `tournament.minRatedMatches`, which is about every vote. Still read when that is not set.
   */
  minRatedMatchesToVote?: number;
  /**
   * When the matches of a voter cannot be counted (the database fails), the decision waits this many minutes and is then
   * made with every vote; the administrators are told. 0 to 1440, defaults to 60. The start of a tournament, where the
   * other votes are counted, waits five minutes at most.
   */
  matchCountPatienceMinutes?: number;
  /** Whether the voters of the winning time are enrolled right away. Defaults to true. */
  autoEnrolVoters?: boolean;
  /** See `tournament.teamSizeMode`, which is the default. */
  teamSizeMode?: TeamSizeMode;
  /** How long before the start check-in opens. Defaults to `tournament.checkinMinutes`, else 15. */
  checkInMinutes?: number;
  /** How long after the start check-in closes. Defaults to `tournament.startGraceMinutes`, else 5. */
  startGraceMinutes?: number;
  /** The name, with `{mode}` (the short name) and `{number}`. Defaults to "{mode} Weekly #{number}". */
  nameTemplate?: string;
}

/** When players are reminded of a tournament by DM. Every list replaces its default. */
export interface ReminderConfig {
  /** Everybody who is signed up: minutes from the start, negative before it. Defaults to -60, -30 and -15. */
  everybody?: number[];
  /** Only who has not checked in: minutes from the start. Defaults to -5, 0 and 2. */
  notCheckedIn?: number[];
  /** Only who has not checked in: minutes before check-in closes. Defaults to 1. */
  beforeClose?: number[];
}

/** What the tournaments of a gamemode start from. Everything is optional. */
export interface GamemodeTournamentConfig {
  /**
   * Whether this gamemode has tournaments at all. Off by default: no channels, no weekly poll, no commands. Switching it
   * off later deletes nothing; switching it on again goes on with what is stored.
   */
  enabled?: boolean;
  /** The gamemode in tournament names ("<short name> Weekly #3"). Defaults to the display name up to " - ". */
  shortName?: string;
  /** IANA time zone the start an administrator types is read in. Defaults to Europe/Berlin. */
  timezone?: string;
  /** How long before the start check-in opens ("early check-in"). 0: at the start. Defaults to 15. */
  checkinMinutes?: number;
  /**
   * How long after the start players can still check in. Then the teams are drawn and the first matches start. 0 to 30,
   * defaults to 5.
   */
  startGraceMinutes?: number;
  /** The reminders by DM. */
  reminders?: ReminderConfig;
  /** Players per team when a tournament is created without a team size, see defaultTeamSize(). */
  teamSize?: number;
  /**
   * 'auto': the sign-up starts with teams of two, and becomes a tournament with teams of three when check-in opens and
   * there are enough players for `minTeams` of them. Needs a queue of each size. Defaults to 'fixed'.
   */
  teamSizeMode?: TeamSizeMode;
  /**
   * Whoever votes or contributes (time poll, maps, council election) needs at least this many rated queue matches in
   * this gamemode; games of tournaments do not count. Against accounts that are only there to vote. The council can
   * change it. 0 to 1000, defaults to 0: everybody may.
   */
  minRatedMatches?: number;
  /** The gamemode level of the tournament settings (src/tournament/settings.ts). */
  settings?: SettingsOverrides;
  /** The weekly tournament. Off by default; needs `enabled` above as well. */
  weekly?: WeeklyConfig;
}

export interface GamemodeConfig {
  id: string;
  pingRole: string | null;
  displayName: string;
  queues: QueueConfig[];
  tournament?: GamemodeTournamentConfig;
}
