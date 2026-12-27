/**
 * The reference implementation of TournamentStore: everything in memory, for the tests of the layers above (and as
 * the plain statement of what the interface means).
 *
 * The data lives in an InMemoryTournamentData object, not in the store, so a bot restart can be simulated: a new
 * store over the same data (`store.restart()`) is what a new process sees. Payloads are kept as JSON text, the way
 * a SQLite implementation would keep them, so nothing a caller holds can alias stored data.
 *
 * Every operation is asynchronous, and can be made to fail or to hang:
 *
 *   store.failNext('appendEvents');                        // the next append rejects, nothing is written
 *   store.failNext('appendEvents', { applied: true });     // ... rejects although it WAS written (lost reply)
 *   const gate = store.pause('load');                      // every load from now on waits ...
 *   await gate.reached;                                    // ... (resolves when the first one is waiting)
 *   gate.release();                                        // ... until released
 *
 * The data access of one operation is a single synchronous step, which is what makes appends atomic here.
 */
import type { TournamentEvent } from '../types';
import { toJson } from './json';
import {
  checkedBatch,
  checkedCache,
  checkedGamemodeData,
  limitOf,
  newestFirst,
  newRecord,
  oldestFirst,
  requireCount,
} from './shared';
import type {
  AppendCache,
  GamemodeData,
  ListFilter,
  LoadedTournament,
  NewTournament,
  StoreResult,
  TournamentMeta,
  TournamentRecord,
  TournamentStore,
} from './types';

export type StoreOp = keyof TournamentStore;

export interface StoreGate {
  /** Resolves when the first paused operation has arrived at the gate. */
  reached: Promise<void>;
  release(): void;
}

interface StoredTournament {
  /** JSON of the TournamentRecord. */
  record: string;
  /** JSON of each event, in log order. */
  events: string[];
  eventIds: Set<string>;
}

/** The "database": survives the store objects that work on it. */
export class InMemoryTournamentData {
  readonly tournaments = new Map<string, StoredTournament>();
  /** Last weekly number handed out, per gamemode. */
  readonly weeklyNumbers = new Map<string, number>();
  /** Per gamemode: JSON of its GamemodeData, and the version. */
  readonly gamemodes = new Map<string, { data: string; version: number }>();
}

export class InMemoryTournamentStore implements TournamentStore {
  /** Every operation in the order it touched the data. */
  readonly ops: StoreOp[] = [];
  private readonly failures = new Map<StoreOp, Array<{ error: Error; applied: boolean }>>();
  private readonly gates = new Map<StoreOp, { wait: Promise<void>; onReached: () => void }>();

  constructor(readonly data: InMemoryTournamentData = new InMemoryTournamentData()) {}

  /** A new store over the same data: what the bot has after a restart. Injected failures and gates are gone. */
  restart(): InMemoryTournamentStore {
    return new InMemoryTournamentStore(this.data);
  }

  /**
   * Makes the next `op` reject. With `applied: true` the operation is carried out first, as when the database
   * wrote but the reply got lost. Call repeatedly to queue failures.
   */
  failNext(op: StoreOp, options: { error?: Error; applied?: boolean } = {}): Error {
    const error = options.error ?? new Error(`simulated storage failure in ${op}`);
    this.failures.set(op, [...(this.failures.get(op) ?? []), { error, applied: options.applied ?? false }]);
    return error;
  }

