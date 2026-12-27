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
import type { LiveMatch, TournamentMatchSpec, TournamentPorts } from './ports';
import {
  mapPoolFor,
  matchNamesOf,
  participantsOf,
  placeOf,
  placeText,
  readyTimeoutMsOf,
  runSettingsOf,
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
}

interface Outcome {
  entry: LiveEntry;
  event: MatchEndEvent;
  attempts: number;
  /** What the council was to be told by an attempt whose append failed (it may have arrived all the same). */
  unsentNotes?: string[];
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

const mentions = (playerIds: readonly string[]): string => playerIds.map((id) => `<@${id}>`).join(' ');
const sameMembers = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id) => b.includes(id));

export class TournamentRunner {
  /** The live match of each encounter, by encounter id. At most one per encounter. */
  private readonly live = new Map<string, LiveEntry>();
  /** Outcomes of matches that are not in the log yet, oldest first. */
  private outcomes: Outcome[] = [];
  private stalls: Stall[] = [];
  /** Since when an encounter cannot get its match because a player is still in another one. */
  private readonly waitingSince = new Map<string, number>();
  /** Things the council was told once (a match that cannot be created, an encounter that waits). */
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
    await this.handleStalls(snapshot);

    let state: TournamentState | null = null;
    const failures: unknown[] = [];
    for (let round = 0; round < MAX_RECONCILE_ROUNDS; round++) {
      const loaded = await loadLog(this.host.store, tournamentId);
      if (!loaded) throw new Error(`tournament ${tournamentId} does not exist`);
      state = loaded.state;
      try {
        await this.host.ports.syncQueueBlock({ id: tournamentId, name: snapshot.record.name }, participantsOf(state));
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
   * After a start of the bot: a game whose MatchResult is stored but whose result is not in the log (the process
   * died between the two) is reported now, so it is neither lost nor played again. Rejects when that could not be
   * done: the step then creates no match and the next tick tries again.
   */
  private async recover(snapshot: RunnerSnapshot): Promise<void> {
    const tournamentId = snapshot.record.id;
    try {
      const results = await this.host.ports.storedResults(tournamentId);
      if (results.length === 0) return;
      const now = this.host.now();
      const outcome = await appendToLog(
        this.host.store,
        tournamentId,
        (state) => {
          const batch = new EventBatch(state);
          for (const result of results) {
            const encounter = batch.state.encounters[result.encounterId];
            if (!encounter) continue;
            const known = encounter.games.some((game) => game.matchId === result.matchId && game.result);
            if (known || encounter.games[result.gameNumber - 1]?.result) continue;
            const reported = batch.run((current) =>
              reportGame(
                current,
                {
                  encounterId: result.encounterId,
                  gameNumber: result.gameNumber,
                  winner: result.winningTeam === 1 ? 'A' : 'B',
                  matchId: result.matchId,
                },
                result.resultSource === 'forced' ? AS_COUNCIL(now, 'forced') : SYSTEM(now),
              ),
            );
            if (reported.ok) batch.run((current) => advance(current, SYSTEM(now)));
          }
          return batch.events;
        },
        this.cacheFor(snapshot.meta),
      );
      if (outcome.appended.length > 0) {
        console.log(
          `Tournament ${tournamentId}: recovered ${outcome.appended.filter((event) => event.type === 'gameReported').length} ` +
            'stored game results that were not in the log',
        );
      }
    } catch (error) {
      console.error(`Tournament ${tournamentId}: could not compare the stored results with the log:`, error);
      throw error;
    }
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
      const notes: string[] = [];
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
      // An earlier attempt whose reply was lost did arrive: the retry had nothing to add, and what that attempt
      // wanted to say is said now.
      const said =
        notes.length === 0 && outcome.unsentNotes && this.isInLog(stored, outcome) ? outcome.unsentNotes : notes;
      for (const note of said) await this.tellCouncil(note);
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
  private eventsForOutcome(state: TournamentState, outcome: Outcome, notes: string[]): TournamentEvent[] {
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
          forced ? AS_COUNCIL(now, 'forced') : SYSTEM(now),
        ),
      );
      if (!reported.ok) {
        notes.push(
          `⚠️ The result of ${where} was **not counted** for the tournament (${reported.error.message}). ` +
            'The encounter was decided otherwise in the meantime.',
        );
        return [];
      }
      if (forced && reported.events.length > 0) {
        notes.push(
          `🛠️ The result of ${where} was set by an administrator: ` +
            `**${inlineName(this.teamName(state, event.winningTeam === 1 ? entry.teamIdA : entry.teamIdB), 60)}** wins` +
            `${event.detail ? ` (${inlineName(event.detail, 200)})` : ''}.`,
        );
      }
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
      this.forfeitForNoShow(batch, entry, lateA, lateB, 'not ready in time');
      const by = lateA.length > 0 && lateB.length > 0 ? 'both' : lateA.length > 0 ? 'A' : 'B';
      const nameA = inlineName(this.teamName(state, entry.teamIdA), 60);
      const nameB = inlineName(this.teamName(state, entry.teamIdB), 60);
      notes.push(
        `⏱️ Ready-up timed out in ${where}. Not ready: ${mentions(notReady)}. ` +
          (by === 'both'
            ? `Both teams forfeit (**${nameA}** and **${nameB}**): nobody gets the win.`
            : `**${by === 'A' ? nameA : nameB}** forfeits, **${by === 'A' ? nameB : nameA}** gets the walkover.`) +
          ' The no-shows are recorded. If this is wrong, an administrator has to step in.',
      );
      return batch.events;
    }

    // Cancelled without a consequence for the tournament (an administrator, a withdrawal, a shutdown): the next
    // step creates a fresh match for the same game.
    return [];
  }

