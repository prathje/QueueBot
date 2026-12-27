/**
 * The encounter runner: keeps exactly one live match per encounter that should be running, carries what happens in
 * those matches into the core's event log, and ends matches the log no longer wants.
 *
 * Nothing here is the truth. The log says which encounters are open and which game is next (`activeEncounters`);
 * the live matches in `live` are a means to get results and die with the process. So every `step()` starts from the
 * log: after a restart (which cancels every match) it simply creates a fresh match for each game that is due, and a
 * game whose result is in the log is never played again.
 *
 * How a result gets into the log exactly once: a match that ends puts its outcome into `outcomes` (memory) and asks
 * for a step. The step turns it into `reportGame(..., matchId)` + `advance`, appended under the store's optimistic
 * check; the outcome is only dropped once the append succeeded, so a failing store means "again with the next
 * step", and a report that arrived although the reply got lost repeats as nothing (the match id is in the log).
 * Should the process die in between, the stored MatchResult of the game is found by `recover()` at the next start.
 *
 * Called by the TournamentService only, always under its lock: steps, withdrawals and the tick never interleave.
 */
import type { CategoryChannel, Guild, TextChannel } from 'discord.js';
import { v4 as uuidv4 } from 'uuid';
import type { MatchEndEvent, MatchExtraAccess, MatchStalledEvent } from '../../services/match_handler';
import type { GamemodeConfig } from '../../types';
import { alertAdmins } from '../../services/admin_alerts';
import {
  advance,
  forfeitEncounter,
  recordNoShow,
  reportGame,
  substitutePlayer,
  withdrawPlayer,
  withdrawTeam,
} from '../commands';
import { encounterOutcome, nextGameNumber } from '../encounter';
import { inlineName } from '../format';
import { activeEncounters, getPhase, openEncounters, totalRounds } from '../queries';
import type { AppendCache, TournamentRecord, TournamentStore } from '../storage/types';
import type { CommandContext, EncounterState, TeamState, TournamentEvent, TournamentState } from '../types';
import { appendToLog, EventBatch, loadLog } from './core_log';
import type { LiveMatch, ResultVerdict, TournamentMatchSpec, TournamentPorts } from './ports';
import {
  canStillBeDecided,
  gameDurationText,
  hasSomethingLeft,
  mapPoolFor,
  matchNamesOf,
  participantsOf,
  placeOf,
  placeText,
  queueBlockedOf,
  readyTimeoutMsOf,
  runSettingsOf,
  standbyInUse,
  voteTimeoutMsOf,
} from './running';
import type { ServiceMeta } from './meta';

export interface RunnerSnapshot {
  record: TournamentRecord;
  meta: ServiceMeta;
}

/** What the runner needs from the service that owns it. */
export interface RunnerHost {
  guild: Guild;
  gamemode: GamemodeConfig;
  /** The short name of the gamemode in channel names. */
  shortName: string;
  store: TournamentStore;
  now(): number;
  ports: TournamentPorts;
  councilChannel(): TextChannel | null;
  weeklyChannel(meta: ServiceMeta): TextChannel | null;
  /** Who sees the council channel: they get access to every match channel. */
  councilAccess(): MatchExtraAccess[];
  /** The match category of the tournament, created (and its id stored) when it is missing. */
  ensureCategory(snapshot: RunnerSnapshot): Promise<{ category: CategoryChannel; snapshot: RunnerSnapshot }>;
  mutate(tournamentId: string, change: (meta: ServiceMeta) => ServiceMeta | null): Promise<RunnerSnapshot>;
  /** DMs sent in the background (nobody waits for them while holding the lock). */
  dmLater(playerIds: readonly string[], content: string): void;
  /** Asks for a step as soon as the lock is free. */
  kick(): void;
}

interface LiveEntry {
  tournamentId: string;
  matchId: string;
  encounterId: string;
  gameNumber: number;
  /** The players the match was made for; a change of the teams means a new match. */
  teamA: string[];
  teamB: string[];
  teamIdA: string;
  teamIdB: string;
  title: string;
  /** null while the match is being set up. */
  handle: LiveMatch | null;
  /** The match has an outcome (completed or cancelled); its channels are still there until it closes. */
  ended: boolean;
  /** The time for a result ran out: when the council was last told, and how many reminders it got. */
  undecided?: { toldAt: number; reminders: number };
}

/** Where a game stood at some moment, for the council. */
export interface GameSnapshot {
  channelId: string | null;
  votes: { team1: string[]; team2: string[] };
  players: string[];
  retired: string[];
  /** Since everybody was ready and the map was known; null before that. */
  playedMs: number | null;
}

/** Something to say once the append it belongs to has gone through: to the council, or to players by DM. */
type Note = string | { to: string[]; content: string };

interface Outcome {
  entry: LiveEntry;
  event: MatchEndEvent;
  /** How the game stood when it ended. */
  game: GameSnapshot;
  attempts: number;
  /** What was to be said by an attempt whose append failed (it may have arrived all the same). */
  unsentNotes?: Note[];
  /** What the log said to the result of a completed match. */
  verdict?: ResultVerdict;
}

interface Stall {
  entry: LiveEntry;
  event: MatchStalledEvent;
}

/** What a step found, for the service. */
export interface StepResult {
  snapshot: RunnerSnapshot;
  state: TournamentState;
  /** What went wrong without stopping the rest of the step (logged already); the next step tries again. */
  failures: unknown[];
}

export type WithdrawalKind =
  /** Not in a team and not on standby. */
  | 'notIn'
  /** The tournament is over, or the player's team is out already. */
  | 'over'
  | 'standby'
  | 'substituted'
  | 'teamWithdrawn'
  | 'failed';

export interface WithdrawalResult {
  kind: WithdrawalKind;
  state: TournamentState | null;
  team?: TeamState;
  /** The standby player who took the place. */
  substitute?: string;
  /**
   * The team had a match when the player left: how it stood, and what became of it. 'goesOn': it was being played
   * and is played to its end without a substitution; 'restarts': it had not begun and starts again with the new
   * player; 'ends': the team is out.
   */
  match?: { matchId: string; game: GameSnapshot; then: 'goesOn' | 'restarts' | 'ends' };
}

const SYSTEM = (now: number): CommandContext => ({ now, actor: 'system', role: 'system' });
/** What only the council may do in the core (forfeits, substitutions), done by the bot on its behalf. */
const AS_COUNCIL = (now: number, actor: string = 'system'): CommandContext => ({ now, actor, role: 'council' });

/** After this many failed attempts to store an outcome the administrators are told (it is still tried again). */
const OUTCOME_ALERT_ATTEMPTS = 3;
/** After this many failed attempts a round is not announced any more (everybody has the link by DM). */
const ROUND_POST_ATTEMPTS = 5;
/** How often the pairing is looked at again within one step (a forfeit can make the next round due at once). */
const MAX_RECONCILE_ROUNDS = 4;

/** The waits after the first, second, ... failed attempt to create the match of an encounter; the last one repeats. */
export const CREATE_BACKOFF_MS = [30, 60, 120, 300].map((seconds) => seconds * 1000);
/** The tick is not exact: something that is due within this time is done now, not a whole tick later. */
const DUE_TOLERANCE_MS = 5 * 1000;
/** The council is reminded this often of a game without a result, and at most this many times. */
export const UNDECIDED_REMINDER_MS = 10 * 60 * 1000;
export const MAX_UNDECIDED_REMINDERS = 6;

/** The note of the no-show of a player who was still in another match, see waitForBusyPlayers. */
const BUSY = 'still in another match when the game was due';

const mentions = (playerIds: readonly string[]): string => playerIds.map((id) => `<@${id}>`).join(' ');
const sameMembers = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id) => b.includes(id));

/** How a game stood: "Red 1, Blue 2 (4 players, 3 votes needed)". */
export function votesText(game: Pick<GameSnapshot, 'votes' | 'players'>): string {
  return (
    `Red ${game.votes.team1.length}, Blue ${game.votes.team2.length} (${game.players.length} players, ` +
    `${Math.floor(game.players.length / 2) + 1} votes needed)`
  );
}

