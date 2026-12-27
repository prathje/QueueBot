/**
 * The matches of simulated players, as a layer around the real ports (see sims.ts). A match without sims goes through
 * unchanged. One between sims only never reaches Discord or the database: a timer decides it (`SimMatch`). In a mixed
 * one the match machinery only gets the real players, and the sims as stand-ins (see StandIn in match_handler.ts).
 * No sim is ever asked for or blocked in the queues, the ratings or the results.
 */
import { isTestPlayer, withoutTestPlayers } from '../../utils/test_players';
import type { MatchEndEvent } from '../../services/match_handler';
import type { LiveMatch, SimPlan, TournamentMatchSpec, TournamentPorts } from './ports';

const MATCH_PREFIX = 'sim-';
/** A game that is over is forgotten after this time, or as soon as somebody needs its place. */
const CLOSE_MS = 10 * 1000;
/** The id of a match between sims only: nothing about it is stored outside the log. */
export const simMatchId = (id: string): string => `${MATCH_PREFIX}${id}`;
export const isSimMatch = (matchId: string): boolean => matchId.startsWith(MATCH_PREFIX);

export function withSimPorts(ports: TournamentPorts): TournamentPorts {
  return {
    createMatch: async (spec) => {
      const { sims } = spec;
      if (!sims) return ports.createMatch(spec);
      if ([...spec.teamA, ...spec.teamB].every(isTestPlayer)) return new SimMatch(spec, sims);
      const standIns = [spec.teamA, spec.teamB].flatMap((team, index) =>
        team.filter(isTestPlayer).map((id) => ({
          id,
          team: (index + 1) as 1 | 2,
          ready: !sims.notReady.includes(id),
          votes: !sims.notVoting.includes(id),
        })),
      );
      const match = await ports.createMatch({
        ...spec,
        teamA: withoutTestPlayers(spec.teamA),
        teamB: withoutTestPlayers(spec.teamB),
        standIns,
        rated: false,
      });
      return withStandIns(match);
    },
    isInMatch: (playerId) => !isTestPlayer(playerId) && ports.isInMatch(playerId),
    syncQueueBlock: (tournament, playerIds, byCouncil) =>
      ports.syncQueueBlock(tournament, withoutTestPlayers(playerIds), byCouncil && withoutTestPlayers(byCouncil)),
    ratingOrdinals: (playerIds) => ports.ratingOrdinals(withoutTestPlayers(playerIds)),
    ratedQueueMatches: async (playerId, atMost) =>
      isTestPlayer(playerId) ? 0 : ports.ratedQueueMatches(playerId, atMost),
    storedResults: (tournamentId) => ports.storedResults(tournamentId),
    settleResult: async (matchId, verdict) => {
      if (!isSimMatch(matchId)) await ports.settleResult(matchId, verdict);
    },
    correctResults: async (tournamentId, games) => {
      const real = games.filter(({ matchId }) => !isSimMatch(matchId));
      return real.length > 0 || games.length === 0 ? ports.correctResults(tournamentId, real) : 0;
    },
    restoreResults: async (tournamentId, games) => {
      const real = games.filter(({ matchId }) => !isSimMatch(matchId));
      if (real.length > 0 || games.length === 0) await ports.restoreResults(tournamentId, real);
    },
    refreshRatings: () => ports.refreshRatings(),
    drain: () => ports.drain(),
    resultsChannel: () => ports.resultsChannel(),
  };
}

/** The match as the tournament sees it: with everybody in it, and the votes that count. */
function withStandIns(match: LiveMatch): LiveMatch {
  return {
    getId: () => match.getId(),
    getState: () => match.getState(),
    getMatch: () => {
      const real = match.getMatch();
      const standIns = match.getStandIns?.();
      return standIns ? { ...real, players: [...real.players, ...standIns.players], votes: standIns.votes } : real;
    },
    forceResult: (winningTeam, reason, by) => match.forceResult(winningTeam, reason, by),
    forceCancel: (reason) => match.forceCancel(reason),
    closeSoon: () => match.closeSoon(),
    setExtraAccess: (extra) => match.setExtraAccess(extra),
    retirePlayer: (playerId) => match.retirePlayer(playerId),
    restorePlayer: (playerId) => match.restorePlayer(playerId),
    getRetiredPlayers: () => match.getRetiredPlayers(),
    setStandInVotes: async (playerId, votes) => match.setStandInVotes?.(playerId, votes),
  };
}

/** A game between simulated players: no channels, no database, and over when its time is. */
class SimMatch implements LiveMatch {
  private state: 'ready_up' | 'in_progress' | 'completed' | 'cancelled' | 'closed';
  private readonly match: ReturnType<LiveMatch['getMatch']>;
  private readonly notVoting: Set<string>;
  private readonly retired = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private timeIsUp = false;

