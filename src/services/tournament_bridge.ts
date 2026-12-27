/**
 * What a running tournament needs from the rest of the bot (the tournament layer's `TournamentPorts`), for one
 * gamemode: matches like the queues make them (MatchHandler, with the players marked as being in the match), the
 * block that keeps participants out of the queues, the ratings for the draft, and the stored results.
 *
 * The tournament layer itself (src/tournament/service) knows nothing of mongoose or of the queue services; this
 * file is the one place where the two meet.
 */
import { Client, Guild, TextChannel } from 'discord.js';
import { ordinal } from 'openskill';
import { Match } from '../models/Match';
import { MatchResult } from '../models/MatchResult';
import type {
  AcceptedGame,
  LiveMatch,
  LoggedGame,
  ResultVerdict,
  StoredGameResult,
  TournamentMatchSpec,
  TournamentPorts,
} from '../tournament/service/ports';
import { withTimeout } from '../utils/timeout';
import { IMatch, IMatchResult, MatchState, tournamentQueueId } from '../types';
import { alertAdmins } from './admin_alerts';
import { MatchHandler, MatchMapSelectionOptions, UNDECIDED_MAP } from './match_handler';
import { PlayerService } from './players';
import type { RatingService } from './rating';
import { postMatchResultToWebhook } from './results_webhook';

/** The rating update of one result may take this long before the next one is started. */
const RATING_TIMEOUT_MS = 30 * 1000;
/** ... and computing all of them again this long. */
const RECOMPUTE_TIMEOUT_MS = 5 * 60 * 1000;
/** The `refusedReason` of a result that counted until the council took it back. */
const TAKEN_BACK = 'taken back by the council';

export interface TournamentBridgeOptions {
  client: Client;
  guild: Guild;
  gamemodeId: string;
  ratingService: RatingService;
  /** The gamemode's results channel, asked for when it is needed (it can be recreated). */
  resultsChannel: () => TextChannel | null;
  /** What a completed, stored result goes through: the gamemode's rating update and leaderboard. Rejects if it fails. */
  onMatchResult: (result: IMatchResult) => Promise<void>;
  /** Computes all ratings of the gamemode again from the stored results (one of them was corrected). */
  recomputeRatings: () => Promise<void>;
}

export class TournamentBridge implements TournamentPorts {
  private readonly playerService = PlayerService.getInstance();
  /** The tournament matches of this gamemode that are not closed yet, by match id. */
  private readonly live = new Map<string, MatchHandler>();
  /** The rating updates of accepted results, one after the other. Never rejects. */
  private background: Promise<void> = Promise.resolve();
  /** Something that is rated has changed and the ratings do not know it yet. */
  private ratingsOutdated = false;
  private recomputeQueued = false;
  /** The last attempt failed: the administrators know. */
  private recomputeFailed = false;
  /** Results the database did not take, by match id: they are saved when they are settled. */
  private readonly unsaved = new Map<string, { save(): Promise<unknown> }>();
  /** Matches of the log that are not stored at all: the administrators know. */
  private readonly lost = new Set<string>();
  /** Accepted results whose rating update was not started, because the database failed at that moment. */
  private readonly unrated = new Set<string>();

  constructor(private readonly options: TournamentBridgeOptions) {}

  /** The live tournament matches, for /match_force_result and /match_cancel. */
  getLiveMatches(): MatchHandler[] {
    return [...this.live.values()];
  }