/** What the council can do about a match that is not decided by its players. */
export function howToDecide(matchId: string): string {
  const id = matchId.slice(0, 8);
  return (
    `Decide with \`/match_force_result match:${id} team:red\` (team A) or \`team:blue\` (team B); ` +
    `\`/match_cancel match:${id}\` starts the game again with a new match.`
  );
}

export class TournamentRunner {
  /** The live match of each encounter, by encounter id. At most one per encounter. */
  private readonly live = new Map<string, LiveEntry>();
  /** Outcomes of matches that are not in the log yet, oldest first. */
  private outcomes: Outcome[] = [];
  private stalls: Stall[] = [];
  /** Since when an encounter cannot get its match because a player is still in another one. */
  private readonly waitingSince = new Map<string, number>();
  /** Encounters whose match could not be created: the failed attempts, and when the next one is due. */
  private readonly creating = new Map<string, { attempts: number; notBefore: number }>();
  /** Who was sent the link to a game already (by game and player): one DM per game, however often it starts again. */
  private readonly linked = new Set<string>();
  /** Per tournament: the participants who were free to join the queues at the last step (not in the final, say). */
  private readonly released = new Map<string, Set<string>>();
  /**
   * Players who were free to join a queue, did, and are needed again (the council opened the main stage again) while
   * their queue match runs. Their encounter waits for them as long as it takes: they did nothing wrong.
   */
  private readonly excused = new Set<string>();
  /** Results the log has decided on but whose stored MatchResult does not say so yet, by match id. */
  private readonly unsettled = new Map<string, ResultVerdict>();
  /** Things the council was told once (an encounter that waits). */
  private readonly told = new Set<string>();
  /** Tournaments whose stored results were compared with the log in this process. */
  private readonly recovered = new Set<string>();
  /** Rounds this process has reserved but not posted yet, with the failed attempts. By tournament and key. */
  private readonly unposted = new Map<string, number>();
  /** Rounds that are posted but whose message id is not stored yet: never posted a second time. */
  private readonly unstored = new Map<string, string>();
  private stopped = false;

  constructor(private readonly host: RunnerHost) {}

  // --- what the service asks ---------------------------------------------------------------------------------------

  /** The channel of the live match of an encounter, null when it has none (yet). */
  channelOf(encounterId: string): string | null {
    const entry = this.live.get(encounterId);
    if (!entry || entry.ended) return null;
    return entry.handle?.getMatch().discordChannelId ?? null;
  }

  /** The live matches, for the debug summary and the tests. */
  liveMatches(): Array<{ matchId: string; encounterId: string; gameNumber: number; ended: boolean }> {
    return [...this.live.values()].map(({ matchId, encounterId, gameNumber, ended }) => ({
      matchId,
      encounterId,
      gameNumber,
      ended,
    }));
  }

  /** Outcomes that are waiting to be stored. */
  pendingOutcomes(): number {
    return this.outcomes.length;
  }

  // --- the step ----------------------------------------------------------------------------------------------------

  /**
   * Brings the matches in line with the log of a running tournament: stores what ended, ends what no longer fits,
   * creates what is due, announces new rounds. Idempotent; a step that fails half-way is repeated by the next.
   */
  async step(input: RunnerSnapshot): Promise<StepResult> {
    let snapshot = input;
    const tournamentId = snapshot.record.id;

    if (!this.recovered.has(tournamentId)) {
      // Not before this worked: a game whose result is stored must not get a new match.
      await this.recover(snapshot);
      this.recovered.add(tournamentId);
    }
    await this.storeOutcomes(snapshot);
    await this.settleResults();
    await this.handleStalls(snapshot);
    await this.remindUndecided(snapshot);

    let state: TournamentState | null = null;
    const failures: unknown[] = [];
    for (let round = 0; round < MAX_RECONCILE_ROUNDS; round++) {
      const loaded = await loadLog(this.host.store, tournamentId);
      if (!loaded) throw new Error(`tournament ${tournamentId} does not exist`);
      state = loaded.state;
      try {
        await this.syncQueueBlock(snapshot, state);
      } catch (error) {
        console.error(`Tournament ${tournamentId}: could not keep the players out of the queues:`, error);
        failures.push(error);
      }
      const phase = getPhase(state);
      if (phase === 'completed' || phase === 'cancelled') {
        // Nothing is left to play (the finalists withdrew, say): a match that still runs ends without a result.
        // One that has its result is left alone, it shows the result until it closes.
        for (const entry of [...this.live.values()]) {
          if (entry.tournamentId === tournamentId && !entry.ended && entry.handle) {
            await this.endMatch(entry, 'The tournament is over');
          }
        }
        break;
      }

      const reconciled = await this.reconcile(snapshot, state, failures);
      snapshot = reconciled.snapshot;
      if (!reconciled.logChanged) break;
    }
    return { snapshot, state: state as TournamentState, failures };
  }

  /**
   * Keeps exactly those out of the queues who still have something to play, and notes who is needed again after
   * having been free, see `excused`.
   */
  private async syncQueueBlock(snapshot: RunnerSnapshot, state: TournamentState): Promise<void> {
    const { id, name } = snapshot.record;
    const blocked = new Set(queueBlockedOf(state));
    const free = this.released.get(id);
    for (const playerId of blocked) {
      if (free?.has(playerId) && this.host.ports.isInMatch(playerId)) this.excused.add(playerId);
    }
    this.released.set(id, new Set(participantsOf(state).filter((playerId) => !blocked.has(playerId))));
    for (const playerId of [...this.excused]) {
      if (!this.host.ports.isInMatch(playerId)) this.excused.delete(playerId);
    }
    await this.host.ports.syncQueueBlock({ id, name }, [...blocked]);
  }

  /**
   * After a start of the bot: a game whose MatchResult is stored but whose result is not in the log (the process
   * died between the two) is reported now, so it is neither lost nor played again. What the log does not take is
   * marked as refused and never offered again. Rejects when that could not be done: the step then creates no match
   * and the next tick tries again.
   */
  private async recover(snapshot: RunnerSnapshot): Promise<void> {
    const tournamentId = snapshot.record.id;
    try {
      const results = await this.host.ports.storedResults(tournamentId);
      if (results.length === 0) return;
      const now = this.host.now();
      const verdicts = new Map<string, ResultVerdict>();
      const outcome = await appendToLog(
        this.host.store,
        tournamentId,
        (state) => {
          verdicts.clear();
          const batch = new EventBatch(state);
          for (const result of results) {
            const encounter = batch.state.encounters[result.encounterId];
            const rated = encounter?.settings.rated ?? false;
            const refuse = (reason: string): void => void verdicts.set(result.matchId, { accepted: false, reason });
            if (!encounter) {
              refuse('the encounter does not exist (any more)');
              continue;
            }
            if (encounter.games.some((game) => game.matchId === result.matchId && game.result)) {
              verdicts.set(result.matchId, { accepted: true, rated });
              continue;
            }
            if (encounter.games[result.gameNumber - 1]?.result) {
              refuse('the game has a result already');
              continue;
            }
            const reported = batch.run((current) =>
              reportGame(
                current,
                {
                  encounterId: result.encounterId,
                  gameNumber: result.gameNumber,
                  winner: result.winningTeam === 1 ? 'A' : 'B',
                  matchId: result.matchId,
                },
                result.resultSource === 'forced' ? AS_COUNCIL(now, result.forcedBy ?? 'forced') : SYSTEM(now),
              ),
            );
            if (!reported.ok) {
              refuse(reported.error.message);
              continue;
            }
            verdicts.set(result.matchId, { accepted: true, rated });
            batch.run((current) => advance(current, SYSTEM(now)));
          }
          return batch.events;
        },
        this.cacheFor(snapshot.meta),
      );
      for (const [matchId, verdict] of verdicts) this.unsettled.set(matchId, verdict);
      const recovered = outcome.appended.filter((event) => event.type === 'gameReported');
      if (recovered.length > 0) {
        console.log(
          `Tournament ${tournamentId}: recovered ${recovered.length} stored game results that were not in the log`,
        );
        await this.tellCouncil(
          `🏁 After the restart of the bot ${recovered.length === 1 ? 'one stored result was' : `${recovered.length} stored results were`} ` +
            `added to **${inlineName(snapshot.record.name, 100)}**: see the standings.`,
        );
      }
    } catch (error) {
      console.error(`Tournament ${tournamentId}: could not compare the stored results with the log:`, error);
      throw error;
    }
  }