  constructor(
    private readonly spec: TournamentMatchSpec,
    private readonly plan: SimPlan,
  ) {
    this.notVoting = new Set(plan.notVoting);
    this.match = {
      discordChannelId: null,
      discordVoiceChannel1Id: null,
      discordVoiceChannel2Id: null,
      players: [...spec.teamA, ...spec.teamB],
      outcome: null,
      winningTeam: null,
      resultSource: null,
      forcedBy: null,
      votes: { team1: [], team2: [] },
      startedAt: null,
    };
    if (plan.notReady.length > 0) {
      this.state = 'ready_up';
      this.after(spec.readyTimeoutMs, () => this.readyTimeout());
      return;
    }
    this.state = 'in_progress';
    this.match.startedAt = new Date();
    this.after(plan.gameMs, () => this.gameOver());
  }

  getId(): string {
    return this.spec.matchId;
  }

  getState(): string {
    return this.state;
  }

  getMatch(): ReturnType<LiveMatch['getMatch']> {
    return this.match;
  }

  async forceResult(winningTeam: 1 | 2, reason?: string, by?: string): Promise<boolean> {
    if (this.isOver()) return false;
    this.match.forcedBy = by ?? null;
    this.complete(winningTeam, 'forced', reason);
    return true;
  }

  async forceCancel(reason?: string): Promise<void> {
    if (!this.isOver()) this.cancel({ reason: 'force_cancel', ...(reason !== undefined ? { detail: reason } : {}) });
    this.close();
  }

  closeSoon(): void {
    if (this.isOver()) this.close();
  }

  async setExtraAccess(): Promise<boolean> {
    return true;
  }

  /** As in a real match: they cast no vote any more, and the majority is still one of all. */
  retirePlayer(playerId: string): boolean {
    if (this.state !== 'in_progress' || !this.match.players.includes(playerId)) return false;
    this.retired.add(playerId);
    return true;
  }

  restorePlayer(playerId: string): boolean {
    const back = this.state === 'in_progress' && this.retired.delete(playerId);
    if (back && this.timeIsUp) this.vote();
    return back;
  }

  getRetiredPlayers(): string[] {
    return [...this.retired];
  }

  async setStandInVotes(playerId: string, votes: boolean): Promise<void> {
    if (votes) this.notVoting.delete(playerId);
    else this.notVoting.add(playerId);
    if (this.timeIsUp) this.vote();
  }

  private isOver(): boolean {
    return this.state !== 'ready_up' && this.state !== 'in_progress';
  }

  private after(ms: number, call: () => void): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(call, ms);
  }

  private readyTimeout(): void {
    const { matchId, onReadyTimeout } = this.spec;
    const notReadyPlayers = [...this.plan.notReady];
    if (onReadyTimeout === 'wait') this.spec.onStalled({ matchId, kind: 'ready_timeout', notReadyPlayers });
    else this.cancel({ reason: 'ready_timeout', notReadyPlayers });
  }

  private gameOver(): void {
    this.timeIsUp = true;
    this.vote();
    if (this.isOver()) return;
    this.after(Math.max(0, this.spec.voteTimeoutMs - this.plan.gameMs), () =>
      this.spec.onStalled({ matchId: this.spec.matchId, kind: 'vote_timeout' }),
    );
  }

  /** Everybody who votes says the same, but it takes more than half of all of them. */
  private vote(): void {
    if (this.state !== 'in_progress') return;
    const { players, votes } = this.match;
    const voting = players.filter((playerId) => !this.notVoting.has(playerId) && !this.retired.has(playerId));
    const { winner } = this.plan;
    votes.team1 = winner === 1 ? voting : [];
    votes.team2 = winner === 2 ? voting : [];
    if (voting.length > players.length / 2) this.complete(winner, 'votes');
  }

  private complete(winningTeam: 1 | 2, resultSource: 'votes' | 'forced', detail?: string): void {
    this.state = 'completed';
    Object.assign(this.match, { outcome: 'completed', winningTeam, resultSource });
    const { forcedBy } = this.match;
    this.end({
      outcome: 'completed',
      reason: resultSource === 'forced' ? 'forced_result' : 'votes',
      ...(detail !== undefined ? { detail } : {}),
      winningTeam,
      resultSource,
      ...(forcedBy ? { forcedBy } : {}),
      resultSaved: true,
    });
  }

  private cancel(event: Omit<MatchEndEvent, 'matchId' | 'outcome'>): void {
    this.state = 'cancelled';
    this.match.outcome = 'cancelled';
    this.end({ outcome: 'cancelled', ...event });
  }

  private end(event: Omit<MatchEndEvent, 'matchId'>): void {
    this.after(CLOSE_MS, () => this.close());
    this.spec.onEnd({ matchId: this.spec.matchId, ...event });
  }

  private close(): void {
    if (this.state === 'closed') return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.state = 'closed';
    this.spec.onClose();
  }
}