  async createMatch(spec: TournamentMatchSpec): Promise<LiveMatch> {
    const { client, guild } = this.options;
    const players = [...spec.teamA, ...spec.teamB];
    const match: IMatch = {
      id: spec.matchId,
      // Not the id of a queue: nothing that goes by queue (recent maps, auto-join) ever sees a tournament match.
      queueId: tournamentQueueId(spec.tournamentId),
      gamemodeId: spec.gamemodeId,
      players,
      teams: { team1: [...spec.teamA], team2: [...spec.teamB] },
      map: null,
      mapPool: [...spec.mapPool],
      state: MatchState.INITIAL,
      discordChannelId: null,
      discordVoiceChannel1Id: null,
      discordVoiceChannel2Id: null,
      readyPlayers: [],
      votes: { team1: [], team2: [], cancel: [] },
      createdAt: new Date(),
      startedAt: null,
      updatedAt: new Date(),
      tournamentId: spec.tournamentId,
      encounterId: spec.encounterId,
      gameNumber: spec.gameNumber,
    };

    // What the match reports while it is being set up is passed on once it is, and dropped when it never is: the
    // caller hears of a match that could not be created from the rejection, and only from that.
    let created = false;
    const early: Array<() => void> = [];
    const report = (call: () => void): void => {
      if (created) call();
      else early.push(call);
    };

    let handler: MatchHandler | null = null;
    try {
      // Everybody is known to the player service (a tournament player may never have joined a queue).
      for (const playerId of players) {
        if (await this.playerService.getPlayer(playerId)) continue;
        const user = await client.users.fetch(playerId);
        await this.playerService.getOrCreatePlayer(playerId, user.username);
      }
      // Like a queue match: out of every queue, and marked as being in this match (all the usual guards apply).
      await this.playerService.onPlayersFoundMatch(players, match.id);

      const mapSelection = { ...spec.mapSelection } as unknown as Partial<MatchMapSelectionOptions>;
      if (mapSelection.mode === 'ban' && (mapSelection.firstBan ?? 'lowerRated') === 'lowerRated') {
        mapSelection.lowerRatedTeam = await this.lowerRatedTeam(match.teams);
      }

      handler = new MatchHandler({
        client,
        guild,
        category: spec.category,
        match,
        resultsChannel: this.options.resultsChannel(),
        // No auto-join: a tournament player goes back to the tournament, not into a queue.
        onPlayersJoinQueue: null,
        onMatchClose: (matchId) => {
          this.live.delete(matchId);
          report(() => spec.onClose());
        },
        // Whether the result counts is for the tournament to say: settleResult rates it.
        resultNeedsAcceptance: true,
        onResultNotStored: (result) => void this.unsaved.set(match.id, result),
        // No queue penalty ever follows from a tournament match: the event only goes to the tournament.
        onMatchEnd: (event) => report(() => spec.onEnd(event)),
        onStalled: (event) => report(() => spec.onStalled(event)),
        // The tournament tells its players itself, once, when the match is there.
        notifyPlayers: false,
        display: {
          title: spec.title,
          textChannelName: spec.textChannelName,
          voiceChannelNames: spec.voiceChannelNames,
          teamNames: spec.teamNames,
        },
        extraAccess: spec.extraAccess,
        ...(spec.voiceChannelIds ? { voiceChannelIds: spec.voiceChannelIds } : {}),
        onVoiceClosing: (channelIds) => spec.onVoiceClosing(channelIds),
        rated: spec.rated,
        ...(spec.standIns ? { standIns: spec.standIns } : {}),
        options: {
          readyTimeoutMs: spec.readyTimeoutMs,
          voteTimeoutMs: spec.voteTimeoutMs,
          resultStaysMs: spec.resultStaysMs,
          onReadyTimeout: spec.onReadyTimeout,
          // A game without a result is never cancelled by the clock: the council decides.
          onVoteTimeout: 'wait',
          allowCancelVote: false,
          postCancelledToResultsChannel: false,
          mapSelection,
        },
      });
      this.live.set(match.id, handler);
      await handler.initialize();
      created = true;
      for (const call of early) call();
      return handler;
    } catch (error) {
      console.error(
        `TOURNAMENT MATCH CREATION FAILED: match ${match.id} (${spec.title}) could not be set up, rolling it back:`,
        error,
      );
      this.live.delete(match.id);
      if (handler) {
        try {
          await handler.forceCancel('The match could not be set up');
        } catch (cancelError) {
          console.error(`Error cancelling tournament match ${match.id} during rollback:`, cancelError);
        }
      }
      // Whatever happened above, nobody may stay locked in a match that does not exist.
      for (const playerId of players) {
        try {
          await this.playerService.clearPlayerMatch(playerId, match.id);
        } catch (clearError) {
          console.error(`Error releasing player ${playerId} from match ${match.id}:`, clearError);
          this.playerService.forgetPlayerMatch(playerId, match.id);
        }
      }
      throw error;
    }
  }