  /** Makes every `op` from now on wait until the returned gate is released. */
  pause(op: StoreOp): StoreGate {
    let release!: () => void;
    let onReached!: () => void;
    const wait = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (onReached = resolve));
    this.gates.set(op, { wait, onReached });
    return {
      reached,
      release: () => {
        if (this.gates.get(op)?.wait === wait) this.gates.delete(op);
        release();
      },
    };
  }

  /** One operation: an asynchronous boundary on either side of a synchronous (hence atomic) data access. */
  private async run<T>(op: StoreOp, access: () => T): Promise<T> {
    await Promise.resolve();
    const gate = this.gates.get(op);
    if (gate) {
      gate.onReached();
      await gate.wait;
    }
    this.ops.push(op);
    const failure = this.failures.get(op)?.shift();
    if (failure && !failure.applied) throw failure.error;
    const result = access();
    await Promise.resolve();
    if (failure) throw failure.error;
    return result;
  }

  private records(): TournamentRecord[] {
    return [...this.data.tournaments.values()].map((stored) => JSON.parse(stored.record) as TournamentRecord);
  }

  /** The error when making `record` active would give a slug to two active tournaments. */
  private slugTaken(record: TournamentRecord): boolean {
    return (
      record.status === 'active' &&
      this.records().some((other) => other.id !== record.id && other.status === 'active' && other.slug === record.slug)
    );
  }

  async create(tournament: NewTournament): Promise<StoreResult<TournamentRecord>> {
    const record = newRecord(tournament);
    return this.run('create', () => {
      const { tournaments } = this.data;
      if (tournaments.has(record.id)) {
        return { ok: false, error: { code: 'duplicate', field: 'id', value: record.id } };
      }
      if (this.slugTaken(record)) {
        return { ok: false, error: { code: 'duplicate', field: 'slug', value: record.slug } };
      }
      if (
        record.number !== undefined &&
        this.records().some((other) => other.gamemodeId === record.gamemodeId && other.number === record.number)
      ) {
        return { ok: false, error: { code: 'duplicate', field: 'number', value: record.number } };
      }
      const json = JSON.stringify(record);
      tournaments.set(record.id, { record: json, events: [], eventIds: new Set() });
      return { ok: true, value: JSON.parse(json) as TournamentRecord };
    });
  }

  async load(id: string): Promise<LoadedTournament | null> {
    return this.run('load', () => {
      const stored = this.data.tournaments.get(id);
      if (!stored) return null;
      return {
        record: JSON.parse(stored.record) as TournamentRecord,
        events: stored.events.map((json) => JSON.parse(json) as TournamentEvent),
      };
    });
  }

  async appendEvents(
    id: string,
    expectedLength: number,
    events: readonly TournamentEvent[],
    cache: AppendCache,
  ): Promise<StoreResult<{ eventCount: number }>> {
    requireCount(expectedLength, 'expectedLength');
    const batch = checkedBatch(events);
    const cached = checkedCache(cache);
    return this.run('appendEvents', () => {
      if (batch.error) return { ok: false, error: batch.error };
      const stored = this.data.tournaments.get(id);
      if (!stored) return { ok: false, error: { code: 'notFound', id } };
      if (stored.events.length !== expectedLength) {
        return {
          ok: false,
          error: { code: 'conflict', what: 'events', expected: expectedLength, actual: stored.events.length },
        };
      }
      const known = batch.ids.find((eventId) => stored.eventIds.has(eventId));
      if (known !== undefined) return { ok: false, error: { code: 'duplicate', field: 'eventId', value: known } };

      const record: TournamentRecord = {
        ...(JSON.parse(stored.record) as TournamentRecord),
        ...cached,
        eventCount: expectedLength + batch.events.length,
      };
      if (this.slugTaken(record)) {
        return { ok: false, error: { code: 'duplicate', field: 'slug', value: record.slug } };
      }
      // Everything is checked and serialised before the first change: all or nothing.
      const texts = batch.events.map((event) => JSON.stringify(event));
      stored.events.push(...texts);
      for (const eventId of batch.ids) stored.eventIds.add(eventId);
      stored.record = JSON.stringify(record);
      return { ok: true, value: { eventCount: record.eventCount } };
    });
  }

  async updateMeta(
    id: string,
    expectedMetaVersion: number,
    meta: TournamentMeta,
    updatedAt?: number,
  ): Promise<StoreResult<{ metaVersion: number }>> {
    requireCount(expectedMetaVersion, 'expectedMetaVersion');
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) throw new TypeError('meta must be an object');
    const copy = toJson(meta, 'meta');
    return this.run('updateMeta', () => {
      const stored = this.data.tournaments.get(id);
      if (!stored) return { ok: false, error: { code: 'notFound', id } };
      const record = JSON.parse(stored.record) as TournamentRecord;
      if (record.metaVersion !== expectedMetaVersion) {
        return {
          ok: false,
          error: { code: 'conflict', what: 'meta', expected: expectedMetaVersion, actual: record.metaVersion },
        };
      }
      record.meta = copy;
      record.metaVersion += 1;
      if (updatedAt !== undefined) record.updatedAt = updatedAt;
      stored.record = JSON.stringify(record);
      return { ok: true, value: { metaVersion: record.metaVersion } };
    });
  }

  async listActive(filter: ListFilter = {}): Promise<TournamentRecord[]> {
    const { gamemodeId } = filter;
    return this.run('listActive', () =>
      this.records()
        .filter((record) => record.status === 'active')
        .filter((record) => gamemodeId === undefined || record.gamemodeId === gamemodeId)
        .sort(oldestFirst),
    );
  }

  async findActiveByGamemode(gamemodeId: string): Promise<TournamentRecord | null> {
    return this.run(
      'findActiveByGamemode',
      () =>
        this.records()
          .filter((record) => record.status === 'active' && record.gamemodeId === gamemodeId)
          .sort(newestFirst)[0] ?? null,
    );
  }

  async findBySlug(slug: string): Promise<TournamentRecord | null> {
    return this.run('findBySlug', () => {
      const matches = this.records().filter((record) => record.slug === slug);
      return matches.find((record) => record.status === 'active') ?? matches.sort(newestFirst)[0] ?? null;
    });
  }

  async nextWeeklyNumber(gamemodeId: string, options: { consume: boolean }): Promise<number> {
    return this.run('nextWeeklyNumber', () => {
      const next = (this.data.weeklyNumbers.get(gamemodeId) ?? 0) + 1;
      if (options.consume) this.data.weeklyNumbers.set(gamemodeId, next);
      return next;
    });
  }

  async loadGamemodeData(gamemodeId: string): Promise<{ data: GamemodeData; version: number } | null> {
    return this.run('loadGamemodeData', () => {
      const stored = this.data.gamemodes.get(gamemodeId);
      return stored ? { data: JSON.parse(stored.data) as GamemodeData, version: stored.version } : null;
    });
  }

  async saveGamemodeData(
    gamemodeId: string,
    expectedVersion: number,
    data: GamemodeData,
  ): Promise<StoreResult<{ version: number }>> {
    const copy = checkedGamemodeData(expectedVersion, data);
    return this.run('saveGamemodeData', () => {
      const actual = this.data.gamemodes.get(gamemodeId)?.version ?? 0;
      if (actual !== expectedVersion) {
        return { ok: false, error: { code: 'conflict', what: 'gamemode', expected: expectedVersion, actual } };
      }
      this.data.gamemodes.set(gamemodeId, { data: JSON.stringify(copy), version: actual + 1 });
      return { ok: true, value: { version: actual + 1 } };
    });
  }

  async listRecent(gamemodeId: string, limit: number): Promise<TournamentRecord[]> {
    const count = limitOf(limit);
    return this.run('listRecent', () =>
      this.records()
        .filter((record) => record.gamemodeId === gamemodeId)
        .sort(newestFirst)
        .slice(0, count),
    );
  }
}
