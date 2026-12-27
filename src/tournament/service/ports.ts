/**
 * What the tournament layer needs from the rest of the bot to run matches: the match machinery, the players' queue
 * state, the ratings. Passed in (see TournamentGamemode.ports) so that this directory stays free of mongoose and of
 * the queue services; the implementation is src/services/tournament_bridge.ts.
 */
import type { CategoryChannel, TextChannel } from 'discord.js';
import type { MatchEndEvent, MatchExtraAccess, MatchStalledEvent } from '../../services/match_handler';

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
  onEnd(event: MatchEndEvent): void;
  onStalled(event: MatchStalledEvent): void;
  /** The match is closed: its players are free again. */
  onClose(): void;
}

/** A running tournament match: the part of MatchHandler the tournament layer uses. */
export interface LiveMatch {
  getId(): string;
  getState(): string;
  getMatch(): {
    discordChannelId: string | null;
    players: string[];
    outcome?: 'completed' | 'cancelled' | null;
    winningTeam?: 1 | 2 | null;
    resultSource?: 'votes' | 'forced' | null;
  };
  forceCancel(reason?: string): Promise<void>;
  setExtraAccess(extra: readonly MatchExtraAccess[]): Promise<boolean>;
}

/** A stored result of a tournament game (a MatchResult with a tournament context). */
export interface StoredGameResult {
  matchId: string;
  encounterId: string;
  gameNumber: number;
  winningTeam: 1 | 2;
  resultSource: 'votes' | 'forced';
}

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
   * queues they wait in, who is no longer listed is free again.
   */
  syncQueueBlock(tournament: { id: string; name: string }, playerIds: readonly string[]): Promise<void>;
  /** Rating ordinal of each player in this gamemode; a player without a rating is left out. */
  ratingOrdinals(playerIds: readonly string[]): Promise<Map<string, number>>;
  /** The results of this tournament's games that are stored, oldest first. Used to recover after a crash. */
  storedResults(tournamentId: string): Promise<StoredGameResult[]>;
  /** The gamemode's results channel, null when it has none. */
  resultsChannel(): TextChannel | null;
}