  /**
   * Writes on the stored MatchResults what the log has decided on them (accepted: they are rated now; refused: never).
   * What cannot be stored is tried again with the next step.
   */
  private async settleResults(): Promise<void> {
    for (const [matchId, verdict] of [...this.unsettled]) {
      try {
        await this.host.ports.settleResult(matchId, verdict);
        this.unsettled.delete(matchId);
      } catch (error) {
        console.error(`Could not settle the result of match ${matchId}, it is tried again:`, error);
      }
    }
  }

  /**
   * The tournament is over (or cancelled): every stored result that is still open gets its verdict from the log as it
   * is. One the log does not have never counts for the ratings. Rejects when that could not be stored.
   */
  async settleRest(tournamentId: string, state: TournamentState): Promise<void> {
    await this.settleResults();
    for (const result of await this.host.ports.storedResults(tournamentId)) {
      const encounter = state.encounters[result.encounterId];
      const known = encounter?.games.some((game) => game.matchId === result.matchId && game.result);
      await this.host.ports.settleResult(
        result.matchId,
        known
          ? { accepted: true, rated: encounter.settings.rated }
          : { accepted: false, reason: 'the tournament was over before the result was counted' },
      );
    }
    if (this.unsettled.size > 0) throw new Error('some results are not settled yet');
  }

  private cacheFor(meta: ServiceMeta): (record: TournamentRecord) => AppendCache {
    return (record) => ({ status: record.status, phase: meta.phase, updatedAt: this.host.now() });
  }

  // --- outcomes ----------------------------------------------------------------------------------------------------

  /**
   * Appends the outcomes of ended matches to the log, oldest first. One that cannot be stored stays for the next
   * step (and keeps the ones of the same encounter behind it); after a few attempts the administrators are told.
   */
  private async storeOutcomes(snapshot: RunnerSnapshot): Promise<void> {
    const tournamentId = snapshot.record.id;
    const blocked = new Set<string>();
    for (const outcome of [...this.outcomes]) {
      if (outcome.entry.tournamentId !== tournamentId) continue;
      if (blocked.has(outcome.entry.encounterId)) continue;
      const notes: Note[] = [];
      let stored: TournamentState;
      try {
        const appended = await appendToLog(
          this.host.store,
          tournamentId,
          (state) => {
            notes.length = 0;
            return this.eventsForOutcome(state, outcome, notes);
          },
          this.cacheFor(snapshot.meta),
        );
        stored = appended.state;
      } catch (error) {
        if (notes.length > 0) outcome.unsentNotes = [...notes];
        outcome.attempts++;
        blocked.add(outcome.entry.encounterId);
        console.error(
          `Tournament ${tournamentId}: the outcome of match ${outcome.entry.matchId} could not be stored ` +
            `(attempt ${outcome.attempts}); it is tried again:`,
          error,
        );
        if (outcome.attempts === OUTCOME_ALERT_ATTEMPTS) {
          await this.tellCouncil(
            `⚠️ The result of **${inlineName(outcome.entry.title, 100)}** could not be saved yet (the storage ` +
              'fails). It is not lost: the bot keeps trying.',
          );
        }
        continue;
      }
      this.outcomes = this.outcomes.filter((candidate) => candidate !== outcome);
      if (outcome.verdict) this.unsettled.set(outcome.entry.matchId, outcome.verdict);
      // An earlier attempt whose reply was lost did arrive: the retry had nothing to add, and what that attempt
      // wanted to say is said now.
      const said =
        notes.length === 0 && outcome.unsentNotes && this.isInLog(stored, outcome) ? outcome.unsentNotes : notes;
      await this.say(said);
    }
  }

  private async say(notes: readonly Note[]): Promise<void> {
    for (const note of notes) {
      if (typeof note === 'string') await this.tellCouncil(note);
      else this.host.dmLater(note.to, note.content);
    }
  }

  /** Whether the log shows what this outcome was to add: the game's result by this match, or the forfeit. */
  private isInLog(state: TournamentState, outcome: Outcome): boolean {
    const encounter = state.encounters[outcome.entry.encounterId];
    if (!encounter) return false;
    if (outcome.event.outcome === 'completed') {
      return encounter.games.some((game) => game.matchId === outcome.entry.matchId && game.result != null);
    }
    return outcome.event.reason === 'ready_timeout' && encounter.forfeit != null;
  }

  /** The events an ended match adds to the log; none when it changes nothing (any more). */
  private eventsForOutcome(state: TournamentState, outcome: Outcome, notes: Note[]): TournamentEvent[] {
    const { entry, event } = outcome;
    const now = this.host.now();
    const batch = new EventBatch(state);
    const encounter = state.encounters[entry.encounterId];
    const where = `**${inlineName(entry.title, 100)}**`;

    if (event.outcome === 'completed' && (event.winningTeam === 1 || event.winningTeam === 2)) {
      const forced = event.resultSource === 'forced';
      const reported = batch.run((current) =>
        reportGame(
          current,
          {
            encounterId: entry.encounterId,
            gameNumber: entry.gameNumber,
            winner: event.winningTeam === 1 ? 'A' : 'B',
            matchId: entry.matchId,
          },
          forced ? AS_COUNCIL(now, event.forcedBy ?? 'forced') : SYSTEM(now),
        ),
      );
      outcome.verdict = reported.ok
        ? { accepted: true, rated: encounter?.settings.rated ?? false }
        : { accepted: false, reason: reported.error.message };
      if (!reported.ok) {
        notes.push(
          `⚠️ The result of ${where} was **not counted** for the tournament (${reported.error.message}). ` +
            `The encounter was decided otherwise in the meantime. Votes: ${votesText(outcome.game)}. It is not rated ` +
            'either.',
        );
        return [];
      }
      if (reported.events.length > 0) notes.push(this.resultNote(state, outcome));
      batch.run((current) => advance(current, SYSTEM(now)));
      return batch.events;
    }

    if (event.reason === 'ready_timeout') {
      if (!encounter || encounterOutcome(encounter).decided || nextGameNumber(encounter) !== entry.gameNumber) {
        return [];
      }
      const notReady = event.notReadyPlayers ?? [];
      const lateA = notReady.filter((id) => entry.teamA.includes(id));
      const lateB = notReady.filter((id) => entry.teamB.includes(id));
      if (lateA.length === 0 && lateB.length === 0) return [];
      const consequences: Note[] = [];
      this.forfeitForNoShow(batch, entry, lateA, lateB, 'not ready in time', consequences);
      const by = lateA.length > 0 && lateB.length > 0 ? 'both' : lateA.length > 0 ? 'A' : 'B';
      const nameA = inlineName(this.teamName(state, entry.teamIdA), 60);
      const nameB = inlineName(this.teamName(state, entry.teamIdB), 60);
      notes.push(
        `⏱️ Ready-up timed out in ${where}. Not ready: ${mentions(notReady)}. ` +
          (by === 'both'
            ? `Both teams forfeit (**${nameA}** and **${nameB}**): nobody gets the win.`
            : `**${by === 'A' ? nameA : nameB}** forfeits, **${by === 'A' ? nameB : nameA}** gets the walkover.`) +
          ' The no-shows are recorded. If this is wrong, an administrator has to step in.',
        ...consequences,
      );
      return batch.events;
    }

    // Cancelled without a consequence for the tournament (an administrator, a withdrawal, a shutdown): the next
    // step creates a fresh match for the same game.
    return [];
  }

