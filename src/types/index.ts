export interface IPlayer {
  discordId: string;
  username: string;
  displayName?: string;
  currentQueues: string[];
  currentMatch: string | null;
}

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
}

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