  /** No-shows for the late players, the forfeit of their team(s), and whatever that makes due. */
  private forfeitForNoShow(
    batch: EventBatch,
    entry: LiveEntry,
    lateA: string[],
    lateB: string[],
    reason: string,
  ): void {
    const now = this.host.now();
    for (const [playerIds, teamId] of [
      [lateA, entry.teamIdA],
      [lateB, entry.teamIdB],
    ] as const) {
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
    batch.run((current) => advance(current, SYSTEM(now)));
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
      const id = entry.matchId.slice(0, 8);
      const how =
        `Decide with \`/match_force_result match:${id} team:red\` (team A) or \`team:blue\` (team B); ` +
        `\`/match_cancel match:${id}\` starts the game again with a new match.`;
      if (event.kind === 'vote_timeout') {
        await this.tellCouncil(
          `⏳ **${inlineName(entry.title, 100)}** has no result although its time is up: ${link}. ` +
            `The match stays open. ${how}`,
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
    //    team changed (a substitute), or the channel was deleted under the players.
    for (const entry of [...this.live.values()]) {
      if (entry.tournamentId !== tournamentId || entry.ended || !entry.handle) continue;
      const wanted = activeById.get(entry.encounterId);
      const fits =
        wanted !== undefined &&
        wanted.gameNumber === entry.gameNumber &&
        sameMembers(this.playersOf(state, wanted.encounter.teamA), entry.teamA) &&
        sameMembers(this.playersOf(state, wanted.encounter.teamB as string), entry.teamB);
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

        const prepared = await this.host.ensureCategory(snapshot);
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
    const since = this.waitingSince.get(encounter.id) ?? now;
    this.waitingSince.set(encounter.id, since);
    if (now - since < readyTimeoutMsOf(encounter.settings)) return false;

    const title = this.titleOf(snapshot, state, encounter, gameNumber);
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
        this.forfeitForNoShow(batch, entry, busyA, busyB, 'still in another match when the game was due');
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
    // A match that cannot be set up ends and closes while it is rolled back. Asking for a step then would try again
    // at once, for as long as Discord refuses: that has to wait for the next tick.
    const kickWhenCreated = (): void => {
      if (entry.handle) this.host.kick();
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
        this.outcomes.push({ entry, event, attempts: 0 });
        kickWhenCreated();
      },
      onStalled: (event) => {
        if (this.stopped || entry.ended) return;
        this.stalls.push({ entry, event });
        this.host.kick();
      },
      onClose: () => {
        if (this.live.get(encounter.id) === entry) this.live.delete(encounter.id);
        if (!this.stopped) kickWhenCreated();
      },
    };

    // Registered before the match exists: whatever it reports while it is being set up finds its entry.
    this.live.set(encounter.id, entry);
    try {
      entry.handle = await this.host.ports.createMatch(spec);
    } catch (error) {
      if (this.live.get(encounter.id) === entry) this.live.delete(encounter.id);
      this.outcomes = this.outcomes.filter((outcome) => outcome.entry !== entry);
      console.error(
        `Tournament ${tournamentId}: could not create the match for ${encounter.id} game ${gameNumber}:`,
        error,
      );
      const key = `create:${encounter.id}:${gameNumber}`;
      if (!this.told.has(key)) {
        this.told.add(key);
        await this.tellCouncil(
          `⚠️ The match for **${inlineName(names.title, 100)}** could not be created (Discord refused). ` +
            'The bot tries again every 30 seconds.',
        );
      }
      return null;
    }
    if (entry.ended) this.host.kick();
    this.told.delete(`create:${encounter.id}:${gameNumber}`);
    const channelId = entry.handle.getMatch().discordChannelId;
    if (channelId) {
      const game = settings.bestOf > 1 ? `, game ${gameNumber} of ${settings.bestOf}` : '';
      this.host.dmLater(
        [...teamA, ...teamB],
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
   * A player leaves the running tournament. With a standby player waiting, that player takes the place (in list
   * order); without one the team is withdrawn and forfeits what it is playing. A standby player simply leaves.
   * Recorded as a no-show (mid-event drop). Results of matches that ended before are stored first, so a game that
   * was won is not turned into a forfeit by a withdrawal right after it.
   */
  async withdraw(snapshot: RunnerSnapshot, playerId: string): Promise<WithdrawalResult> {
    const tournamentId = snapshot.record.id;
    // A match that is decided but still busy announcing its result has not reported yet: its result is taken now
    // (the report that follows repeats as nothing, it carries the same match id).
    for (const entry of this.live.values()) {
      if (entry.tournamentId !== tournamentId || entry.ended || !entry.handle) continue;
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
        },
        attempts: 0,
      });
    }
    await this.storeOutcomes(snapshot);
    // A result of the player's own match that could not be stored: the withdrawal waits, it must not turn a game
    // that was won into a forfeit.
    const unsaved = this.outcomes.some(
      (outcome) =>
        outcome.entry.tournamentId === tournamentId &&
        (outcome.entry.teamA.includes(playerId) || outcome.entry.teamB.includes(playerId)),
    );
    if (unsaved) throw new Error(`a result of ${playerId}'s match is not stored yet; the withdrawal is not done`);
    const result: WithdrawalResult = { kind: 'failed', state: null };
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
        const open = openEncounters(state).find(
          (encounter) => encounter.teamA === team.id || encounter.teamB === team.id,
        );
        const substitute = state.standby[0];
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
  }

  /**
   * The bot shuts down: outcomes that are waiting are stored if the store lets them (a last attempt; what is left is
   * found again through the stored match results), then every live match is ended. Nothing is reported afterwards.
   */
  async shutdown(snapshot: RunnerSnapshot | null): Promise<void> {
    if (snapshot && this.outcomes.length > 0) {
      try {
        await this.storeOutcomes(snapshot);
      } catch (error) {
        console.error('Could not store the pending tournament results at shutdown:', error);
      }
    }
    this.stopped = true;
    for (const entry of [...this.live.values()]) {
      if (!entry.ended && entry.handle) await this.endMatch(entry, 'The bot is restarting');
    }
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