  /** "Red wins", for the council: how the votes stood and how long the game took. A very short game is flagged. */
  private resultNote(state: TournamentState, outcome: Outcome): string {
    const { entry, event, game } = outcome;
    const name = (teamId: string): string => `**${inlineName(this.teamName(state, teamId), 60)}**`;
    const redWon = event.winningTeam === 1;
    const where = `**${inlineName(entry.title, 100)}**`;
    const winner = name(redWon ? entry.teamIdA : entry.teamIdB);
    const loser = name(redWon ? entry.teamIdB : entry.teamIdA);
    const duration = game.playedMs === null ? 'the game had not begun' : `played ${gameDurationText(game.playedMs)}`;
    const facts = `Votes: ${votesText(game)} · ${duration}.`;
    const link = game.channelId ? ` <#${game.channelId}>` : '';
    if (event.resultSource === 'forced') {
      const by = event.forcedBy ? ` (<@${event.forcedBy}>)` : '';
      return (
        `🛠️ The result of ${where} was set by an administrator${by}: ${winner} wins against ${loser}` +
        `${event.detail ? ` (${inlineName(event.detail, 200)})` : ''}. ${facts}`
      );
    }
    const limit = runSettingsOf(state.encounters[entry.encounterId]?.settings ?? { extra: {} }).suspiciousGameMinutes;
    const short = game.playedMs !== null && game.playedMs < limit * 60_000;
    return (
      `🏁 ${where}: ${winner} (${redWon ? 'Red' : 'Blue'}) wins against ${loser}. ${facts}${link}` +
      (short
        ? `\n⚠️ **Suspiciously short game**: decided ${gameDurationText(game.playedMs as number)} after the start ` +
          `(less than ${limit} minutes). Was it really played?`
        : '')
    );
  }

  /**
   * No-shows for the late players, the forfeit of their team(s), what follows for the late players (see
   * afterMissedReadyUp), and whatever all that makes due. Without `notes` nothing follows beyond the forfeit: a player
   * who is held up in another match (its other players can cause that by not voting) does not lose their place.
   */
  private forfeitForNoShow(
    batch: EventBatch,
    entry: LiveEntry,
    lateA: string[],
    lateB: string[],
    reason: string,
    notes: Note[] | null,
  ): void {
    const now = this.host.now();
    // In the final nobody is replaced (see standbyInUse), and the forfeit ends it anyway.
    const mainStage = standbyInUse(batch.state);
    const sides = [
      [lateA, entry.teamIdA],
      [lateB, entry.teamIdB],
    ] as const;
    for (const [playerIds, teamId] of sides) {
      for (const playerId of playerIds) {
        batch.run((current) =>
          recordNoShow(
            current,
            { kind: 'missedReadyUp', playerId, teamId, encounterId: entry.encounterId, note: reason },
            SYSTEM(now),
          ),
        );
      }
    }
    const by = lateA.length > 0 && lateB.length > 0 ? 'both' : lateA.length > 0 ? 'A' : 'B';
    batch.run((current) => forfeitEncounter(current, { encounterId: entry.encounterId, by, reason }, AS_COUNCIL(now)));
    if (mainStage && notes) {
      for (const [playerIds, teamId] of sides) {
        if (playerIds.length > 0) this.afterMissedReadyUp(batch, entry, teamId, playerIds, notes);
      }
    }
    batch.run((current) => advance(current, SYSTEM(now)));
  }

  /**
   * Who missed a ready-up is replaced by the next standby player for the rest of the tournament. Without one the team
   * may go on, until its players have missed `maxMissedReadyUps` ready-ups: then it is withdrawn, so that it does not
   * cost every opponent the waiting time. Ordinary events of the core, made on behalf of the council: the council can
   * revert each of them.
   */
  private afterMissedReadyUp(
    batch: EventBatch,
    entry: LiveEntry,
    teamId: string,
    late: readonly string[],
    notes: Note[],
  ): void {
    const now = this.host.now();
    const teamName = inlineName(this.teamName(batch.state, teamId), 60);
    const where = inlineName(entry.title, 100);
    let unreplaced = 0;
    for (const playerId of late) {
      const substitute = batch.state.standby[0];
      const swapped =
        substitute !== undefined &&
        batch.run((current) =>
          substitutePlayer(
            current,
            { teamId, out: playerId, in: substitute, reason: 'missed a ready-up; a standby player takes the place' },
            AS_COUNCIL(now),
          ),
        ).ok;
      if (!swapped) {
        unreplaced++;
        continue;
      }
      notes.push(
        `🔁 <@${playerId}> missed the ready-up of **${where}**: standby player <@${substitute}> plays for ` +
          `**${teamName}** from the next match on.`,
        {
          to: [playerId],
          content:
            `You did not ready up in time for **${where}**, so a standby player has taken your place in ` +
            `**${teamName}**. You can join queues again. If this is a mistake, talk to the council.`,
        },
        {
          to: [substitute],
          content:
            `🔁 You are no longer on standby: you play for **${teamName}** from their next match on. You get the ` +
            'link to it by DM.',
        },
      );
    }
    if (unreplaced === 0) return;

    const team = batch.state.teams.find((candidate) => candidate.id === teamId);
    if (!team || team.withdrawn) return;
    // Ready-ups, not players: two absent players in one match are one missed ready-up. Who was replaced took their
    // misses with them.
    const missed = new Set(
      batch.state.noShows
        .filter(
          (noShow) =>
            noShow.kind === 'missedReadyUp' &&
            noShow.note !== BUSY &&
            noShow.teamId === teamId &&
            noShow.playerId !== undefined &&
            team.players.includes(noShow.playerId),
        )
        .map((noShow) => noShow.encounterId),
    ).size;
    const limit = runSettingsOf(batch.state.encounters[entry.encounterId]?.settings ?? { extra: {} }).maxMissedReadyUps;
    if (missed < limit) {
      notes.push(
        `**${teamName}** has missed ${missed} of at most ${limit} ready-ups and there is no standby player. After ` +
          `${limit} the team is withdrawn.`,
      );
      return;
    }
    const withdrawn = batch.run((current) =>
      withdrawTeam(current, { teamId, reason: `missed ${missed} ready-ups` }, AS_COUNCIL(now)),
    );
    if (!withdrawn.ok) return;
    notes.push(
      `🚪 **${teamName}** is out: its players missed ${missed} ready-ups and there is no standby player. What it still ` +
        'had to play is forfeited.',
      {
        to: [...team.players],
        content:
          `Your team **${teamName}** is out of the tournament: it missed ${missed} ready-ups and there was no standby ` +
          'player. You can join queues again. If this is a mistake, talk to the council.',
      },
    );
  }

  /** How the game of this match stands right now. */
  private snapshotOf(entry: LiveEntry): GameSnapshot {
    const match = entry.handle?.getMatch();
    return {
      channelId: match?.discordChannelId ?? null,
      votes: { team1: [...(match?.votes.team1 ?? [])], team2: [...(match?.votes.team2 ?? [])] },
      players: match ? [...match.players] : [...entry.teamA, ...entry.teamB],
      retired: entry.handle?.getRetiredPlayers() ?? [],
      playedMs: match?.startedAt ? this.host.now() - match.startedAt.getTime() : null,
    };
  }

  private teamName(state: TournamentState, teamId: string): string {
    return state.teams.find((team) => team.id === teamId)?.name ?? '?';
  }

  // --- matches that wait for the council ---------------------------------------------------------------------------