  private async lowerRatedTeam(teams: { team1: string[]; team2: string[] }): Promise<1 | 2 | null> {
    // A team of stand-ins only has no ratings.
    if (teams.team1.length === 0 || teams.team2.length === 0) return null;
    try {
      const { ratingService } = this.options;
      const ratings = (players: string[]) => Promise.all(players.map((id) => ratingService.getPlayerRating(id)));
      const [team1Wins, team2Wins] = await ratingService.predictWin([
        await ratings(teams.team1),
        await ratings(teams.team2),
      ]);
      if (!Number.isFinite(team1Wins) || !Number.isFinite(team2Wins) || team1Wins === team2Wins) return null;
      return team1Wins < team2Wins ? 1 : 2;
    } catch (error) {
      console.error('Error comparing the team ratings, the first map ban is drawn at random:', error);
      return null;
    }
  }

  /** The tournament that keeps this player out of the queues right now, if any. */
  queueBlockOf(playerId: string): { tournamentId: string; tournamentName: string } | null {
    return this.playerService.getTournamentBlock(playerId);
  }

  isInMatch(playerId: string): boolean {
    return this.playerService.isPlayerInMatch(playerId);
  }

  async syncQueueBlock(
    tournament: { id: string; name: string },
    playerIds: readonly string[],
    byCouncil: readonly string[] = [],
  ): Promise<void> {
    const wanted = new Set(playerIds);
    const blocked = this.playerService.getTournamentBlockedPlayers(tournament.id);
    const released = blocked.filter((id) => !wanted.has(id));
    if (released.length > 0) this.playerService.clearTournamentBlock(released, tournament.id);
    const block = { tournamentId: tournament.id, tournamentName: tournament.name };
    const current = new Map(blocked.map((id) => [id, this.playerService.getTournamentBlock(id, tournament.id)]));
    // Also when only the reason is another one now: the player is told it.
    const changed = (id: string): boolean =>
      !current.get(id) || (current.get(id)?.byCouncil === true) !== byCouncil.includes(id);
    const [own, hand] = [false, true].map((locked) =>
      playerIds.filter((id) => byCouncil.includes(id) === locked && changed(id)),
    );
    if (own.length > 0) await this.playerService.setTournamentBlock(own, block);
    if (hand.length > 0) await this.playerService.setTournamentBlock(hand, { ...block, byCouncil: true });
  }

  async ratingOrdinals(playerIds: readonly string[]): Promise<Map<string, number>> {
    const ordinals = new Map<string, number>();
    for (const playerId of playerIds) {
      // A player who never played has no history: they are a newcomer, not a player with the default rating.
      const history = await this.options.ratingService.getPlayerRatingHistory(playerId, 1);
      if (history.length === 0) continue;
      ordinals.set(playerId, ordinal(await this.options.ratingService.getPlayerRating(playerId)));
    }
    return ordinals;
  }

  async ratedQueueMatches(playerId: string, atMost: number): Promise<number> {
    const found = await MatchResult.find({
      gamemodeId: this.options.gamemodeId,
      players: playerId,
      rated: { $ne: false },
      tournamentId: null,
    })
      .limit(atMost)
      .lean();
    return found.length;
  }

  async storedResults(tournamentId: string): Promise<StoredGameResult[]> {
    const results = await MatchResult.find({
      tournamentId,
      acceptance: { $nin: ['accepted', 'refused'] },
    }).sort({ completedAt: 1 });
    const stored: StoredGameResult[] = [];
    for (const result of results) {
      if (!result.encounterId || typeof result.gameNumber !== 'number') continue;
      if (result.winningTeam !== 1 && result.winningTeam !== 2) continue;
      stored.push({
        matchId: result.matchId,
        encounterId: result.encounterId,
        gameNumber: result.gameNumber,
        winningTeam: result.winningTeam,
        resultSource: result.resultSource === 'forced' ? 'forced' : 'votes',
        ...(result.forcedBy ? { forcedBy: result.forcedBy } : {}),
      });
    }
    return stored;
  }

