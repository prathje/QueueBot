/**
 * Reading and extending the event log of a tournament through the store: THE way the Discord layer changes what
 * the pure core holds (teams, pairings, results, forfeits, withdrawals).
 *
 * A change is a function from the current state to the events to append. It is appended only if the log still has
 * the length the function saw (the store's optimistic append); if somebody else appended in between, the function
 * runs again on the fresh state. So a change must decide from the state alone whether it is still needed: then a
 * retry after a lost reply, a second process and a repeated callback all end in the same log. The core's commands
 * are built for this (a report with a match id repeats as nothing).
 */
import { advance } from '../commands';
import { applyEvents, isRevertible, replay } from '../reducer';
import type { AppendCache, TournamentRecord, TournamentStore } from '../storage/types';
import { scoresOpenUntil } from './running';
import type { CommandResult, EventType, TournamentError, TournamentEvent, TournamentState } from '../types';

/** How often an append is tried again when the log changed in between. */
const MAX_APPEND_ATTEMPTS = 6;

export class TournamentLogGoneError extends Error {
  constructor(id: string) {
    super(`tournament ${id} does not exist`);
    this.name = 'TournamentLogGoneError';
  }
}

/**
 * What is due by itself now: THE way the service asks the core to go on. The final waits until the players of the last
 * games had their time to enter scores, which can decide who is in it.
 */
export function whatIsDue(state: TournamentState, now: number): CommandResult {
  const openUntil = scoresOpenUntil(state);
  return advance(state, { now, actor: 'system', role: 'system' }, openUntil > 0 ? { finalNotBefore: openUntil } : {});
}

/** More rounds than any tournament has. */
const MAX_STEPS = 100;

/** Several commands in a row on one state: each sees what the ones before it did. Their events go out together. */
export class EventBatch {
  readonly events: TournamentEvent[] = [];
  /** The commands that were refused, in order. */
  readonly refused: TournamentError[] = [];

  constructor(public state: TournamentState) {}

  /** Runs a command on the state so far and keeps its events. Returns what the command said. */
  run(command: (state: TournamentState) => CommandResult): CommandResult {
    const result = command(this.state);
    if (!result.ok) {
      this.refused.push(result.error);
      return result;
    }
    if (result.events.length === 0) return result;
    const applied = applyEvents(this.state, result.events);
    if (!applied.ok) {
      this.refused.push(applied.error);
      return { ok: false, error: applied.error };
    }
    this.state = applied.state;
    this.events.push(...result.events);
    return result;
  }

  /**
   * Goes on with whatever is due by itself: the next round, the final. As often as it takes: a round in which nobody
   * plays (the others have withdrawn) is over the moment it is paired. Returns what the first step said.
   */
  advance(now: number): CommandResult {
    const step = (): CommandResult => this.run((state) => whatIsDue(state, now));
    const first = step();
    let last = first;
    for (let count = 0; count < MAX_STEPS && last.ok && last.events.length > 0; count++) last = step();
    return first;
  }
}

/**
 * Makes the revertible ones among these events (which are about to be appended) one decision, led by the first event
 * of one of the given types: they are taken back together. Returns the id of the leading event, which is the id of the
 * decision; null when there is none.
 */
export function bundle(events: TournamentEvent[], leading: readonly EventType[]): string | null {
  const revertible = events.filter(isRevertible);
  const leader = leading
    .map((type) => revertible.find((event) => event.type === type))
    .find((event) => event !== undefined);
  if (!leader) return null;
  if (revertible.length > 1) for (const event of revertible) event.group = leader.id;
  return leader.id;
}

export interface LoadedLog {
  record: TournamentRecord;
  events: TournamentEvent[];
  state: TournamentState;
}

export interface AppendOutcome {
  /** The record as it is after the append (event count and cache updated). */
  record: TournamentRecord;
  /** The state after the append. */
  state: TournamentState;
  /** What was appended; empty when the change had nothing to add. */
  appended: TournamentEvent[];
}

export async function loadLog(store: TournamentStore, tournamentId: string): Promise<LoadedLog | null> {
  const loaded = await store.load(tournamentId);
  if (!loaded) return null;
  return { record: loaded.record, events: loaded.events, state: replay(loaded.record.config, loaded.events) };
}

/**
 * Appends what `change` returns for the current state. `cache` says what the record's cached status and phase are
 * after the append (they are written with it, atomically). Rejects when the store fails or the tournament is gone:
 * the caller then does not know whether the events arrived, and simply runs the same change again later.
 */
export async function appendToLog(
  store: TournamentStore,
  tournamentId: string,
  change: (state: TournamentState, record: TournamentRecord) => TournamentEvent[],
  cache: (record: TournamentRecord, state: TournamentState) => AppendCache,
): Promise<AppendOutcome> {
  for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt++) {
    const loaded = await loadLog(store, tournamentId);
    if (!loaded) throw new TournamentLogGoneError(tournamentId);
    const events = change(loaded.state, loaded.record);
    if (events.length === 0) return { record: loaded.record, state: loaded.state, appended: [] };
    const applied = applyEvents(loaded.state, events);
    if (!applied.ok) {
      throw new Error(
        `tournament ${tournamentId}: events do not apply (${applied.error.code}: ${applied.error.message})`,
      );
    }
    const written = cache(loaded.record, applied.state);
    const result = await store.appendEvents(tournamentId, loaded.events.length, events, written);
    if (result.ok) {
      return {
        record: {
          ...loaded.record,
          eventCount: loaded.events.length + events.length,
          status: written.status,
          phase: written.phase,
          updatedAt: written.updatedAt,
        },
        state: applied.state,
        appended: events,
      };
    }
    if (result.error.code === 'notFound') throw new TournamentLogGoneError(tournamentId);
    if (result.error.code !== 'conflict') {
      throw new Error(`tournament ${tournamentId}: could not append events (${result.error.code})`);
    }
  }
  throw new Error(`tournament ${tournamentId}: its log kept changing, gave up after ${MAX_APPEND_ATTEMPTS} attempts`);
}
