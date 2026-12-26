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
  map: string;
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
  /**
   * Tournament context, see MatchContext. All null/absent for a queue match. A tournament match has no queue: its
   * `queueId` is a synthetic id (see tournamentQueueId), never the id of a real queue.
   */
  tournamentId?: string | null;
  encounterId?: string | null;
  gameNumber?: number | null;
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
  /** Corrections made to this result after the fact, oldest first. Absent/empty if it was never corrected. */
  edits?: IMatchResultEdit[];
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
}

export interface GamemodeConfig {
  id: string;
  pingRole: string | null;
  displayName: string;
  queues: QueueConfig[];
}