  /**
   * See TournamentPorts. The mark is stored before the ratings are touched: should the bot die in between, the result
   * is an ordinary rated one, and the ratings are computed again from the results at the next start.
   */
  async settleResult(matchId: string, verdict: ResultVerdict): Promise<void> {
    let stored = await MatchResult.findOne({ matchId });
    const unsaved = this.unsaved.get(matchId);
    if (!stored && unsaved) {
      await unsaved.save();
      stored = await MatchResult.findOne({ matchId });
    }
    this.unsaved.delete(matchId);
    if (stored?.acceptance === 'accepted' && this.unrated.delete(matchId)) {
      // An attempt before this one got as far as the mark, and then the database failed.
      this.ratingsOutdated = true;
      this.recomputeLater();
      return;
    }
    if (!stored || stored.acceptance === 'accepted' || stored.acceptance === 'refused') return;
    if (!verdict.accepted) {
      await MatchResult.updateOne(
        { matchId },
        { $set: { acceptance: 'refused', refusedReason: verdict.reason.slice(0, 500), rated: false } },
      );
      console.log(`Result of tournament match ${matchId} refused, it is not rated: ${verdict.reason}`);
      return;
    }
    // Stored by an older version of the bot, which rated (and posted) every result right away.
    const isNew = stored.acceptance === 'pending';
    if (isNew && verdict.rated) this.unrated.add(matchId);
    await MatchResult.updateOne(
      { matchId },
      { $set: { acceptance: 'accepted' }, ...(verdict.rated ? { $unset: { rated: 1 } } : {}) },
    );
    if (!isNew) return;
    const settled = await MatchResult.findOne({ matchId });
    if (!settled) return;
    // The ratings build on each other in the order in which the matches ended. One that comes late (the store was
    // down, the bot was) cannot simply be added at the end.
    const isLate =
      verdict.rated &&
      (await MatchResult.findOne({
        gamemodeId: this.options.gamemodeId,
        rated: { $ne: false },
        matchId: { $ne: matchId },
        completedAt: { $gte: settled.completedAt },
      })) !== null;
    this.unrated.delete(matchId);
    this.background = this.background.then(async () => {
      if (!verdict.test) void postMatchResultToWebhook(settled);
      if (isLate) return;
      try {
        await withTimeout(this.options.onMatchResult(settled), RATING_TIMEOUT_MS, `the rating update of ${matchId}`);
      } catch (error) {
        this.ratingsOutdated = true;
        console.error(`Error updating the ratings after tournament match ${matchId}:`, error);
        alertAdmins(`RATINGS NOT UPDATED after tournament match ${matchId.slice(0, 8)}; it is tried again`, error);
      }
    });
    if (isLate) {
      this.ratingsOutdated = true;
      this.recomputeLater();
    }
  }

  /** See TournamentPorts. The corrected results are stored first; the start of the bot computes the ratings anyway. */
  async correctResults(tournamentId: string, games: readonly LoggedGame[]): Promise<number> {
    const logged = new Map(games.map((game) => [game.matchId, game]));
    let changed = 0;
    for (const stored of await MatchResult.find({ tournamentId })) {
      const game = logged.get(stored.matchId);
      if (!game) continue;
      const counts = stored.acceptance === 'accepted';
      // Refused for another reason than the council taking it back: that verdict is final.
      const takenBack = stored.acceptance === 'refused' && stored.refusedReason === TAKEN_BACK;
      if (!counts && !takenBack) continue;
      if (game.winningTeam === null ? takenBack : counts && stored.winningTeam === game.winningTeam) continue;
      const edits = [
        ...(stored.edits ?? []).map((edit) => ({
          at: edit.at,
          by: edit.by,
          previousWinningTeam: edit.previousWinningTeam,
          ...(edit.reason ? { reason: edit.reason } : {}),
        })),
        {
          at: new Date(),
          by: game.by,
          previousWinningTeam: stored.winningTeam,
          ...(game.reason ? { reason: game.reason.slice(0, 500) } : {}),
        },
      ];
      // Whether it was rated or is now: what it hangs on may be gone from the log. Noted first: a write whose answer is
      // lost may have arrived.
      if (game.rated || (counts && stored.rated !== false)) this.ratingsOutdated = true;
      if (game.winningTeam === null) {
        await MatchResult.updateOne(
          { matchId: stored.matchId },
          { $set: { acceptance: 'refused', refusedReason: TAKEN_BACK, rated: false, edits } },
        );
      } else {
        await MatchResult.updateOne(
          { matchId: stored.matchId },
          {
            $set: { acceptance: 'accepted', winningTeam: game.winningTeam, edits },
            $unset: { refusedReason: 1, ...(game.rated ? { rated: 1 } : {}) },
          },
        );
      }
      console.log(
        `Result of tournament match ${stored.matchId} corrected by ${game.by}: ${game.winningTeam ?? 'none'}`,
      );
      changed++;
    }
    // Also when an earlier call stored a correction and then failed on the next result.
    this.refreshRatings();
    return changed;
  }

