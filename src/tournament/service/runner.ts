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
import type { CategoryChannel, Guild, TextChannel, VoiceChannel } from 'discord.js';
import { v4 as uuidv4 } from 'uuid';
import type { MatchEndEvent, MatchExtraAccess, MatchStalledEvent } from '../../services/match_handler';
import type { GamemodeConfig } from '../../types';
import { alertAdmins } from '../../services/admin_alerts';
import {
  enterScore,
  forfeitEncounter,
  gameSettings,
  recordNoShow,
  reportGame,
  startFinal,
  withdrawPlayer,
  withdrawTeam,
} from '../commands';
import { encounterOutcome, nextGameNumber } from '../encounter';
import { inlineName } from '../format';
import { activeEncounters, currentSettings, getPhase, isShort, openEncounters, totalRounds } from '../queries';
import type { AppendCache, TournamentRecord, TournamentStore } from '../storage/types';
import type {
  CommandContext,
  EncounterState,
  TeamState,
  TournamentEvent,
  TournamentSettings,
  TournamentState,
} from '../types';
import { appendToLog, bundle, EventBatch, loadLog, whatIsDue } from './core_log';
import type { AcceptedGame, LiveMatch, LoggedGame, ResultVerdict, TournamentMatchSpec, TournamentPorts } from './ports';
import {
  canStillBeDecided,
  gameDurationText,
  hasSomethingLeft,
  mapPoolFor,
  matchNamesOf,
  participantsOf,
  placeOf,
  placeText,
  readyTimeoutMsOf,
  runSettingsOf,
  standbyInUse,
  voteTimeoutMsOf,
} from './running';
import type { ServiceMeta } from './meta';
import { ScorableGame, ScorableGames, SCORE_TEXT, scoreRow } from './scores';
import { holdsOf, keptOutOf } from './queue_hold';
import { BUSY, missedReadyUps, PLACE_OPEN, shortTeamsOf, WaitingEncounter, waitingEncounters } from './short_teams';
import { VoiceMover } from './voice';
import { isTestPlayer, mention } from '../../utils/test_players';
import { isSimMatch, simMatchId } from './sim_ports';
import { refusesVote, simPlanOf, simScore } from './sims';
import { plural, pluralWord, wholeLines } from '../../utils/text';
import { withTimeout } from '../../utils/timeout';

export interface RunnerSnapshot {
  record: TournamentRecord;
  meta: ServiceMeta;
}

/** Proposed to the council with a message: a button per standby player who could play for this team. */
export interface PlaceProposal {
  teamId: string;
  /** Whom they would replace; none of them: a place is open. */
  out: readonly string[];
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
  /**
   * Posts to the council channel (at most once, never throws). `undo` is the id of the decision the post is about: it
   * gets the button that takes it back. `places`: it also gets buttons for putting standby players into these teams.
   */
  tellCouncil(tournamentId: string, content: string, undo?: string, places?: readonly PlaceProposal[]): Promise<void>;
  lounge(): VoiceChannel | null;
  /** Tells the council, once per tournament, that players cannot be moved between voice channels. */
  moveFailed(tournamentId: string, missingPermission: boolean): void;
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

/** A step waits this long for the requests to Discord that belong to its matches; then others get the lock. */
const SETUP_WAIT_MS = 10 * 1000;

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
  /** Whether its players are moved between the lounge and its voice channels (setting `autoMoveVoice`). */
  autoMove: boolean;
  /** null while the match is being set up; that may go on after the step that asked for it, see setUp. */
  handle: LiveMatch | null;
  /** The step that asked for the match did not wait for it any longer. */
  late?: boolean;
  /** Nobody wants the match any more, although it is still being set up: it ends as soon as it is there. */
  unwanted?: string;
  /** The voice channels of the game before that it takes over. */
  kept?: KeptVoice;
  /** The match has an outcome (completed or cancelled); its channels are still there until it closes. */
  ended: boolean;
  /** It has ended, and the encounter has another game. */
  goesOn?: boolean;
  /** The time for a result ran out: when the council was last told, and how many reminders it got. */
  undecided?: { toldAt: number; reminders: number };
}

/** Said by the council about a result it forces: why (for the council), and what everybody may read. */
export interface ForcedNote {
  reason?: string;
  publicNote?: string;
}

/** The voice channels of an encounter between two of its games: the players stay in them, see voiceClosing. */
interface KeptVoice {
  tournamentId: string;
  channelIds: [string, string];
  players: string[];
  since: number;
  /** As LiveEntry.autoMove. */
  autoMove: boolean;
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

/**
 * Something to say once the append it belongs to has gone through: to the council (with the decision it is about, if
 * that can be taken back), or to players by DM.
 */
type Note =
  | string
  | { council: string; undo: string | null; places?: readonly PlaceProposal[] }
  | { to: string[]; content: string };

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
  /** The team is short of a player now: the council decides who gets the place. */
  | 'teamShort'
  /** Nobody is left in the team: it is out. */
  | 'teamWithdrawn'
  | 'failed';

export interface WithdrawalResult {
  kind: WithdrawalKind;
  state: TournamentState | null;
  team?: TeamState;
  /**
   * The team had a match when the player left: how it stood, and what became of it. 'goesOn': it was being played
   * and is played to its end; 'waits': it had not begun and starts again when the place is filled; 'ends': the team is
   * out.
   */
  match?: { matchId: string; game: GameSnapshot; then: 'goesOn' | 'waits' | 'ends' };
  /** The decision in the log that this withdrawal is, for the button that takes it back. */
  decision?: string;
}

const SYSTEM = (now: number): CommandContext => ({ now, actor: 'system', role: 'system' });
/** What only the council may do in the core (forfeits, withdrawing a team), done by the bot on its behalf. */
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

/** The next game of an encounter starts at once; when it has not by then, the players go back to the lounge. */
const KEEP_VOICE_MS = 60 * 1000;

const mentions = (playerIds: readonly string[]): string => playerIds.map(mention).join(' ');
const sameMembers = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id) => b.includes(id));

/** For the results of a tournament with simulated players, see ResultVerdict. */
const testOf = (meta: ServiceMeta): { test?: true } => (meta.sims ? { test: true } : {});

/** How a game stood: "Red 1, Blue 2 (4 players, 3 votes needed)". */
export function votesText(game: Pick<GameSnapshot, 'votes' | 'players'>): string {
  return (
    `Red ${game.votes.team1.length}, Blue ${game.votes.team2.length} (${plural(game.players.length, 'player')}, ` +
    `${plural(Math.floor(game.players.length / 2) + 1, 'vote')} needed)`
  );
}

/** What the council can do about a match that is not decided by its players. */
export function howToDecide(matchId: string): string {
  const id = matchId.slice(0, 8);
  const console =
    'Decide with **Matches & results** on the console: set the result, or start the game again with a new match. ';
  if (isSimMatch(matchId)) return console.trimEnd();
  return (
    console +
    `Administrators can also use \`/match_force_result match:${id} team:red\` (team A) or \`team:blue\` (team B), ` +
    `and \`/match_cancel match:${id}\` (a new match follows).`
  );
}

/**
 * What the log says about every game that a match was made for: its winner as it stands, or that it has none (any more,
 * or because what it was a game of is gone). With whoever decided that last; empty while the council had no hand in any
 * result.
 */
export function loggedGames(state: TournamentState): LoggedGame[] {
  const byId = new Map(state.events.map((event) => [event.id, event]));
  const touched = new Map<string, { by: string; reason?: string }>();
  const matches = new Map<string, { key: string; encounterId: string; gameNumber: number; rated: boolean }>();
  let last: { by: string; reason?: string } | null = null;
  for (const event of state.events) {
    if (event.type === 'gameStarted' && event.matchId) {
      const { encounterId, gameNumber, settings } = event;
      matches.set(event.matchId, {
        key: `${encounterId}:${gameNumber}`,
        encounterId,
        gameNumber,
        rated: settings.rated,
      });
    }
    if (event.type !== 'gameOverridden' && event.type !== 'eventReverted') continue;
    last = { by: event.actor, ...(event.reason ? { reason: event.reason } : {}) };
    let base: TournamentEvent | undefined = event;
    while (base?.type === 'eventReverted') base = byId.get(base.targetId);
    if (base && 'gameNumber' in base) touched.set(`${base.encounterId}:${base.gameNumber}`, last);
  }
  if (last === null) return [];
  const games: LoggedGame[] = [];
  for (const [matchId, { key, encounterId, gameNumber, rated }] of matches) {
    const game = state.encounters[encounterId]?.games[gameNumber - 1];
    const winner = game?.matchId === matchId ? game.result?.winner : undefined;
    if (winner === 'draw') continue;
    games.push({
      matchId,
      winningTeam: winner === undefined ? null : winner === 'A' ? 1 : 2,
      rated,
      ...(touched.get(key) ?? last),
    });
  }
  return games;
}