  /** A timeout ran out in a match that stays open: the council is told once, with a link. */
  private async handleStalls(snapshot: RunnerSnapshot): Promise<void> {
    const stalls = this.stalls;
    this.stalls = [];
    for (const { entry, event } of stalls) {
      if (entry.tournamentId !== snapshot.record.id) continue;
      const channelId = entry.handle?.getMatch().discordChannelId;
      const link = channelId ? `<#${channelId}>` : 'its channel';
      const how = howToDecide(entry.matchId);
      if (event.kind === 'vote_timeout') {
        entry.undecided = { toldAt: this.host.now(), reminders: 0 };
        const game = this.snapshotOf(entry);
        await this.tellCouncil(
          `⏳ **${inlineName(entry.title, 100)}** has no result although its time is up: ${link}. ` +
            `Votes: ${votesText(game)}. The match stays open. ${how}`,
        );
        continue;
      }
      const notReady = event.notReadyPlayers ?? [];
      try {
        const now = this.host.now();
        await appendToLog(
          this.host.store,
          snapshot.record.id,
          (state) => {
            const encounter = state.encounters[entry.encounterId];
            if (!encounter || encounterOutcome(encounter).decided) return [];
            const batch = new EventBatch(state);
            for (const playerId of notReady) {
              const already = state.noShows.some(
                (noShow) =>
                  noShow.kind === 'missedReadyUp' &&
                  noShow.playerId === playerId &&
                  noShow.encounterId === entry.encounterId &&
                  noShow.note === `match ${entry.matchId}`,
              );
              if (already) continue;
              batch.run((current) =>
                recordNoShow(
                  current,
                  {
                    kind: 'missedReadyUp',
                    playerId,
                    teamId: entry.teamA.includes(playerId) ? entry.teamIdA : entry.teamIdB,
                    encounterId: entry.encounterId,
                    note: `match ${entry.matchId}`,
                  },
                  SYSTEM(now),
                ),
              );
            }
            return batch.events;
          },
          this.cacheFor(snapshot.meta),
        );
      } catch (error) {
        console.error(
          `Tournament ${snapshot.record.id}: could not record the no-shows of match ${entry.matchId}:`,
          error,
        );
      }
      await this.tellCouncil(
        `⏱️ Ready-up timed out in **${inlineName(entry.title, 100)}**: ${link}. Not ready: ${mentions(notReady)}. ` +
          `The match waits for you (setting \`onReadyTimeout: council\`). ${how}`,
      );
    }
  }

  /**
   * Reminds the council of the games that still have no result, with a link and how the votes stand: every ten
   * minutes, a limited number of times. Goes by the clock alone; nothing a player does adds a reminder.
   */
  private async remindUndecided(snapshot: RunnerSnapshot): Promise<void> {
    const now = this.host.now();
    for (const entry of this.live.values()) {
      const { undecided } = entry;
      if (!undecided || entry.ended || entry.tournamentId !== snapshot.record.id) continue;
      if (entry.handle?.getState() !== 'in_progress' || undecided.reminders >= MAX_UNDECIDED_REMINDERS) continue;
      if (now - undecided.toldAt < UNDECIDED_REMINDER_MS - DUE_TOLERANCE_MS) continue;
      undecided.toldAt = now;
      undecided.reminders++;
      const game = this.snapshotOf(entry);
      const last = undecided.reminders === MAX_UNDECIDED_REMINDERS ? ' This is the last reminder.' : '';
      await this.tellCouncil(
        `⏳ Reminder ${undecided.reminders} of ${MAX_UNDECIDED_REMINDERS}: **${inlineName(entry.title, 100)}** still ` +
          `has no result after ${gameDurationText(game.playedMs ?? 0)}: ${game.channelId ? `<#${game.channelId}>` : 'its channel'}. ` +
          `Votes: ${votesText(game)}. The tournament waits for it. ${howToDecide(entry.matchId)}${last}`,
      );
    }
  }

  // --- matches ------------------------------------------------------------------------------------------------------

  private playersOf(state: TournamentState, teamId: string): string[] {
    return [...(state.teams.find((team) => team.id === teamId)?.players ?? [])];
  }

  /**
   * One pass over the encounters that should be running. Returns whether the log was changed (a forfeit for
   * players who never became free), in which case the caller looks again.
   */
  private async reconcile(
    input: RunnerSnapshot,
    state: TournamentState,
    failures: unknown[],
  ): Promise<{ snapshot: RunnerSnapshot; logChanged: boolean }> {
    let snapshot = input;
    const tournamentId = snapshot.record.id;
    const now = this.host.now();
    const active = activeEncounters(state, now).filter((entry) => entry.encounter.teamB !== null);
    const activeById = new Map(active.map((entry) => [entry.encounter.id, entry]));

    // 1. Matches the log no longer wants: the encounter is decided (forfeit, withdrawal), another game is next, the
    //    team changed (a substitute) before the game began, or the channel was deleted under the players. A game that
    //    is being played is played to its end by the players who started it: the substitute plays from the next one.
    for (const entry of [...this.live.values()]) {
      if (entry.tournamentId !== tournamentId || entry.ended || !entry.handle) continue;
      const wanted = activeById.get(entry.encounterId);
      const now = wanted
        ? [...this.playersOf(state, wanted.encounter.teamA), ...this.playersOf(state, wanted.encounter.teamB as string)]
        : [];
      const sameTeams = sameMembers(now, [...entry.teamA, ...entry.teamB]);
      const begun = ['in_progress', 'completed'].includes(entry.handle.getState());
      const fits = wanted !== undefined && wanted.gameNumber === entry.gameNumber && (sameTeams || begun);
      if (fits && !sameTeams) {
        // However the player left (their own click, the council): they do not decide this game any more.
        for (const playerId of [...entry.teamA, ...entry.teamB]) {
          if (!now.includes(playerId)) entry.handle.retirePlayer(playerId);
        }
      }
      const channelId = entry.handle.getMatch().discordChannelId;
      const channelGone = channelId !== null && !this.host.guild.channels.cache.has(channelId);
      if (fits && !channelGone) continue;
      if (fits && channelGone) {
        await this.tellCouncil(
          `⚠️ The channel of **${inlineName(entry.title, 100)}** was deleted. The game starts again with a new match.`,
        );
      }
      await this.endMatch(entry, fits ? 'The match channel was deleted' : 'The tournament moved on');
    }

    // 2. Who sees the match channels follows the council channel.
    const access = this.host.councilAccess();
    for (const entry of this.live.values()) {
      if (entry.tournamentId !== tournamentId || entry.ended || !entry.handle) continue;
      try {
        await entry.handle.setExtraAccess(access);
      } catch (error) {
        console.error(`Could not update the council's access to match ${entry.matchId}:`, error);
      }
    }

    // 3. Encounters without a match.
    let logChanged = false;
    for (const { encounter, gameNumber } of active) {
      if (this.live.has(encounter.id)) continue;
      // A result that is not in the log yet: the game is not played again while it waits.
      if (this.outcomes.some((outcome) => outcome.entry.encounterId === encounter.id)) continue;

      const teamA = this.playersOf(state, encounter.teamA);
      const teamB = this.playersOf(state, encounter.teamB as string);
      if (teamA.length === 0 || teamB.length === 0) continue;

      // Every encounter on its own: one that cannot be served does not keep the others from playing.
      try {
        const busyA = teamA.filter((id) => this.host.ports.isInMatch(id));
        const busyB = teamB.filter((id) => this.host.ports.isInMatch(id));
        if (busyA.length > 0 || busyB.length > 0) {
          if (await this.waitForBusyPlayers(snapshot, state, encounter, gameNumber, teamA, teamB, busyA, busyB)) {
            logChanged = true;
          }
          continue;
        }
        this.waitingSince.delete(encounter.id);
        const failed = this.creating.get(encounter.id);
        if (failed && now < failed.notBefore - DUE_TOLERANCE_MS) continue;

        let prepared: Awaited<ReturnType<RunnerHost['ensureCategory']>>;
        try {
          prepared = await this.host.ensureCategory(snapshot);
        } catch (error) {
          await this.creationFailed(this.titleOf(snapshot, state, encounter, gameNumber), encounter.id, error);
          continue;
        }
        snapshot = prepared.snapshot;
        await this.createMatch(snapshot, state, encounter, gameNumber, teamA, teamB, prepared.category, access);
      } catch (error) {
        console.error(`Tournament ${tournamentId}: could not serve encounter ${encounter.id}:`, error);
        failures.push(error);
      }
    }

    snapshot = await this.announce(snapshot, state, failures);
    return { snapshot, logChanged };
  }

