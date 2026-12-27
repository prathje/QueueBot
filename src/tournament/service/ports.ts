/**
 * What the tournament layer needs from the rest of the bot to run matches: the match machinery, the players' queue
 * state, the ratings. Passed in (see TournamentGamemode.ports) so that this directory stays free of mongoose and of
 * the queue services; the implementation is src/services/tournament_bridge.ts.
 */
import type { CategoryChannel, TextChannel } from 'discord.js';
import type { MatchEndEvent, MatchExtraAccess, MatchStalledEvent, StandIn } from '../../services/match_handler';

/** How the simulated players of a trial tournament play one game, see sims.ts. */
export interface SimPlan {
  /** Those who do not ready up. */
  notReady: string[];
  /** Those who do not vote for a winner. */
  notVoting: string[];
  /** Who wins when only simulated players play, and after how long. */
  winner: 1 | 2;
  gameMs: number;
}

/** One game of an encounter, to be run as a match. */
export interface TournamentMatchSpec {
  matchId: string;
  tournamentId: string;
  encounterId: string;
  gameNumber: number;
  gamemodeId: string;
  /** The temporary category of the tournament. */
  category: CategoryChannel;
  /** Team A plays as Red (team 1), team B as Blue (team 2). */
  teamA: string[];
  teamB: string[];
  teamNames: [string, string];
  title: string;
  textChannelName: string;
  voiceChannelNames: [string, string];
  mapPool: string[];
  /** The encounter's map selection as the core holds it: `mode` plus whatever the match handler understands. */
  mapSelection: { mode: 'random' | 'ban' | 'vote'; [key: string]: unknown };
  readyTimeoutMs: number;
  /** After this long without a result the council is told; the match stays open. */
  voteTimeoutMs: number;
  /** 'cancel': the match ends with reason 'ready_timeout'. 'wait': it stays open and onStalled is called. */
  onReadyTimeout: 'cancel' | 'wait';
  /** false: the result is stored as unrated and changes no rating. */
  rated: boolean;
  /** The council: sees the text channel and may join both voice channels. */
  extraAccess: MatchExtraAccess[];
  /** The channels stay this long after a result, see LiveMatch.closeSoon. The players are free before that. */
  resultStaysMs: number;
  onEnd(event: MatchEndEvent): void;
  onStalled(event: MatchStalledEvent): void;
  /** The match is closed: its players are free again. */
  onClose(): void;
  /** The voice channels (Red, Blue) of the previous game of this encounter, to go on with. */
  voiceChannelIds?: readonly [string, string];
  /** Right before the voice channels are deleted; 'keep' leaves them to the tournament. Waited for (bounded). */
  onVoiceClosing(channelIds: [string | null, string | null]): Promise<'delete' | 'keep'>;
  /** Only with simulated players among the teams; sim_ports.ts turns it into a simulated match, or into `standIns`. */
  sims?: SimPlan;
  /** Who plays along without an account. They are not in the teams then. */
  standIns?: readonly StandIn[];
}

/** A running tournament match: the part of MatchHandler the tournament layer uses. */
export interface LiveMatch {
  getId(): string;
  getState(): string;
  getMatch(): {
    discordChannelId: string | null;
    discordVoiceChannel1Id: string | null;
    discordVoiceChannel2Id: string | null;
    players: string[];
    outcome?: 'completed' | 'cancelled' | null;
    winningTeam?: 1 | 2 | null;
    resultSource?: 'votes' | 'forced' | null;
    forcedBy?: string | null;
    votes: { team1: string[]; team2: string[] };
    /** When everybody was ready and the map was known; null before. */
    startedAt: Date | null;
  };
  /** Sets the winner; false when the match is not waiting for one (any more). `by` is a Discord id. */
  forceResult(winningTeam: 1 | 2, reason?: string, by?: string): Promise<boolean>;
  forceCancel(reason?: string): Promise<void>;
  /** The match has ended: it does not stay for scores any longer, only as long as it takes to read the result. */
  closeSoon(): void;
  setExtraAccess(extra: readonly MatchExtraAccess[]): Promise<boolean>;
  /** A player left while the game goes on: a vote they cast stands, they cast no other. Only while it is played. */
  retirePlayer(playerId: string): boolean;
  /** Takes a retirePlayer back: they may vote again. */
  restorePlayer(playerId: string): boolean;
  getRetiredPlayers(): string[];
  /** Only in a match with simulated players: who they are, and the votes with theirs. */
  getStandIns?(): { players: string[]; votes: { team1: string[]; team2: string[] } };
  /** Lets a simulated player vote, or not. */
  setStandInVotes?(playerId: string, votes: boolean): Promise<void>;
}