/**
 * Every game of the log that was played in a match and has a winner. A game only gets the id of a match together with
 * its result: one that the council decided without a match has none.
 */
export function acceptedGames(state: TournamentState): AcceptedGame[] {
  const off = new Set([...state.reverted, ...state.skipped.map(({ eventId }) => eventId)]);
  const reports = new Map<string, TournamentEvent & { type: 'gameReported' }>();
  for (const event of state.events) {
    if (event.type === 'gameReported' && !off.has(event.id))
      reports.set(`${event.encounterId}:${event.gameNumber}`, event);
  }
  return Object.values(state.encounters).flatMap(({ id, games, settings }) =>
    games.flatMap(({ matchId, number, result }) => {
      const report = reports.get(`${id}:${number}`);
      if (!matchId || !report || !result || result.winner === 'draw') return [];
      const forcedBy = report.role === 'council' ? report.actor : undefined;
      return [
        {
          matchId,
          winningTeam: result.winner === 'A' ? (1 as const) : (2 as const),
          rated: settings.rated,
          at: result.reportedAt,
          ...(forcedBy ? { forcedBy } : {}),
        },
      ];
    }),
  );
}

export class TournamentRunner {
  /** The live match of each encounter, by encounter id. At most one per encounter. */
  private readonly live = new Map<string, LiveEntry>();
  /** Outcomes of matches that are not in the log yet, oldest first. */
  /** Until when the current step waits for new matches, and the ones that are being set up. */
  private setUpBy = 0;
  private readonly settingUp = new Set<Promise<unknown>>();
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
  /** Per encounter: since when it waits for a queue match of somebody the council released by hand. That has a limit. */
  private readonly releasedSince = new Map<string, number>();
  /** Results the log has decided on but whose stored MatchResult does not say so yet, by match id. */
  private readonly unsettled = new Map<string, ResultVerdict>();
  /** Since when this process watches the encounters that wait for a place to be filled, by tournament. */
  private readonly watchingSince = new Map<string, number>();
  /** Things the council was told once (an encounter that waits). */
  private readonly told = new Set<string>();
  /** Tournaments whose stored results were compared with the log in this process. */
  private readonly recovered = new Set<string>();
  /** Rounds this process has reserved but not posted yet, with the failed attempts. By tournament and key. */
  private readonly unposted = new Map<string, number>();
  /** Rounds that are posted but whose message id is not stored yet: never posted a second time. */
  private readonly unstored = new Map<string, string>();
  /** Voice channels waiting for the next game of their encounter, by encounter id. */
  private readonly keptVoice = new Map<string, KeptVoice>();
  /** Per tournament: the length of the log for which the stored results are known to say what the log says. */
  private readonly corrected = new Map<string, number>();
  /** See noteForced. */
  private readonly forcedNotes = new Map<string, Map<string, ForcedNote>>();
  /** The decided games that can get a score from their players, see scores.ts. */
  private readonly scorable: ScorableGames;
  private readonly voice: VoiceMover;
  private stopped = false;

  constructor(private readonly host: RunnerHost) {
    this.scorable = new ScorableGames(() => host.now());
    this.voice = new VoiceMover({
      guild: host.guild,
      lounge: () => host.lounge(),
      moveFailed: (tournamentId, missingPermission) => host.moveFailed(tournamentId, missingPermission),
    });
  }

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

  /** The live match with this id while it is undecided, for the council; null when there is none (any more). */
  undecidedMatch(matchId: string): LiveMatch | null {
    return [...this.live.values()].find((entry) => entry.matchId === matchId && !entry.ended)?.handle ?? null;
  }

  /** A decided game whose players can enter the score, by the match it was played in; null when they cannot. */
  scorableGame(tournamentId: string, matchId: string | undefined, sentAt?: number): ScorableGame | null {
    return this.stopped ? null : this.scorable.get(tournamentId, matchId, sentAt);
  }

  /** Says something in the channel in which the score of this game is entered. In the background, best effort. */
  sayAboutScore(game: ScorableGame, content: string, withButton = false): void {
    const entry = this.live.get(game.encounterId);
    if (this.stopped || !entry || entry.matchId !== game.shownIn) return;
    const channelId = entry.handle?.getMatch().discordChannelId;
    const channel = channelId ? this.host.guild.channels.cache.get(channelId) : undefined;
    void (channel as TextChannel | undefined)
      ?.send({ content, allowedMentions: { parse: [] }, ...(withButton ? { components: [scoreRow(game)] } : {}) })
      .catch((error) => console.error(`Could not post about the score of match ${game.matchId}:`, error));
  }

  /** The result of a game is in the log: its players can enter the score while the channel is there. */
  private offerScore(entry: LiveEntry, state: TournamentState): void {
    const encounter = state.encounters[entry.encounterId];
    const minutes = encounter ? runSettingsOf(this.settingsFor(state, encounter)).scoreEntryMinutes : 0;
    const known = encounter?.games[entry.gameNumber - 1];
    if (minutes === 0 || !known?.result || known.matchId !== entry.matchId) return;
    if (this.live.get(entry.encounterId) !== entry) return;
    const team = (id: string, players: string[]) => ({ id, name: this.teamName(state, id), players });
    const game: ScorableGame = {
      tournamentId: entry.tournamentId,
      matchId: entry.matchId,
      encounterId: entry.encounterId,
      gameNumber: entry.gameNumber,
      title: entry.title,
      teams: [team(entry.teamIdA, entry.teamA), team(entry.teamIdB, entry.teamB)],
      shownIn: entry.matchId,
    };
    entry.goesOn = !encounterOutcome(encounter).decided;
    this.scorable.open(game);
    // Between two games of an encounter the channel only stays for a moment.
    this.sayAboutScore(game, SCORE_TEXT.offer(game, entry.goesOn ? null : minutes), true);
  }

  /** Encounters with an undecided match, and the match. */
  undecidedMatches(tournamentId: string): Map<string, { matchId: string; gameNumber: number; state: string }> {
    const found = new Map<string, { matchId: string; gameNumber: number; state: string }>();
    for (const entry of this.live.values()) {
      if (entry.tournamentId !== tournamentId || entry.ended || !entry.handle) continue;
      found.set(entry.encounterId, {
        matchId: entry.matchId,
        gameNumber: entry.gameNumber,
        state: entry.handle.getState(),
      });
    }
    return found;
  }

  /** Outcomes that are waiting to be stored. */
  pendingOutcomes(): number {
    return this.outcomes.length;
  }

  /** What somebody of the council says about the result they force on this match; stored with the result. */
  noteForced(matchId: string, by: string, note: ForcedNote): void {
    // By person: two may decide the match at the same moment, and only one of them does.
    this.forcedNotes.set(matchId, new Map(this.forcedNotes.get(matchId)).set(by, note));
  }

  // --- the step ----------------------------------------------------------------------------------------------------