  /**
   * A player of an encounter that is due is still in another match (a queue match that was running when the
   * tournament started). The encounter waits for them, at most as long as a ready-up takes; after that it is as if
   * they had not readied up. Returns whether the log was changed.
   */
  private async waitForBusyPlayers(
    snapshot: RunnerSnapshot,
    state: TournamentState,
    encounter: EncounterState,
    gameNumber: number,
    teamA: string[],
    teamB: string[],
    busyA: string[],
    busyB: string[],
  ): Promise<boolean> {
    const now = this.host.now();
    const title = this.titleOf(snapshot, state, encounter, gameNumber);
    const excused = [...busyA, ...busyB].filter((playerId) => this.excused.has(playerId));
    if (excused.length > 0) {
      // They were free to play a queue match: the time of a ready-up starts when that match is over.
      this.waitingSince.delete(encounter.id);
      const key = `excused:${encounter.id}:${gameNumber}`;
      if (!this.told.has(key)) {
        this.told.add(key);
        await this.tellCouncil(
          `⏱️ **${inlineName(title, 100)}** waits for ${mentions(excused)}: they were free to join a queue and are ` +
            'still in that match. Nobody forfeits; the match starts when they are done (`/match_cancel` ends the ' +
            'queue match).',
        );
      }
      return false;
    }
    const since = this.waitingSince.get(encounter.id) ?? now;
    this.waitingSince.set(encounter.id, since);
    if (now - since < readyTimeoutMsOf(encounter.settings)) return false;

    const entry: LiveEntry = {
      tournamentId: snapshot.record.id,
      matchId: `none-${encounter.id}`,
      encounterId: encounter.id,
      gameNumber,
      teamA,
      teamB,
      teamIdA: encounter.teamA,
      teamIdB: encounter.teamB as string,
      title,
      handle: null,
      ended: true,
    };
    const key = `busy:${encounter.id}:${gameNumber}`;
    if (runSettingsOf(encounter.settings).onReadyTimeout === 'council') {
      if (!this.told.has(key)) {
        this.told.add(key);
        await this.tellCouncil(
          `⏱️ **${inlineName(title, 100)}** cannot start: ${mentions([...busyA, ...busyB])} ` +
            `${busyA.length + busyB.length === 1 ? 'is' : 'are'} still in another match. It waits (setting ` +
            '`onReadyTimeout: council`); end that match with `/match_cancel`, or withdraw the player.',
        );
      }
      return false;
    }

    const outcome = await appendToLog(
      this.host.store,
      snapshot.record.id,
      (current) => {
        const fresh = current.encounters[encounter.id];
        if (!fresh || encounterOutcome(fresh).decided || nextGameNumber(fresh) !== gameNumber) return [];
        const batch = new EventBatch(current);
        this.forfeitForNoShow(batch, entry, busyA, busyB, BUSY, null);
        return batch.events;
      },
      this.cacheFor(snapshot.meta),
    );
    this.waitingSince.delete(encounter.id);
    if (outcome.appended.length === 0) return false;
    const both = busyA.length > 0 && busyB.length > 0;
    await this.tellCouncil(
      `⏱️ **${inlineName(title, 100)}** could not start in time: ${mentions([...busyA, ...busyB])} ` +
        `${busyA.length + busyB.length === 1 ? 'was' : 'were'} still in another match. ` +
        (both
          ? 'Both teams forfeit.'
          : `**${inlineName(this.teamName(state, busyA.length > 0 ? encounter.teamA : (encounter.teamB as string)), 60)}** forfeits.`) +
        ' The no-shows are recorded.',
    );
    return true;
  }

  private titleOf(
    snapshot: RunnerSnapshot,
    state: TournamentState,
    encounter: EncounterState,
    gameNumber: number,
  ): string {
    return matchNamesOf({
      record: snapshot.record,
      shortName: this.host.shortName,
      place: placeOf(state, encounter),
      teamNames: [this.teamName(state, encounter.teamA), this.teamName(state, encounter.teamB as string)],
      gameNumber,
      bestOf: encounter.settings.bestOf,
    }).title;
  }

  /** Creates the match of one game. Returns its entry, or null when it could not be set up (tried again later). */
  private async createMatch(
    snapshot: RunnerSnapshot,
    state: TournamentState,
    encounter: EncounterState,
    gameNumber: number,
    teamA: string[],
    teamB: string[],
    category: CategoryChannel,
    access: MatchExtraAccess[],
  ): Promise<LiveEntry | null> {
    const tournamentId = snapshot.record.id;
    const settings = encounter.settings;
    const teamNames: [string, string] = [
      this.teamName(state, encounter.teamA),
      this.teamName(state, encounter.teamB as string),
    ];
    const names = matchNamesOf({
      record: snapshot.record,
      shortName: this.host.shortName,
      place: placeOf(state, encounter),
      teamNames,
      gameNumber,
      bestOf: settings.bestOf,
    });
    const entry: LiveEntry = {
      tournamentId,
      matchId: uuidv4(),
      encounterId: encounter.id,
      gameNumber,
      teamA,
      teamB,
      teamIdA: encounter.teamA,
      teamIdB: encounter.teamB as string,
      title: names.title,
      handle: null,
      ended: false,
    };
    const spec: TournamentMatchSpec = {
      matchId: entry.matchId,
      tournamentId,
      encounterId: encounter.id,
      gameNumber,
      gamemodeId: this.host.gamemode.id,
      category,
      teamA,
      teamB,
      teamNames,
      title: names.title,
      textChannelName: names.textChannel,
      voiceChannelNames: names.voiceChannels,
      mapPool: mapPoolFor(this.host.gamemode, settings.teamSize),
      mapSelection: { ...settings.mapSelection },
      readyTimeoutMs: readyTimeoutMsOf(settings),
      voteTimeoutMs: voteTimeoutMsOf(settings),
      onReadyTimeout: runSettingsOf(settings).onReadyTimeout === 'council' ? 'wait' : 'cancel',
      rated: settings.rated,
      extraAccess: access,
      onEnd: (event) => {
        entry.ended = true;
        if (this.stopped) return;
        this.outcomes.push({ entry, event, game: this.snapshotOf(entry), attempts: 0 });
        this.host.kick();
      },
      onStalled: (event) => {
        if (this.stopped || entry.ended) return;
        this.stalls.push({ entry, event });
        this.host.kick();
      },
      onClose: () => {
        if (this.live.get(encounter.id) === entry) this.live.delete(encounter.id);
        if (!this.stopped) this.host.kick();
      },
    };

    // Registered before the match exists: whatever it reports while it is being set up finds its entry.
    this.live.set(encounter.id, entry);
    try {
      entry.handle = await this.host.ports.createMatch(spec);
    } catch (error) {
      if (this.live.get(encounter.id) === entry) this.live.delete(encounter.id);
      await this.creationFailed(names.title, encounter.id, error);
      return null;
    }
    this.creating.delete(encounter.id);
    const channelId = entry.handle.getMatch().discordChannelId;
    if (channelId) {
      const game = settings.bestOf > 1 ? `, game ${gameNumber} of ${settings.bestOf}` : '';
      // Once per game: a game that starts again (the council cancelled the match, say) mentions its players in the
      // new channel, that is enough.
      const linkKey = (playerId: string): string => `${encounter.id}:${gameNumber}:${playerId}`;
      const toTell = [...teamA, ...teamB].filter((playerId) => !this.linked.has(linkKey(playerId)));
      toTell.forEach((playerId) => this.linked.add(linkKey(playerId)));
      this.host.dmLater(
        toTell,
        `🎮 **${inlineName(snapshot.record.name, 100)}** — ${placeText(placeOf(state, encounter))}${game}: ` +
          `**${inlineName(teamNames[0], 60)}** (Red) vs **${inlineName(teamNames[1], 60)}** (Blue). ` +
          `Your match: <#${channelId}> — ready up there.`,
      );
    }
    console.log(
      `Tournament ${tournamentId}: match ${entry.matchId} runs ${encounter.id} game ${gameNumber} ` +
        `(${teamNames[0]} v ${teamNames[1]})`,
    );
    return entry;
  }