/** A stored result of a tournament game (a MatchResult with a tournament context). */
export interface StoredGameResult {
  matchId: string;
  encounterId: string;
  gameNumber: number;
  winningTeam: 1 | 2;
  resultSource: 'votes' | 'forced';
  /** Discord id of who forced it. */
  forcedBy?: string;
}

/** What the log says now about a game whose match has a stored result, see TournamentPorts.correctResults. */
export interface LoggedGame {
  matchId: string;
  /** null: the log has no result of this match (any more). */
  winningTeam: 1 | 2 | null;
  rated: boolean;
  /** Who decided it that way, for the audit trail of the stored result. */
  by: string;
  reason?: string;
}

/** A game in the log that was played in a match, see TournamentPorts.restoreResults. */
export interface AcceptedGame {
  matchId: string;
  winningTeam: 1 | 2;
  rated: boolean;
  /** When the log got the result. */
  at: number;
  /** Discord id of who forced it. */
  forcedBy?: string;
  /** See ResultVerdict. */
  test?: true;
}

/** What becomes of a stored result: it counts for the tournament (and the ratings, if those are on), or not at all. */
export type ResultVerdict =
  /** `test`: from a tournament with simulated players; it is not sent to the results webhook. */
  { accepted: true; rated: boolean; test?: true } | { accepted: false; reason: string };

export interface TournamentPorts {
  /**
   * Creates the match (channels, ready-up) and marks its players as being in it. Rejects when it could not be set
   * up; nothing is left behind then and no callback is called.
   */
  createMatch(spec: TournamentMatchSpec): Promise<LiveMatch>;
  /** Whether the player is in a match right now, of a queue or of a tournament. */
  isInMatch(playerId: string): boolean;
  /**
   * Makes exactly these players the ones the tournament keeps out of the queues: who is new is taken out of the
   * queues they wait in, who is no longer listed is free again. `byCouncil`: those of them the council locked, who have
   * nothing to play themselves.
   */
  syncQueueBlock(
    tournament: { id: string; name: string },
    playerIds: readonly string[],
    byCouncil?: readonly string[],
  ): Promise<void>;
  /** Rating ordinal of each player in this gamemode; a player without a rating is left out. */
  ratingOrdinals(playerIds: readonly string[]): Promise<Map<string, number>>;
  /**
   * How many rated queue matches (no tournament games) the player played in this gamemode; counting stops at `atMost`.
   */
  ratedQueueMatches(playerId: string, atMost: number): Promise<number>;
  /**
   * The stored results of this tournament's games that were not settled yet, oldest first. Used to recover after a
   * crash. A result that was accepted or refused once is never in here again, whatever happens to the log later.
   */
  storedResults(tournamentId: string): Promise<StoredGameResult[]>;
  /**
   * Says what becomes of the stored result of a match. Until then it is stored as unrated; accepted, it is rated (and
   * posted to the results webhook) in the background, refused it is marked and never offered again. Does nothing for
   * a result that is not stored or already settled. Rejects when that could not be stored: ask again.
   */
  settleResult(matchId: string, verdict: ResultVerdict): Promise<void>;
  /**
   * Brings the stored results in line with what the council made of them: another winner (kept in the result's audit
   * trail), a result that was taken back (not rated any more) or counts again. Only results that were settled are
   * touched. When a rated one changed, all ratings of the gamemode are computed again, in the background. Repeating
   * it changes nothing. Returns how many results changed; rejects when that could not be stored: ask again.
   */
  correctResults(tournamentId: string, games: readonly LoggedGame[]): Promise<number>;
  /**
   * Stores the results that are missing: the database refused them, and the bot died before they could be stored after
   * all. They count like any accepted result. To be called when every result that is only late has been settled.
   * Rejects when that could not be stored: ask again.
   */
  restoreResults(tournamentId: string, games: readonly AcceptedGame[]): Promise<void>;
  /**
   * Computes the ratings again, in the background, if an update of them failed before. Called with every tick; does
   * nothing when they are up to date.
   */
  refreshRatings(): void;
  /** Resolves when the background work of settled results (the ratings) is done. */
  drain(): Promise<void>;
  /** The gamemode's results channel, null when it has none. */
  resultsChannel(): TextChannel | null;
}