  /** See TournamentPorts. Who played is on the match, which was stored when it was made; who won is what the log says. */
  async restoreResults(tournamentId: string, games: readonly AcceptedGame[]): Promise<void> {
    const known = new Set((await MatchResult.find({ tournamentId })).map((result) => result.matchId));
    for (const game of games) {
      const { matchId } = game;
      if (known.has(matchId) || this.lost.has(matchId)) continue;
      const match = await Match.findOne({ matchId });
      if (!match) {
        // Nothing says who played. Not asked again, and nothing waits for it.
        this.lost.add(matchId);
        console.error(`The result of tournament match ${matchId} is not stored, and neither is the match`);
        alertAdmins(`RESULT LOST: tournament match ${matchId.slice(0, 8)} counts for the tournament but is not rated`);
        continue;
      }
      const { team1, team2 } = match.teams;
      const players = [...team1, ...team2];
      const displayNames: Record<string, string> = {};
      for (const playerId of players) {
        displayNames[playerId] = (await this.playerService.getPlayer(playerId))?.username ?? playerId;
      }
      const completedAt = new Date(game.at);
      const { mode, bans, votes, firstBanTeam } = match.mapSelection ?? {};
      const result = new MatchResult({
        matchId,
        queueId: match.queueId,
        gamemodeId: match.gamemodeId,
        winningTeam: game.winningTeam,
        map: match.map || UNDECIDED_MAP,
        teams: { team1: [...team1], team2: [...team2] },
        players,
        displayNames,
        startedAt: match.startedAt ?? completedAt,
        completedAt,
        resultSource: game.forcedBy ? 'forced' : 'votes',
        ...(game.forcedBy ? { forcedBy: game.forcedBy } : {}),
        tournamentId,
        encounterId: match.encounterId,
        gameNumber: match.gameNumber,
        acceptance: 'accepted',
        ...(game.rated ? {} : { rated: false }),
        ...(mode ? { mapSelection: { mode, bans, votes, firstBanTeam, pool: match.mapPool ?? [] } } : {}),
      });
      // Noted first: a write whose answer is lost may have arrived.
      if (game.rated) this.ratingsOutdated = true;
      await result.save();
      console.log(`Result of tournament match ${matchId} was missing, stored again from the log`);
      if (!game.test) void postMatchResultToWebhook(result);
    }
    this.refreshRatings();
  }

  refreshRatings(): void {
    if (this.ratingsOutdated) this.recomputeLater();
  }

  private recomputeLater(): void {
    if (this.recomputeQueued) return;
    this.recomputeQueued = true;
    this.background = this.background.then(async () => {
      this.recomputeQueued = false;
      if (!this.ratingsOutdated) return;
      this.ratingsOutdated = false;
      try {
        await withTimeout(this.options.recomputeRatings(), RECOMPUTE_TIMEOUT_MS, 'computing the ratings again');
        this.recomputeFailed = false;
      } catch (error) {
        this.ratingsOutdated = true;
        console.error('Error computing the ratings again after a tournament result, it is tried again:', error);
        if (this.recomputeFailed) return;
        this.recomputeFailed = true;
        alertAdmins('RATINGS NOT UPDATED after a tournament result; it is tried again', error);
      }
    });
  }

  drain(): Promise<void> {
    return this.background;
  }

  resultsChannel(): TextChannel | null {
    return this.options.resultsChannel();
  }
}