  /**
   * A match could not be created: nothing of it is left, and the next attempt waits, longer each time. The council
   * and the administrators are told with the first attempt only.
   */
  private async creationFailed(title: string, encounterId: string, error: unknown): Promise<void> {
    const attempts = (this.creating.get(encounterId)?.attempts ?? 0) + 1;
    const wait = CREATE_BACKOFF_MS[Math.min(attempts, CREATE_BACKOFF_MS.length) - 1];
    this.creating.set(encounterId, { attempts, notBefore: this.host.now() + wait });
    console.error(
      `Could not create the match of ${encounterId} (attempt ${attempts}), next attempt in ${wait / 1000} s:`,
      error,
    );
    if (attempts > 1) return;
    alertAdmins(`TOURNAMENT MATCH CREATION FAILED: ${title} could not be set up; it is tried again`, error);
    await this.tellCouncil(
      `⚠️ The match for **${inlineName(title, 100)}** could not be created. The bot keeps trying: after 30 seconds, ` +
        'then less and less often, at least every 5 minutes. You will not be told again.',
    );
  }

  /** Ends a live match without a result. Its outcome ('force_cancel') adds nothing to the log. Never throws. */
  private async endMatch(entry: LiveEntry, reason: string): Promise<void> {
    if (!entry.handle) return;
    try {
      await entry.handle.forceCancel(reason);
    } catch (error) {
      console.error(`Could not end tournament match ${entry.matchId}:`, error);
    }
    // forceCancel closes the match; should the close not have come through, the entry must not block the encounter.
    if (this.live.get(entry.encounterId) === entry) this.live.delete(entry.encounterId);
  }

  // --- announcing rounds -------------------------------------------------------------------------------------------

  /** The key under which a round (or the final) is recorded as announced. */
  private announcementKey(encounter: EncounterState): string {
    return encounter.round === null ? encounter.id : `r${encounter.round}`;
  }

  /**
   * Announces, once each, the rounds that have a match: the pairings with links to the match channels, byes, and
   * the encounters that still wait for a player. Going by the matches that exist (not by those this very step
   * created), a round whose announcement failed is announced by a later step.
   */
  private async announce(input: RunnerSnapshot, state: TournamentState, failures: unknown[]): Promise<RunnerSnapshot> {
    let snapshot = input;
    const tournamentId = snapshot.record.id;
    const channel = this.host.weeklyChannel(snapshot.meta);
    const keys = new Set<string>();
    for (const entry of this.live.values()) {
      const encounter = state.encounters[entry.encounterId];
      if (encounter && entry.tournamentId === tournamentId) keys.add(this.announcementKey(encounter));
    }
    for (const key of keys) {
      const memoryKey = `${tournamentId}:${key}`;
      try {
        if (!this.unstored.has(memoryKey)) {
          const known = snapshot.meta.run?.announced[key];
          // Reserved by an earlier process that may have posted it, or done.
          if (known !== undefined && !this.unposted.has(memoryKey)) continue;
          // Reserved first: an announcement is posted at most once, also when the bot dies right after posting it.
          // Noted before the write, whose answer may get lost.
          if (!this.unposted.has(memoryKey)) this.unposted.set(memoryKey, 0);
          snapshot = await this.host.mutate(tournamentId, (meta) =>
            meta.run && meta.run.announced[key] === undefined
              ? { ...meta, run: { ...meta.run, announced: { ...meta.run.announced, [key]: null } } }
              : null,
          );
          if (!channel) {
            this.unposted.delete(memoryKey);
            continue;
          }
          const messageId = await this.postRound(channel, this.roundAnnouncement(snapshot, state, key), memoryKey);
          if (messageId === null) continue;
          this.unposted.delete(memoryKey);
          this.unstored.set(memoryKey, messageId);
        }
        const messageId = this.unstored.get(memoryKey) as string;
        snapshot = await this.host.mutate(tournamentId, (meta) =>
          meta.run ? { ...meta, run: { ...meta.run, announced: { ...meta.run.announced, [key]: messageId } } } : null,
        );
        this.unstored.delete(memoryKey);
      } catch (error) {
        console.error(`Could not store the announcement of ${key} of tournament ${tournamentId}:`, error);
        failures.push(error);
      }
    }
    return snapshot;
  }

  /** Posts a round. null when Discord refused: tried again with the next step, a few times. */
  private async postRound(channel: TextChannel, content: string, memoryKey: string): Promise<string | null> {
    try {
      return (await channel.send({ content, allowedMentions: { parse: [] } })).id;
    } catch (error) {
      console.error(`Could not announce ${memoryKey}:`, error);
      const attempts = (this.unposted.get(memoryKey) ?? 0) + 1;
      if (attempts >= ROUND_POST_ATTEMPTS) {
        this.unposted.delete(memoryKey);
        alertAdmins(`TOURNAMENT ROUND NOT ANNOUNCED: ${memoryKey} in <#${channel.id}>`, error);
      } else {
        this.unposted.set(memoryKey, attempts);
      }
      return null;
    }
  }

  private roundAnnouncement(snapshot: RunnerSnapshot, state: TournamentState, key: string): string {
    const name = inlineName(snapshot.record.name, 100);
    const team = (teamId: string): string => {
      const found = state.teams.find((candidate) => candidate.id === teamId);
      return `**${inlineName(found?.name ?? '?', 60)}** (${mentions(found?.players ?? [])})`;
    };
    const where = (encounter: EncounterState): string => {
      const channelId = this.channelOf(encounter.id);
      if (channelId) return `<#${channelId}>`;
      return encounterOutcome(encounter).decided ? 'decided' : 'the match channel follows';
    };
    const final = state.final && state.final.encounterId === key ? state.encounters[key] : null;
    if (final) {
      return [
        `🏆 **The final of ${name}** (best of ${final.settings.bestOf}):`,
        `${team(final.teamA)} vs ${team(final.teamB as string)} — ${where(final)}`,
        'Everybody else can join the queues again.',
      ].join('\n');
    }
    const round = state.rounds.find((candidate) => `r${candidate.number}` === key);
    if (!round) return `▶️ **${name}**: the next matches are ready.`;
    const lines = [`▶️ **Round ${round.number} of ${totalRounds(state)}** of ${name}:`];
    for (const id of round.encounterIds) {
      const encounter = state.encounters[id];
      if (encounter.teamB === null) lines.push(`${team(encounter.teamA)} has a bye.`);
      else lines.push(`${team(encounter.teamA)} vs ${team(encounter.teamB)} — ${where(encounter)}`);
    }
    lines.push('Everybody gets the link to their match by DM. Ready up in your match channel!');
    const text = lines.join('\n');
    return text.length <= 1900 ? text : `${text.slice(0, 1890)}\n…`;
  }

  // --- withdrawing -------------------------------------------------------------------------------------------------

  /**
   * Takes the results of matches that are decided but still busy announcing it into the log now (the report that
   * follows repeats as nothing, it carries the same match id), together with everything else that is waiting.
   */
  async storeDecided(snapshot: RunnerSnapshot): Promise<void> {
    for (const entry of this.live.values()) {
      if (entry.tournamentId !== snapshot.record.id || entry.ended || !entry.handle) continue;
      if (this.outcomes.some((outcome) => outcome.entry === entry)) continue;
      const match = entry.handle.getMatch();
      if (match.outcome !== 'completed' || (match.winningTeam !== 1 && match.winningTeam !== 2)) continue;
      this.outcomes.push({
        entry,
        event: {
          matchId: entry.matchId,
          outcome: 'completed',
          reason: match.resultSource === 'forced' ? 'forced_result' : 'votes',
          winningTeam: match.winningTeam,
          resultSource: match.resultSource === 'forced' ? 'forced' : 'votes',
          ...(match.forcedBy ? { forcedBy: match.forcedBy } : {}),
        },
        game: this.snapshotOf(entry),
        attempts: 0,
      });
    }
    await this.storeOutcomes(snapshot);
  }