  /**
   * Brings the matches in line with the log of a running tournament: stores what ended, ends what no longer fits,
   * creates what is due, announces new rounds. Idempotent; a step that fails half-way is repeated by the next.
   */
  async step(input: RunnerSnapshot): Promise<StepResult> {
    let snapshot = input;
    const tournamentId = snapshot.record.id;
    this.setUpBy = Date.now() + SETUP_WAIT_MS;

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
          if (entry.tournamentId === tournamentId && !entry.ended) {
            await this.endMatch(entry, 'The tournament is over');
          }
        }
        break;
      }

      // Outcomes of another tournament (one that was cancelled while it was played) hold nothing up here.
      const waiting = this.outcomes.some(({ entry }) => entry.tournamentId === tournamentId);
      if (!waiting && !state.paused && this.isDue(state)) {
        // Whoever decided the last game goes on by themselves. This is for when that did not happen.
        const { state: next } = await appendToLog(
          this.host.store,
          tournamentId,
          (current) => {
            const batch = new EventBatch(current);
            batch.advance(this.host.now());
            return batch.events;
          },
          this.cacheFor(snapshot.meta),
        );
        state = next;
      }

      const reconciled = await this.reconcile(snapshot, state, failures);
      snapshot = reconciled.snapshot;
      if (!reconciled.logChanged) break;
    }
    try {
      await this.correctResults(tournamentId, state as TournamentState);
    } catch (error) {
      console.error(`Tournament ${tournamentId}: could not correct the stored results, it is tried again:`, error);
      failures.push(error);
    }
    return { snapshot, state: state as TournamentState, failures };
  }

  /** Whether the next round or the final can be paired. */
  private isDue(state: TournamentState): boolean {
    const result = whatIsDue(state, this.host.now());
    return result.ok && result.events.length > 0;
  }

  /**
   * Keeps exactly those out of the queues who still have something to play, and notes who is needed again after
   * having been free, see `excused`.
   */
  private async syncQueueBlock(snapshot: RunnerSnapshot, state: TournamentState): Promise<void> {
    const { id, name } = snapshot.record;
    const { players, byCouncil } = keptOutOf(state, snapshot.meta, this.host.now());
    const blocked = new Set(players);
    const free = this.released.get(id);
    const holds = holdsOf(snapshot.meta);
    for (const playerId of blocked) {
      if (holds.get(playerId) === 'released') continue;
      if (free?.has(playerId) && this.host.ports.isInMatch(playerId)) this.excused.add(playerId);
    }
    this.released.set(id, new Set(participantsOf(state).filter((playerId) => !blocked.has(playerId))));
    for (const playerId of [...this.excused]) {
      if (!this.host.ports.isInMatch(playerId)) this.excused.delete(playerId);
    }
    await this.host.ports.syncQueueBlock({ id, name }, players, byCouncil);
  }

  /**
   * After a start of the bot: a game whose result is in the log but whose MatchResult is not stored gets it. One whose
   * MatchResult is stored but whose result is not in the log (the process died between the two) is reported now, so it
   * is neither lost nor played again. What the log does not take is
   * marked as refused and never offered again. Rejects when that could not be done: the step then creates no match
   * and the next tick tries again.
   */
  private async recover(snapshot: RunnerSnapshot): Promise<void> {
    const tournamentId = snapshot.record.id;
    try {
      const log = await loadLog(this.host.store, tournamentId);
      if (log) await this.restoreResults(snapshot, log.state);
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
              verdicts.set(result.matchId, { accepted: true, rated, ...testOf(snapshot.meta) });
              continue;
            }
            if (encounter.games[result.gameNumber - 1]?.result) {
              refuse('the game has a result already');
              continue;
            }
            const first = batch.events.length;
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
            verdicts.set(result.matchId, { accepted: true, rated, ...testOf(snapshot.meta) });
            bundle(batch.events.slice(first), ['gameReported']);
            batch.advance(now);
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
        await this.host.tellCouncil(
          snapshot.record.id,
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
  async settleRest(snapshot: RunnerSnapshot, state: TournamentState): Promise<void> {
    const tournamentId = snapshot.record.id;
    await this.settleResults();
    for (const result of await this.host.ports.storedResults(tournamentId)) {
      const encounter = state.encounters[result.encounterId];
      const known = encounter?.games.some((game) => game.matchId === result.matchId && game.result);
      await this.host.ports.settleResult(
        result.matchId,
        known
          ? { accepted: true, rated: encounter.settings.rated, ...testOf(snapshot.meta) }
          : { accepted: false, reason: 'the tournament was over before the result was counted' },
      );
    }
    if (this.unsettled.size > 0) throw new Error('some results are not settled yet');
    await this.restoreResults(snapshot, state);
  }

  private async restoreResults({ record, meta }: RunnerSnapshot, state: TournamentState): Promise<void> {
    const games = acceptedGames(state).map((game) => ({ ...game, ...testOf(meta) }));
    if (games.length > 0) await this.host.ports.restoreResults(record.id, games);
  }

  /**
   * The council changed the result of a game, took a forced one back, or undid one of those: the stored result of the
   * match follows the log (and with it the ratings, if it is rated). Compares instead of remembering what to do, so it
   * does not matter which decision it was, or whether the bot died in between. Rejects when that could not be stored.
   */
  async correctResults(tournamentId: string, state: TournamentState): Promise<void> {
    if (this.corrected.get(tournamentId) === state.events.length) return;
    const games = loggedGames(state);
    if (games.length > 0) await this.host.ports.correctResults(tournamentId, games);
    // A result that is not settled yet is not corrected yet either.
    if (this.unsettled.size === 0) this.corrected.set(tournamentId, state.events.length);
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
            return this.eventsForOutcome(state, outcome, notes, snapshot);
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
          await this.host.tellCouncil(
            snapshot.record.id,
            `⚠️ The result of **${inlineName(outcome.entry.title, 100)}** could not be saved yet (the storage ` +
              'fails). It is not lost: the bot keeps trying.',
          );
        }
        continue;
      }
      this.outcomes = this.outcomes.filter((candidate) => candidate !== outcome);
      if (outcome.verdict?.accepted && !isSimMatch(outcome.entry.matchId)) this.offerScore(outcome.entry, stored);
      if (outcome.verdict) this.unsettled.set(outcome.entry.matchId, outcome.verdict);
      // An earlier attempt whose reply was lost did arrive: the retry had nothing to add, and what that attempt
      // wanted to say is said now.
      const said =
        notes.length === 0 && outcome.unsentNotes && this.isInLog(stored, outcome) ? outcome.unsentNotes : notes;
      await this.say(tournamentId, said);
    }
  }

  private async say(tournamentId: string, notes: readonly Note[]): Promise<void> {
    for (const note of notes) {
      if (typeof note === 'string') await this.host.tellCouncil(tournamentId, note);
      else if ('council' in note) {
        await this.host.tellCouncil(tournamentId, note.council, note.undo ?? undefined, note.places);
      } else this.host.dmLater(note.to, note.content);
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
  private eventsForOutcome(
    state: TournamentState,
    outcome: Outcome,
    notes: Note[],
    { record, meta }: RunnerSnapshot,
  ): TournamentEvent[] {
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
        ? { accepted: true, rated: encounter?.settings.rated ?? false, ...testOf(meta) }
        : { accepted: false, reason: reported.error.message };
      if (!reported.ok) {
        notes.push(
          `⚠️ The result of ${where} was **not counted** for the tournament (${reported.error.message}). ` +
            `The encounter was decided otherwise in the meantime. Votes: ${votesText(outcome.game)}. It is not rated ` +
            'either.',
        );
        return [];
      }
      if (reported.events.length > 0) {
        const decision = bundle(batch.events, ['gameReported']);
        const said = forced ? this.forcedNotes.get(entry.matchId)?.get(event.forcedBy ?? '') : undefined;
        const lead = batch.events.find((candidate) => candidate.id === decision);
        if (lead && said?.publicNote) lead.publicNote = said.publicNote;
        if (lead?.type === 'gameReported' && said?.reason) lead.reason = said.reason;
        const note = this.resultNote(state, outcome, said?.reason);
        notes.push(decision ? { council: note, undo: decision } : note);
        const { encounterId, gameNumber } = entry;
        if (meta.sims?.scores && isSimMatch(entry.matchId)) {
          const side = event.winningTeam === 1 ? 'A' : 'B';
          const score = simScore(record.config.seed, encounterId, gameNumber, side);
          const by: CommandContext = { now, actor: (side === 'A' ? entry.teamA : entry.teamB)[0], role: 'player' };
          batch.run((current) => enterScore(current, { encounterId, gameNumber, side, score }, by));
        }
      }
      batch.advance(now);
      return batch.events;
    }

    if (event.reason === 'ready_timeout') {
      if (!encounter || encounterOutcome(encounter).decided || nextGameNumber(encounter) !== entry.gameNumber) {
        return [];
      }
      const notReady = event.notReadyPlayers ?? [];
      if (state.paused) {
        notes.push(
          `⏸️ The time to ready up ran out in ${where} while the tournament is paused: nobody forfeits. The match ` +
            'starts again when the tournament goes on.',
        );
        return [];
      }
      const lateA = notReady.filter((id) => entry.teamA.includes(id));
      const lateB = notReady.filter((id) => entry.teamB.includes(id));
      if (lateA.length === 0 && lateB.length === 0) return [];
      const consequences: Note[] = [];
      const undo = this.forfeitForNoShow(batch, entry, lateA, lateB, 'not ready in time', consequences);
      const by = lateA.length > 0 && lateB.length > 0 ? 'both' : lateA.length > 0 ? 'A' : 'B';
      const nameA = inlineName(this.teamName(state, entry.teamIdA), 60);
      const nameB = inlineName(this.teamName(state, entry.teamIdB), 60);
      notes.push(
        {
          council:
            `⏱️ Ready-up timed out in ${where}. Not ready: ${mentions(notReady)}. ` +
            (by === 'both'
              ? `Both teams forfeit (**${nameA}** and **${nameB}**): nobody gets the win.`
              : `**${by === 'A' ? nameA : nameB}** forfeits, **${by === 'A' ? nameB : nameA}** gets the walkover.`) +
            ' The no-shows are recorded. If this is wrong, undo it.',
          undo,
        },
        ...consequences,
      );
      return batch.events;
    }

    // Cancelled without a consequence for the tournament (an administrator, a withdrawal, a shutdown): the next
    // step creates a fresh match for the same game.
    return [];
  }

  /** "Red wins", for the council: how the votes stood and how long the game took. A very short game is flagged. */
  private resultNote(state: TournamentState, outcome: Outcome, reason?: string): string {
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
      const by = event.forcedBy ? ` (${mention(event.forcedBy)})` : '';
      const why = reason ?? event.detail;
      return (
        `🛠️ The result of ${where} was set by the council${by}: ${winner} wins against ${loser}` +
        `${why ? ` (${inlineName(why, 200)})` : ''}. ${facts}`
      );
    }
    const limit = runSettingsOf(state.encounters[entry.encounterId]?.settings ?? { extra: {} }).suspiciousGameMinutes;
    const simulated = isSimMatch(entry.matchId);
    const short = !simulated && game.playedMs !== null && game.playedMs < limit * 60_000;
    return (
      `🏁 ${where}: ${winner} (${redWon ? 'Red' : 'Blue'}) wins against ${loser}. ${simulated ? 'A simulated game. ' : ''}${facts}${link}` +
      (short
        ? `\n⚠️ **Suspiciously short game**: decided ${gameDurationText(game.playedMs as number)} after the start ` +
          `(less than ${plural(limit, 'minute')}). Was it really played?`
        : '')
    );
  }

  /**
   * No-shows for the late players, the forfeit of their team(s), what follows for the late players (see
   * afterMissedReadyUp), and whatever all that makes due. Without `notes` nothing follows beyond the forfeit: a player
   * who is held up in another match (its other players can cause that by not voting) does not lose their place.
   * Returns the id of the decision (the forfeit with its no-shows).
   */
  private forfeitForNoShow(
    batch: EventBatch,
    entry: LiveEntry,
    lateA: string[],
    lateB: string[],
    reason: string,
    notes: Note[] | null,
  ): string | null {
    const now = this.host.now();
    const first = batch.events.length;
    // The forfeit of the final ends the tournament: nothing follows for the team.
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
    const decision = bundle(batch.events.slice(first), ['encounterForfeited']);
    if (mainStage && notes) {
      for (const [playerIds, teamId] of sides) {
        if (playerIds.length > 0) this.afterMissedReadyUp(batch, entry, teamId, playerIds, notes);
      }
    }
    batch.advance(now);
    return decision;
  }

  /**
   * Who missed a ready-up keeps their place: only the council replaces somebody, and it is asked whether it wants to.
   * After `maxMissedReadyUps` missed ready-ups the team is withdrawn, so that it does not cost every opponent the
   * waiting time. An ordinary event of the core, made on behalf of the council, which can revert it.
   */
  private afterMissedReadyUp(
    batch: EventBatch,
    entry: LiveEntry,
    teamId: string,
    late: readonly string[],
    notes: Note[],
  ): void {
    const name = `**${inlineName(this.teamName(batch.state, teamId), 60)}**`;
    if (this.withdrawAfterMisses(batch, teamId, notes)) return;
    const limit = this.missLimit(batch.state);
    const waiting = batch.state.standby.length > 0;
    notes.push(
      {
        council:
          `${name} has missed ${missedReadyUps(batch.state, teamId)} of at most ${limit} ready-ups; after ${limit} the ` +
          `team is withdrawn. ${mentions(late)} ${late.length === 1 ? 'stays' : 'stay'} in the team unless you replace ` +
          `them.${waiting ? '' : ' Nobody is on standby right now.'}`,
        undo: null,
        ...(waiting ? { places: [{ teamId, out: late }] } : {}),
      },
      {
        to: [...late],
        content:
          `You did not ready up in time for **${inlineName(entry.title, 100)}**: your team ${name} forfeited it. After ` +
          `${limit} missed ready-ups the team is out, and the council may replace you. If you cannot play on, press ` +
          'Withdraw on the tournament message.',
      },
    );
  }

  private missLimit(state: TournamentState): number {
    return runSettingsOf(currentSettings(state)).maxMissedReadyUps;
  }

  /** Withdraws a team that has missed too many ready-ups. Returns whether it is out. */
  private withdrawAfterMisses(batch: EventBatch, teamId: string, notes: Note[]): boolean {
    const team = batch.state.teams.find((candidate) => candidate.id === teamId);
    if (!team || team.withdrawn) return true;
    const missed = missedReadyUps(batch.state, teamId);
    if (missed < this.missLimit(batch.state)) return false;
    const reason = `missed ${missed} ready-ups`;
    const withdrawn = batch.run((current) => withdrawTeam(current, { teamId, reason }, AS_COUNCIL(this.host.now())));
    if (!withdrawn.ok) return false;
    const name = `**${inlineName(team.name, 60)}**`;
    notes.push(
      {
        council: `🚪 ${name} is out: it ${reason}. What it still had to play is forfeited.`,
        undo: batch.events[batch.events.length - 1].id,
      },
      {
        to: [...team.players],
        content:
          `Your team ${name} is out of the tournament: it ${reason}. You can join queues again. If this is a mistake, ` +
          'talk to the council.',
      },
    );
    return true;
  }

  // --- teams that are short of a player ----------------------------------------------------------------------------

  /** Asks the council, once for each open place, who gets it. */
  private async askForPlayers(input: RunnerSnapshot, state: TournamentState): Promise<RunnerSnapshot> {
    let snapshot = input;
    const short = shortTeamsOf(state);
    // Should the same place be open once more (an undo of an undo), the council is asked once more.
    const filled = Object.keys(snapshot.meta.run?.askedFor ?? {}).filter((id) => !short.some((team) => team.id === id));
    if (filled.length > 0) {
      snapshot = await this.host.mutate(snapshot.record.id, (meta) => {
        if (!meta.run?.askedFor) return null;
        const left = Object.entries(meta.run.askedFor).filter(([id]) => !filled.includes(id));
        return { ...meta, run: { ...meta.run, askedFor: Object.fromEntries(left) } };
      });
    }
    for (const team of short) {
      const place = team.shortSince!.eventId;
      if (snapshot.meta.run?.askedFor?.[team.id] === place) continue;
      // Stored first: asked at most once, also when the bot dies right after posting it. The console has it as well.
      snapshot = await this.host.mutate(snapshot.record.id, (meta) =>
        meta.run && meta.run.askedFor?.[team.id] !== place
          ? { ...meta, run: { ...meta.run, askedFor: { ...meta.run.askedFor, [team.id]: place } } }
          : null,
      );
      const { shortTeamWaitMinutes, maxMissedReadyUps, onReadyTimeout } = runSettingsOf(currentSettings(state));
      const waiting = state.standby.length > 0;
      await this.host.tellCouncil(
        snapshot.record.id,
        `🪑 **${inlineName(team.name, 60)}** is short of a player (left: ${mentions(team.players) || 'nobody'}). Nobody takes the ` +
          'place by themselves: **please decide who does**. ' +
          (waiting
            ? 'The standby players in their order: '
            : 'Nobody is on standby; bring somebody in with **Players & teams** → Standby players. ') +
          (waiting ? `${mentions(state.standby.slice(0, 20))}. ` : '') +
          (onReadyTimeout === 'council'
            ? 'Its matches wait until then.'
            : `Its next match waits ${shortTeamWaitMinutes} min for you when it is due, then it is forfeited; later ones ` +
              `do not wait any more, and after ${maxMissedReadyUps} missed matches the team is out. **Pause** stops the clock.`),
        undefined,
        waiting ? [{ teamId: team.id, out: [] }] : undefined,
      );
    }
    return snapshot;
  }

  /** Forfeits the encounters whose team had an open place for too long. Returns whether the log was changed. */
  private async forfeitShortTeams(snapshot: RunnerSnapshot, state: TournamentState): Promise<boolean> {
    const tournamentId = snapshot.record.id;
    const now = this.host.now();
    if (!this.watchingSince.has(tournamentId)) this.watchingSince.set(tournamentId, now);
    const restarts = (snapshot.meta.council?.actions ?? []).filter(({ type }) => type === 'restarted');
    const since = Math.max(this.watchingSince.get(tournamentId)!, ...restarts.map(({ at }) => at));
    // A result that is not in the log yet decides the encounter.
    const isPlayed = (encounterId: string): boolean =>
      this.live.get(encounterId)?.ended === false ||
      this.outcomes.some(({ entry }) => entry.encounterId === encounterId);
    const overdue = (current: TournamentState): WaitingEncounter | undefined =>
      waitingEncounters(current, now, since).find(
        ({ encounter, teams }) =>
          !isPlayed(encounter.id) && teams.some(({ deadline }) => deadline !== null && deadline <= now),
      );
    if (!overdue(state)) return false;
    const notes: Note[] = [];
    const { appended } = await appendToLog(
      this.host.store,
      tournamentId,
      (current) => {
        notes.length = 0;
        const batch = new EventBatch(current);
        const found = overdue(current);
        if (!found) return [];
        const { encounter, teams } = found;
        const late = teams.filter(({ deadline }) => deadline !== null && deadline <= now).map(({ team }) => team);
        for (const { id: teamId } of late) {
          batch.run((s) =>
            recordNoShow(
              s,
              { kind: 'missedReadyUp', teamId, encounterId: encounter.id, note: PLACE_OPEN },
              SYSTEM(now),
            ),
          );
        }
        const by = late.length > 1 ? 'both' : late[0].id === encounter.teamA ? 'A' : 'B';
        batch.run((s) => forfeitEncounter(s, { encounterId: encounter.id, by, reason: PLACE_OPEN }, AS_COUNCIL(now)));
        const undo = bundle(batch.events, ['encounterForfeited']);
        const title = this.titleOf(snapshot, current, encounter, nextGameNumber(encounter));
        notes.push({
          council:
            `🪑 ${late.map(({ name }) => `**${inlineName(name, 60)}**`).join(' and ')} ` +
            `${late.length > 1 ? 'forfeit' : 'forfeits'} **${inlineName(title, 100)}**: the place in the team was still ` +
            'open. If this is wrong, undo it: the match then waits for you once more.',
          undo,
        });
        if (standbyInUse(batch.state)) for (const { id } of late) this.withdrawAfterMisses(batch, id, notes);
        batch.advance(now);
        return batch.events;
      },
      this.cacheFor(snapshot.meta),
    );
    if (appended.length === 0) return false;
    await this.say(tournamentId, notes);
    return true;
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
      const link = channelId
        ? `<#${channelId}>`
        : isSimMatch(entry.matchId)
          ? 'only simulated players play it'
          : 'its channel';
      const how = howToDecide(entry.matchId);
      if (event.kind === 'vote_timeout') {
        entry.undecided = { toldAt: this.host.now(), reminders: 0 };
        const game = this.snapshotOf(entry);
        await this.host.tellCouncil(
          snapshot.record.id,
          `⏳ **${inlineName(entry.title, 100)}** has no result although its time is up: ${link}. ` +
            `Votes: ${votesText(game)}. The match stays open. ${how}`,
        );
        continue;
      }
      const notReady = event.notReadyPlayers ?? [];
      let undo: string | null = null;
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
            undo = bundle(batch.events, ['noShowRecorded']);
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
      await this.host.tellCouncil(
        snapshot.record.id,
        `⏱️ Ready-up timed out in **${inlineName(entry.title, 100)}**: ${link}. Not ready: ${mentions(notReady)}. ` +
          `The match waits for you (setting \`onReadyTimeout: council\`). ${how}` +
          (undo ? '\nThe no-shows are recorded; Undo clears them.' : ''),
        undo ?? undefined,
        (
          [
            [entry.teamIdA, entry.teamA],
            [entry.teamIdB, entry.teamB],
          ] as const
        ).flatMap(([teamId, players]) => {
          const out = notReady.filter((playerId) => players.includes(playerId));
          return out.length > 0 ? [{ teamId, out }] : [];
        }),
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
      await this.host.tellCouncil(
        snapshot.record.id,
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
    // Matches that run go on while the tournament is paused, and whatever the limit of parallel matches is now; only
    // new ones are not created then.
    const running = new Set(this.undecidedMatches(tournamentId).keys());
    const active = activeEncounters(state, now, { running, evenIfPaused: true }).filter(
      (entry) => entry.encounter.teamB !== null,
    );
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
      if (fits && begun) {
        // However the player left (their own click, the council): they do not decide this game any more. When that was
        // undone they do again.
        const retired = entry.handle.getRetiredPlayers();
        for (const playerId of [...entry.teamA, ...entry.teamB]) {
          if (!now.includes(playerId)) entry.handle.retirePlayer(playerId);
          else if (retired.includes(playerId)) entry.handle.restorePlayer(playerId);
          if (isTestPlayer(playerId)) {
            void entry.handle
              .setStandInVotes?.(playerId, !refusesVote(snapshot.meta, playerId))
              .catch((error) => console.error(`Could not set the vote of ${playerId}:`, error));
          }
        }
      }
      const channelId = entry.handle.getMatch().discordChannelId;
      const channelGone = channelId !== null && !this.host.guild.channels.cache.has(channelId);
      if (fits && !channelGone) continue;
      if (fits && channelGone) {
        await this.host.tellCouncil(
          tournamentId,
          `⚠️ The channel of **${inlineName(entry.title, 100)}** was deleted. The game starts again with a new match.`,
        );
      }
      await this.endMatch(entry, fits ? 'The match channel was deleted' : 'The tournament moved on');
    }

    // 2. Who sees the match channels follows the council channel, also while a match that is over still shows its result.
    const access = this.host.councilAccess();
    for (const entry of this.live.values()) {
      if (entry.tournamentId !== tournamentId || !entry.handle) continue;
      try {
        await entry.handle.setExtraAccess(access);
      } catch (error) {
        console.error(`Could not update the council's access to match ${entry.matchId}:`, error);
      }
    }

    // 3. Encounters without a match. Those of a team with an open place are not in `active`: they wait for the council.
    snapshot = await this.askForPlayers(snapshot, state);
    let logChanged = !state.paused && (await this.forfeitShortTeams(snapshot, state));
    if (state.paused) {
      this.waitingSince.clear();
      this.releasedSince.clear();
    }
    for (const { encounter, gameNumber } of state.paused ? [] : active) {
      const before = this.live.get(encounter.id);
      if (before?.ended) before.handle?.closeSoon();
      if (before) continue;
      // A result that is not in the log yet: the game is not played again while it waits.
      if (this.outcomes.some((outcome) => outcome.entry.encounterId === encounter.id)) continue;

      const teamA = this.playersOf(state, encounter.teamA);
      const teamB = this.playersOf(state, encounter.teamB as string);
      if (teamA.length === 0 || teamB.length === 0) continue;
      this.closeEnded([...teamA, ...teamB]);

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
        this.releasedSince.delete(encounter.id);
        const failed = this.creating.get(encounter.id);
        if (failed && now < failed.notBefore - DUE_TOLERANCE_MS) continue;

        let prepared: Awaited<ReturnType<RunnerHost['ensureCategory']>>;
        try {
          prepared = await this.host.ensureCategory(snapshot);
        } catch (error) {
          await this.creationFailed(
            tournamentId,
            this.titleOf(snapshot, state, encounter, gameNumber),
            encounter.id,
            error,
          );
          continue;
        }
        snapshot = prepared.snapshot;
        await this.createMatch(snapshot, state, encounter, gameNumber, teamA, teamB, prepared.category, access);
      } catch (error) {
        console.error(`Tournament ${tournamentId}: could not serve encounter ${encounter.id}:`, error);
        failures.push(error);
      }
    }

    if (await this.noteFinalStart(snapshot, state)) logChanged = true;

    for (const [encounterId, kept] of this.keptVoice) {
      const encounter = state.encounters[encounterId];
      if (kept.tournamentId === tournamentId && encounter) kept.autoMove = this.autoMove(state, encounter);
    }
    this.releaseKeptVoice(tournamentId, (id) => !state.paused && active.some(({ encounter }) => encounter.id === id));
    this.gatherAll(tournamentId, state);
    snapshot = await this.announce(snapshot, state, failures);
    return { snapshot, logChanged };
  }

  /**
   * The final has a match: that goes into the log, and it stands from then on (see startFinal). Looked at in every step,
   * so a note that could not be stored is made by the next one. Returns whether the log was changed.
   */
  private async noteFinalStart(snapshot: RunnerSnapshot, state: TournamentState): Promise<boolean> {
    const isPlayed = (current: TournamentState): boolean =>
      current.final !== null &&
      current.final.startedAt === undefined &&
      this.live.get(current.final.encounterId)?.handle != null;
    if (!isPlayed(state)) return false;
    const { appended } = await appendToLog(
      this.host.store,
      snapshot.record.id,
      (current) => {
        const batch = new EventBatch(current);
        if (isPlayed(current)) batch.run((before) => startFinal(before, SYSTEM(this.host.now())));
        return batch.events;
      },
      this.cacheFor(snapshot.meta),
    );
    return appended.length > 0;
  }

  /** A match that only stays for its score does not keep its players from the next one. */
  private closeEnded(playerIds: readonly string[]): void {
    for (const entry of this.live.values()) {
      if (entry.ended && playerIds.some((id) => entry.teamA.includes(id) || entry.teamB.includes(id))) {
        entry.handle?.closeSoon();
      }
    }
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
        await this.host.tellCouncil(
          snapshot.record.id,
          `⏱️ **${inlineName(title, 100)}** waits for ${mentions(excused)}: they were free to join a queue and are ` +
            'still in that match. Nobody forfeits; the match starts when they are done (`/match_cancel` ends the ' +
            'queue match).',
        );
      }
      return false;
    }
    const settings = this.settingsFor(state, encounter);
    const holds = holdsOf(snapshot.meta);
    const released = [...busyA, ...busyB].filter((playerId) => holds.get(playerId) === 'released');
    if (released.length > 0) {
      // Released by hand: they may finish the match they are in, for as long as a match takes. They get no other one
      // (see keptOutOf). Then it goes on as for everybody who is busy.
      const from = this.releasedSince.get(encounter.id) ?? now;
      this.releasedSince.set(encounter.id, from);
      const most = voteTimeoutMsOf(settings);
      if (now - from < most) {
        this.waitingSince.delete(encounter.id);
        const key = `released:${encounter.id}:${gameNumber}`;
        if (!this.told.has(key)) {
          this.told.add(key);
          await this.host.tellCouncil(
            snapshot.record.id,
            `⏱️ **${inlineName(title, 100)}** waits for ${mentions(released)}: the council released them for the queues ` +
              `and they are still in a match there. They can finish it, for ${gameDurationText(most)} at most; then the ` +
              'usual time to get ready runs, and after that their team forfeits (`/match_cancel` ends the queue match).',
          );
        }
        return false;
      }
    }
    const since = this.waitingSince.get(encounter.id) ?? now;
    this.waitingSince.set(encounter.id, since);
    if (now - since < readyTimeoutMsOf(settings)) return false;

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
      autoMove: false,
      handle: null,
      ended: true,
    };
    const key = `busy:${encounter.id}:${gameNumber}`;
    if (runSettingsOf(settings).onReadyTimeout === 'council') {
      if (!this.told.has(key)) {
        this.told.add(key);
        await this.host.tellCouncil(
          snapshot.record.id,
          `⏱️ **${inlineName(title, 100)}** cannot start: ${mentions([...busyA, ...busyB])} ` +
            `${busyA.length + busyB.length === 1 ? 'is' : 'are'} still in another match. It waits (setting ` +
            '`onReadyTimeout: council`); end that match with `/match_cancel`, or withdraw the player.',
        );
      }
      return false;
    }

    let decision: string | null = null;
    const outcome = await appendToLog(
      this.host.store,
      snapshot.record.id,
      (current) => {
        const fresh = current.encounters[encounter.id];
        if (!fresh || encounterOutcome(fresh).decided || nextGameNumber(fresh) !== gameNumber) return [];
        const batch = new EventBatch(current);
        decision = this.forfeitForNoShow(batch, entry, busyA, busyB, BUSY, null);
        return batch.events;
      },
      this.cacheFor(snapshot.meta),
    );
    this.waitingSince.delete(encounter.id);
    this.releasedSince.delete(encounter.id);
    if (outcome.appended.length === 0) return false;
    const both = busyA.length > 0 && busyB.length > 0;
    await this.host.tellCouncil(
      snapshot.record.id,
      `⏱️ **${inlineName(title, 100)}** could not start in time: ${mentions([...busyA, ...busyB])} ` +
        `${busyA.length + busyB.length === 1 ? 'was' : 'were'} still in another match. ` +
        (both
          ? 'Both teams forfeit.'
          : `**${inlineName(this.teamName(state, busyA.length > 0 ? encounter.teamA : (encounter.teamB as string)), 60)}** forfeits.`) +
        ' The no-shows are recorded.',
      decision ?? undefined,
    );
    return true;
  }

  /** The settings of a game that starts now: what the council has changed meanwhile applies to it. */
  private settingsFor(state: TournamentState, encounter: EncounterState): TournamentSettings {
    return { ...gameSettings(state, encounter), rated: encounter.settings.rated };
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
    const settings = this.settingsFor(state, encounter);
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
      matchId: [...teamA, ...teamB].every(isTestPlayer) ? simMatchId(uuidv4()) : uuidv4(),
      encounterId: encounter.id,
      gameNumber,
      teamA,
      teamB,
      teamIdA: encounter.teamA,
      teamIdB: encounter.teamB as string,
      title: names.title,
      autoMove: this.autoMove(state, encounter),
      handle: null,
      ended: false,
    };
    const kept = this.keptVoice.get(encounter.id);
    this.keptVoice.delete(encounter.id);
    if (kept) entry.kept = kept;
    if (kept && entry.autoMove) {
      // Who was replaced between the games does not stay with the team.
      const left = kept.players.filter((playerId) => !teamA.includes(playerId) && !teamB.includes(playerId));
      void this.voice.release(tournamentId, left, kept.channelIds);
    }
    const sims = simPlanOf(snapshot.meta, state, snapshot.record.config.seed, {
      encounterId: encounter.id,
      gameNumber,
      players: [...teamA, ...teamB],
    });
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
      mapPool: snapshot.meta.run?.mapPool ?? mapPoolFor(this.host.gamemode, settings.teamSize),
      mapSelection: { ...settings.mapSelection },
      readyTimeoutMs: readyTimeoutMsOf(settings),
      voteTimeoutMs: voteTimeoutMsOf(settings),
      onReadyTimeout: runSettingsOf(settings).onReadyTimeout === 'council' ? 'wait' : 'cancel',
      rated: settings.rated,
      extraAccess: access,
      resultStaysMs: runSettingsOf(settings).scoreEntryMinutes * 60_000,
      onEnd: (event) => {
        entry.ended = true;
        if (this.stopped) return;
        this.outcomes.push({ entry, event, game: this.snapshotOf(entry), attempts: 0 });
        this.host.kick();
      },
      ...(kept ? { voiceChannelIds: kept.channelIds } : {}),
      onVoiceClosing: (channelIds) => this.voiceClosing(entry, channelIds),
      ...(sims ? { sims } : {}),
      onStalled: (event) => {
        if (this.stopped || entry.ended) return;
        this.stalls.push({ entry, event });
        this.host.kick();
      },
      onClose: () => {
        this.voice.forget(entry.matchId);
        this.forcedNotes.delete(entry.matchId);
        this.scorable.closed(entry.matchId, entry.goesOn === true);
        if (this.live.get(encounter.id) === entry) this.live.delete(encounter.id);
        if (!this.stopped) this.host.kick();
      },
    };

    // Registered before the match exists: whatever it reports while it is being set up finds its entry.
    this.live.set(encounter.id, entry);
    const work = this.setUp(entry, spec, snapshot, encounter, settings.bestOf, placeText(placeOf(state, encounter)));
    this.settingUp.add(work);
    void work.finally(() => this.settingUp.delete(work));
    try {
      // Its answer never rejects, so this is the time limit.
      return await withTimeout(work, Math.max(0, this.setUpBy - Date.now()), `setting up match ${entry.matchId}`);
    } catch {
      entry.late = true;
      console.warn(`Tournament ${tournamentId}: match ${entry.matchId} (${names.title}) is still being set up`);
      return null;
    }
  }

  /**
   * The slow part of a new match: the requests to Discord. The step (and with it the lock of the gamemode, which every
   * click needs) waits for it only until `setUpBy`. After that it goes on by itself: its entry in `live` keeps the
   * encounter from getting a second match, and a step is asked for when it is there, which also ends it if the
   * tournament has moved on. Never rejects.
   */
  private async setUp(
    entry: LiveEntry,
    spec: TournamentMatchSpec,
    snapshot: RunnerSnapshot,
    encounter: EncounterState,
    bestOf: number,
    place: string,
  ): Promise<LiveEntry | null> {
    const { tournamentId, gameNumber, teamA, teamB, kept } = entry;
    const { teamNames } = spec;
    try {
      entry.handle = await this.host.ports.createMatch(spec);
    } catch (error) {
      if (this.live.get(encounter.id) === entry) this.live.delete(encounter.id);
      if (entry.unwanted !== undefined || this.stopped) return null;
      // The next attempt takes the channels over, or the players get back to the lounge should none come soon.
      if (kept?.channelIds.some((id) => this.host.guild.channels.cache.has(id))) this.keptVoice.set(encounter.id, kept);
      await this.creationFailed(tournamentId, entry.title, encounter.id, error);
      return null;
    }
    if (entry.unwanted !== undefined || this.stopped) {
      await this.endMatch(entry, entry.unwanted ?? 'The bot is restarting');
      return null;
    }
    this.creating.delete(encounter.id);
    const previous = this.scorable.moveOn(encounter.id, gameNumber, entry.matchId);
    const result = previous && encounter.games[previous.gameNumber - 1]?.result;
    if (previous && result && !result.score && !result.scoreDisputed) {
      this.sayAboutScore(previous, SCORE_TEXT.offer(previous, null), true);
    }
    const channelId = entry.handle.getMatch().discordChannelId;
    if (channelId) {
      const game = bestOf > 1 ? `, game ${gameNumber} of ${bestOf}` : '';
      // Once per game: a game that starts again (the council cancelled the match, say) mentions its players in the
      // new channel, that is enough.
      const linkKey = (playerId: string): string => `${encounter.id}:${gameNumber}:${playerId}`;
      const toTell = [...teamA, ...teamB].filter((playerId) => !this.linked.has(linkKey(playerId)));
      toTell.forEach((playerId) => this.linked.add(linkKey(playerId)));
      this.host.dmLater(
        toTell,
        `🎮 **${inlineName(snapshot.record.name, 100)}** — ${place}${game}: ` +
          `**${inlineName(teamNames[0], 60)}** (Red) vs **${inlineName(teamNames[1], 60)}** (Blue). ` +
          `Your match: <#${channelId}> — ready up there.`,
      );
    }
    console.log(
      `Tournament ${tournamentId}: match ${entry.matchId} runs ${encounter.id} game ${gameNumber} ` +
        `(${teamNames[0]} v ${teamNames[1]})`,
    );
    if (entry.late) this.host.kick();
    return entry;
  }

  /**
   * A match could not be created: nothing of it is left, and the next attempt waits, longer each time. The council
   * and the administrators are told with the first attempt only.
   */
  private async creationFailed(
    tournamentId: string,
    title: string,
    encounterId: string,
    error: unknown,
  ): Promise<void> {
    const attempts = (this.creating.get(encounterId)?.attempts ?? 0) + 1;
    const wait = CREATE_BACKOFF_MS[Math.min(attempts, CREATE_BACKOFF_MS.length) - 1];
    this.creating.set(encounterId, { attempts, notBefore: this.host.now() + wait });
    console.error(
      `Could not create the match of ${encounterId} (attempt ${attempts}), next attempt in ${wait / 1000} s:`,
      error,
    );
    if (attempts > 1) return;
    alertAdmins(
      `TOURNAMENT MATCH CREATION FAILED: ${inlineName(title, 100)} could not be set up; it is tried again`,
      error,
    );
    await this.host.tellCouncil(
      tournamentId,
      `⚠️ The match for **${inlineName(title, 100)}** could not be created. The bot keeps trying: after 30 seconds, ` +
        'then less and less often, at least every 5 minutes. You will not be told again.',
    );
  }

  /** Ends a live match without a result. Its outcome ('force_cancel') adds nothing to the log. Never throws. */
  private async endMatch(entry: LiveEntry, reason: string): Promise<void> {
    if (!entry.handle) {
      entry.unwanted = reason;
      return;
    }
    try {
      // The match is over when this returns; only the deleting of its channels takes time, and goes on if need be.
      await withTimeout(entry.handle.forceCancel(reason), SETUP_WAIT_MS, `closing match ${entry.matchId}`);
    } catch (error) {
      console.error(`Could not end tournament match ${entry.matchId}:`, error);
    }
    // forceCancel closes the match; should the close not have come through, the entry must not block the encounter.
    if (this.live.get(entry.encounterId) === entry) this.live.delete(entry.encounterId);
  }

  // --- voice ---------------------------------------------------------------------------------------------------------

  /** Whether players are moved between the lounge and their matches. */
  private autoMove(state: TournamentState, encounter: EncounterState): boolean {
    return currentSettings(state, { stage: encounter.stage, kind: encounter.kind }).autoMoveVoice;
  }

  /** Moves whoever of the running matches is in the lounge to their team, in the background. */
  private gatherAll(tournamentId: string, state: TournamentState): void {
    for (const entry of this.live.values()) {
      const encounter = state.encounters[entry.encounterId];
      if (entry.tournamentId !== tournamentId || !encounter) continue;
      entry.autoMove = this.autoMove(state, encounter);
      void this.gather(entry);
    }
  }

  private async gather(entry: LiveEntry, only?: string): Promise<void> {
    if (!entry.autoMove || entry.ended || !entry.handle) return;
    const match = entry.handle.getMatch();
    const gone = entry.handle.getRetiredPlayers();
    const staying = (team: string[]): string[] => team.filter((playerId) => !gone.includes(playerId));
    await this.voice.gather(
      {
        tournamentId: entry.tournamentId,
        matchId: entry.matchId,
        teams: [staying(entry.teamA), staying(entry.teamB)],
        channelIds: [match.discordVoiceChannel1Id, match.discordVoiceChannel2Id],
        isOpen: () => !entry.ended && !this.stopped,
      },
      only,
    );
  }

  /** Somebody joined the lounge: if their match is running, they are moved to it. */
  joinedLounge(playerId: string): void {
    for (const entry of this.live.values()) {
      if (entry.teamA.includes(playerId) || entry.teamB.includes(playerId)) void this.gather(entry, playerId);
    }
  }

  /**
   * The voice channels of a match are about to be deleted. When the encounter goes on at once with another game (a
   * best-of-N, or the game starts again) they are kept for it and nobody has to move; otherwise the players in them go
   * back to the lounge first, so that nobody is thrown out of voice.
   */
  private async voiceClosing(entry: LiveEntry, channelIds: [string | null, string | null]): Promise<'delete' | 'keep'> {
    // The match could not be set up: they stay for the next attempt.
    if (!entry.handle && entry.kept && !this.stopped) return 'keep';
    if (!entry.autoMove) return 'delete';
    const players = [...entry.teamA, ...entry.teamB];
    const [red, blue] = channelIds;
    if (red && blue && entry.handle && !this.stopped && (await this.nextGameFollows(entry))) {
      this.keptVoice.set(entry.encounterId, {
        tournamentId: entry.tournamentId,
        channelIds: [red, blue],
        players,
        since: this.host.now(),
        autoMove: entry.autoMove,
      });
      return 'keep';
    }
    await this.voice.release(entry.tournamentId, players, channelIds);
    return 'delete';
  }

  /** Whether the encounter of a match that closes gets its next one right away. When that is not known: no. */
  private async nextGameFollows(entry: LiveEntry): Promise<boolean> {
    try {
      const loaded = await loadLog(this.host.store, entry.tournamentId);
      if (!loaded || loaded.record.status !== 'active' || loaded.record.phase !== 'running') return false;
      if (loaded.state.paused || this.outcomes.some((o) => o.entry === entry && o.event.outcome === 'completed')) {
        return false;
      }
      return activeEncounters(loaded.state, this.host.now(), { running: new Set([entry.encounterId]) }).some(
        ({ encounter }) =>
          encounter.id === entry.encounterId &&
          !isShort(loaded.state, encounter.teamA) &&
          !isShort(loaded.state, encounter.teamB),
      );
    } catch (error) {
      console.error(`Could not tell whether encounter ${entry.encounterId} goes on:`, error);
      return false;
    }
  }

  /**
   * Lets go of the voice channels that wait for a game which is not coming (or not soon): the players go back to the
   * lounge and the channels are deleted. In the background; what is left is deleted with the match category.
   */
  private releaseKeptVoice(tournamentId: string, wanted: (encounterId: string) => boolean): Promise<void> {
    const work: Promise<void>[] = [];
    for (const [encounterId, kept] of [...this.keptVoice]) {
      if (kept.tournamentId !== tournamentId) continue;
      if (wanted(encounterId) && this.host.now() - kept.since < KEEP_VOICE_MS) continue;
      this.keptVoice.delete(encounterId);
      work.push(this.deleteKeptVoice(kept));
    }
    return Promise.all(work).then(() => undefined);
  }

  private async deleteKeptVoice(kept: KeptVoice): Promise<void> {
    if (kept.autoMove) await this.voice.release(kept.tournamentId, kept.players, kept.channelIds);
    for (const id of kept.channelIds) {
      try {
        await this.host.guild.channels.cache.get(id)?.delete();
      } catch (error) {
        console.error(`Could not delete tournament voice channel ${id}:`, error);
      }
    }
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
      if (encounterOutcome(encounter).decided) return 'decided';
      const teams = state.teams.filter(({ id }) => id === encounter.teamA || id === encounter.teamB);
      if (teams.some(({ id }) => isShort(state, id))) return 'waits for a new player';
      return teams.flatMap(({ players }) => players).every(isTestPlayer) ? 'simulated' : 'the match channel follows';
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
    const head = `▶️ **Round ${round.number} of ${totalRounds(state)}** of ${name}:`;
    const last = 'Everybody gets the link to their match by DM. Ready up in your match channel!';
    const lines: string[] = [];
    for (const id of round.encounterIds) {
      const encounter = state.encounters[id];
      if (encounter.teamB === null) lines.push(`${team(encounter.teamA)} has a bye.`);
      else lines.push(`${team(encounter.teamA)} vs ${team(encounter.teamB)} — ${where(encounter)}`);
    }
    const room = 1900 - head.length - last.length - 2;
    const more = (left: number): string => `… +${left} more ${pluralWord(left, 'match')}, see the tournament message.`;
    return [head, wholeLines(lines, room, more), last].join('\n');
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
   * A player leaves the running tournament. Their place in the team is open then until the council fills it (see
   * askForPlayers); a team that nobody is left in is out. A standby player simply leaves. Recorded as a no-show
   * (mid-event drop). Results of matches that ended before are stored first, so a game that was won is not turned into
   * a forfeit by a withdrawal right after it.
   *
   * A game that is being played goes on: it is decided by the players who started it, and whoever gets the place plays
   * from the next game on. Otherwise a team that is losing could have its game started again from 0:0 by one player
   * leaving. Who left keeps the vote they have cast and casts no other; the majority is still counted over all the
   * players of the match. When that makes a majority impossible, the council decides (it is told at once). A match that
   * has not begun (ready-up, map bans) ends and starts again when the place is filled.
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
        delete result.decision;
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
            const decision = bundle(batch.events, ['playerWithdrawn']);
            if (decision) result.decision = decision;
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
        const left = batch.run((current) => withdrawPlayer(current, { playerId, reason: 'withdrew' }, asPlayer));
        if (!left.ok) {
          result.kind = 'failed';
          return [];
        }
        const isOut = batch.state.teams.find((candidate) => candidate.id === team.id)?.withdrawn;
        result.kind = isOut ? 'teamWithdrawn' : 'teamShort';
        batch.run((current) =>
          recordNoShow(
            current,
            { kind: 'midEventDrop', playerId, teamId: team.id, ...(open ? { encounterId: open.id } : {}) },
            SYSTEM(now),
          ),
        );
        const decision = bundle(batch.events, ['playerWithdrawn']);
        if (decision) result.decision = decision;
        batch.advance(now);
        return batch.events;
      },
      this.cacheFor(snapshot.meta),
    );
    result.state = outcome.state;
    // Decided in one go with the state the match has now: whether it is being played cannot change in between.
    if (entry?.handle && !entry.ended && (result.kind === 'teamShort' || result.kind === 'teamWithdrawn')) {
      const goesOn = result.kind === 'teamShort' && entry.handle.getState() === 'in_progress';
      if (goesOn) entry.handle.retirePlayer(playerId);
      result.match = {
        matchId: entry.matchId,
        game: this.snapshotOf(entry),
        then: goesOn ? 'goesOn' : result.kind === 'teamShort' ? 'waits' : 'ends',
      };
      if (!goesOn && !['completed', 'cancelled'].includes(entry.handle.getState())) {
        await this.endMatch(entry, result.kind === 'teamShort' ? 'A player left the tournament' : 'A team withdrew');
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
    const left = [...events].reverse().find((event) => event.type === 'playerWithdrawn' && event.playerId === playerId);
    const decision = left ? { decision: left.id } : {};
    const team = state.teams.find((candidate) => candidate.formerPlayers.includes(playerId));
    if (!team) return { kind: 'standby', state, ...decision };
    // As the withdrawal saw the team: with the player still in it.
    const kind = team.withdrawn ? 'teamWithdrawn' : 'teamShort';
    return { kind, state, team: { ...team, players: [...team.players, playerId] }, ...decision };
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
      if (entry.ended) entry.handle?.closeSoon();
      if (!entry.ended) await this.endMatch(entry, reason);
      // It shows its result for some more seconds, but its channels go now with the category.
      else if (entry.autoMove && entry.handle) {
        const { discordVoiceChannel1Id, discordVoiceChannel2Id } = entry.handle.getMatch();
        await this.voice.release(
          tournamentId,
          [...entry.teamA, ...entry.teamB],
          [discordVoiceChannel1Id, discordVoiceChannel2Id],
        );
      }
    }
    this.scorable.forget(tournamentId);
    await this.releaseKeptVoice(tournamentId, () => false);
    this.waitingSince.clear();
    this.releasedSince.clear();
    this.creating.clear();
    this.released.delete(tournamentId);
    this.watchingSince.delete(tournamentId);
  }

  /**
   * A tournament that was over goes on (its end was undone). Everybody was free in the meantime: who is in a queue match
   * now is waited for.
   */
  reopen(tournamentId: string, state: TournamentState): void {
    this.released.set(tournamentId, new Set(participantsOf(state)));
    this.corrected.delete(tournamentId);
    // A result that was stored while the tournament was over.
    this.recovered.delete(tournamentId);
    // Every game gets its link again.
    this.linked.clear();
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
      if (!entry.ended) await this.endMatch(entry, 'The bot is restarting');
    }
    // What is still being set up ends itself when it is there.
    await withTimeout(Promise.all(this.settingUp), SETUP_WAIT_MS, 'setting up the last matches').catch((error) =>
      console.error('The tournament stops while a match is still being set up:', error),
    );
    for (const kept of this.keptVoice.values()) await this.deleteKeptVoice(kept);
    this.keptVoice.clear();
    await this.host.ports.drain();
  }
}