  /**
   * A player leaves the running tournament. While the main stage is played and a standby player is waiting, that
   * player takes the place (in list order); without one the team is withdrawn and forfeits what it is playing. A
   * standby player simply leaves. Recorded as a no-show (mid-event drop). Results of matches that ended before are
   * stored first, so a game that was won is not turned into a forfeit by a withdrawal right after it.
   *
   * A game that is being played goes on when a standby player takes over: it is decided by the players who started
   * it, and the substitute plays from the next game on. Otherwise a team that is losing could have its game started
   * again from 0:0 by one player leaving. Who left keeps the vote they have cast and casts no other; the majority is
   * still counted over all the players of the match. When that makes a majority impossible, the council decides (it
   * is told at once). A match that has not begun (ready-up, map bans) starts again with the substitute.
   */
  async withdraw(snapshot: RunnerSnapshot, playerId: string): Promise<WithdrawalResult> {
    const tournamentId = snapshot.record.id;
    await this.storeDecided(snapshot);
    // A result of the player's own match that could not be stored: the withdrawal waits, it must not turn a game
    // that was won into a forfeit.
    const unsaved = this.outcomes.some(
      (outcome) =>
        outcome.entry.tournamentId === tournamentId &&
        (outcome.entry.teamA.includes(playerId) || outcome.entry.teamB.includes(playerId)),
    );
    if (unsaved) throw new Error(`a result of ${playerId}'s match is not stored yet; the withdrawal is not done`);
    const result: WithdrawalResult = { kind: 'failed', state: null };
    const entry = [...this.live.values()].find(
      (candidate) =>
        candidate.tournamentId === tournamentId &&
        !candidate.ended &&
        candidate.handle !== null &&
        (candidate.teamA.includes(playerId) || candidate.teamB.includes(playerId)),
    );
    const outcome = await appendToLog(
      this.host.store,
      tournamentId,
      (state) => {
        const now = this.host.now();
        const batch = new EventBatch(state);
        const asPlayer: CommandContext = { now, actor: playerId, role: 'player' };
        const phase = getPhase(state);
        const team = state.teams.find((candidate) => candidate.players.includes(playerId));
        delete result.team;
        delete result.substitute;
        if (phase === 'completed' || phase === 'cancelled') {
          result.kind = 'over';
          return [];
        }
        if (!team) {
          if (!state.standby.includes(playerId)) {
            result.kind = 'notIn';
            return [];
          }
          if (!standbyInUse(state)) {
            result.kind = 'over';
            return [];
          }
          const left = batch.run((current) => withdrawPlayer(current, { playerId, reason: 'withdrew' }, asPlayer));
          result.kind = left.ok ? 'standby' : 'failed';
          if (left.ok) {
            batch.run((current) => recordNoShow(current, { kind: 'midEventDrop', playerId }, SYSTEM(now)));
          }
          return left.ok ? batch.events : [];
        }
        result.team = team;
        if (team.withdrawn) {
          result.kind = 'over';
          return [];
        }
        // Not in the final: there is nothing to withdraw from any more, and nothing a no-show could be recorded for.
        if (!hasSomethingLeft(state, playerId)) {
          result.kind = 'over';
          return [];
        }
        const open = openEncounters(state).find(
          (encounter) => encounter.teamA === team.id || encounter.teamB === team.id,
        );
        const substitute = standbyInUse(state) ? state.standby[0] : undefined;
        if (substitute !== undefined) {
          const swapped = batch.run((current) =>
            substitutePlayer(
              current,
              { teamId: team.id, out: playerId, in: substitute, reason: 'withdrew; a standby player takes the place' },
              AS_COUNCIL(now),
            ),
          );
          if (!swapped.ok) {
            result.kind = 'failed';
            return [];
          }
          result.kind = 'substituted';
          result.substitute = substitute;
        } else {
          const left = batch.run((current) => withdrawPlayer(current, { playerId, reason: 'withdrew' }, asPlayer));
          if (!left.ok) {
            result.kind = 'failed';
            return [];
          }
          // A team that is short of a player cannot play on: without a substitute it is out.
          if (!batch.state.teams.find((candidate) => candidate.id === team.id)?.withdrawn) {
            batch.run((current) =>
              withdrawTeam(
                current,
                { teamId: team.id, reason: 'a player withdrew and there is no standby player' },
                AS_COUNCIL(now),
              ),
            );
          }
          result.kind = 'teamWithdrawn';
        }
        batch.run((current) =>
          recordNoShow(
            current,
            { kind: 'midEventDrop', playerId, teamId: team.id, ...(open ? { encounterId: open.id } : {}) },
            SYSTEM(now),
          ),
        );
        batch.run((current) => advance(current, SYSTEM(now)));
        return batch.events;
      },
      this.cacheFor(snapshot.meta),
    );
    result.state = outcome.state;
    // Decided in one go with the state the match has now: whether it is being played cannot change in between.
    if (entry?.handle && !entry.ended && (result.kind === 'substituted' || result.kind === 'teamWithdrawn')) {
      const goesOn = result.kind === 'substituted' && entry.handle.getState() === 'in_progress';
      if (goesOn) entry.handle.retirePlayer(playerId);
      result.match = {
        matchId: entry.matchId,
        game: this.snapshotOf(entry),
        then: goesOn ? 'goesOn' : result.kind === 'substituted' ? 'restarts' : 'ends',
      };
      if (!goesOn && !['completed', 'cancelled'].includes(entry.handle.getState())) {
        await this.endMatch(entry, result.kind === 'substituted' ? 'A player was replaced' : 'A team withdrew');
      }
    }
    return result;
  }

  /**
   * What a withdrawal that is in the log did, for a caller who does not know (the store's reply was lost): null
   * when the log has no withdrawal of this player.
   */
  async withdrawalInLog(tournamentId: string, playerId: string): Promise<WithdrawalResult | null> {
    const loaded = await loadLog(this.host.store, tournamentId);
    if (!loaded) return null;
    const { state, events } = loaded;
    if (participantsOf(state).includes(playerId)) return null;
    if (!state.noShows.some((noShow) => noShow.kind === 'midEventDrop' && noShow.playerId === playerId)) return null;
    const swap = [...events].reverse().find((event) => event.type === 'playerSubstituted' && event.out === playerId);
    if (swap && swap.type === 'playerSubstituted') {
      const team = state.teams.find((candidate) => candidate.id === swap.teamId);
      return { kind: 'substituted', state, substitute: swap.in, ...(team ? { team } : {}) };
    }
    const team = state.teams.find((candidate) => candidate.formerPlayers.includes(playerId));
    if (!team) return { kind: 'standby', state };
    // As the withdrawal saw the team: with the player still in it.
    return { kind: 'teamWithdrawn', state, team: { ...team, players: [...team.players, playerId] } };
  }

  // --- stopping ----------------------------------------------------------------------------------------------------

  /**
   * Ends every live match of a tournament without a result (it was cancelled, or is over) and forgets what was
   * pending for it.
   */
  async endAll(tournamentId: string, reason: string): Promise<void> {
    this.outcomes = this.outcomes.filter((outcome) => outcome.entry.tournamentId !== tournamentId);
    this.stalls = this.stalls.filter((stall) => stall.entry.tournamentId !== tournamentId);
    for (const entry of [...this.live.values()]) {
      if (entry.tournamentId !== tournamentId) continue;
      if (!entry.ended && entry.handle) await this.endMatch(entry, reason);
    }
    this.waitingSince.clear();
    this.creating.clear();
    this.released.delete(tournamentId);
  }

  /**
   * The bot shuts down: outcomes that are waiting are stored if the store lets them (a last attempt; what is left is
   * found again through the stored match results), then every live match is ended. Nothing is reported afterwards.
   */
  async shutdown(snapshot: RunnerSnapshot | null): Promise<void> {
    if (snapshot && this.outcomes.length > 0) {
      try {
        await this.storeOutcomes(snapshot);
        await this.settleResults();
      } catch (error) {
        console.error('Could not store the pending tournament results at shutdown:', error);
      }
    }
    this.stopped = true;
    for (const entry of [...this.live.values()]) {
      if (!entry.ended && entry.handle) await this.endMatch(entry, 'The bot is restarting');
    }
    await this.host.ports.drain();
  }

  private async tellCouncil(content: string): Promise<void> {
    const channel = this.host.councilChannel();
    if (!channel) {
      console.log(`[tournament council] ${content}`);
      return;
    }
    try {
      await channel.send({ content: content.slice(0, 1990), allowedMentions: { parse: [] } });
    } catch (error) {
      console.error('Could not post to the tournament council channel:', error);
    }
  }
}
