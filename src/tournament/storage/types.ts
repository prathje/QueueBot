/**
 * Persistence of tournaments, behind one small interface.
 *
 * What is stored per tournament:
 *   - the record: identity (id, gamemode, name, slug, kind, weekly number), the core `config`, and two cached
 *     values the caller maintains (`status`, `phase`) so lists do not have to replay logs;
 *   - the event log: the ordered `TournamentEvent[]` of the core. Together with `config` it IS the tournament:
 *     `replay(record.config, events)` rebuilds the state after a restart. The log is also the audit log;
 *   - `meta`: what the Discord layer needs across restarts (channel and message ids, deadlines, polls,
 *     enrolment, ...). Opaque to the store and to the core, versioned by the caller (`meta.v`), changed as a whole
 *     under its own optimistic counter (`metaVersion`), independent of the log.
 * Plus, per gamemode, one counter for the running number of the weekly tournaments and one `GamemodeData` object: what
 * the Discord layer has to know between two tournaments (the time poll, who got into the council by an election).
 *
 * Only plain JSON crosses this boundary (see json.ts): ids are strings, times are epoch milliseconds, there are no
 * Dates and no database types. The store never reads a clock and never interprets config, events or meta, with one
 * exception: every event must have a string `id`.
 *
 * GUARANTEES every implementation must give (the contract tests in tests/tournament/storage_contract.ts check them;
 * a SQLite implementation is written against exactly this list):
 *
 *  1. Atomic append. `appendEvents(id, expectedLength, events, cache)` either stores ALL the events, in the given
 *     order, directly behind the existing log, together with the new `status`/`phase`/`updatedAt`, or changes
 *     nothing at all. It succeeds only if the stored log has exactly `expectedLength` events at the moment of the
 *     write. Of several concurrent appends with the same `expectedLength` exactly one succeeds; the others get a
 *     `conflict` and must load, recompute their command and retry. There is no partial batch, not even when the
 *     process dies mid-call.
 *  2. Ordering. The log is append-only: a stored event never changes, moves or disappears. `load` returns the
 *     events in append order, and the position of an event never changes.
 *  3. Unique event ids. An append with an id that is already in the log, or twice in the batch, is rejected as a
 *     whole (`duplicate`, field 'eventId').
 *  4. Optimistic meta. `updateMeta` replaces `meta` only if `metaVersion` is still the expected one and then
 *     increments it by one; of concurrent updates with the same expected version exactly one succeeds. Appends do
 *     not touch `meta`/`metaVersion`, meta updates do not touch the log.
 *  5. Uniqueness. No two tournaments share an id. No two tournaments with status 'active' share a slug (a
 *     finished one may). No two tournaments of a gamemode share a weekly `number`. All three hold under
 *     concurrency: of two racing writes one gets `duplicate`.
 *  6. Counter. `nextWeeklyNumber(gamemodeId, { consume: true })` hands every number out once, counting 1, 2, 3...
 *     per gamemode, also to concurrent callers. With `consume: false` it only tells what the next one would be.
 *  7. Read-your-writes and durability. Once a write has resolved, every later read through any store object on
 *     the same database sees it, and it survives a restart of the process.
 *  8. Isolation. What a caller passes in is copied before the call returns control, what the store returns is
 *     the caller's own copy: mutating either never changes stored data.
 *  9. Fidelity. JSON in, the same JSON out: nested arrays, empty arrays and objects, nulls, unicode, any key,
 *     strings that look like dates and numbers that look like timestamps come back exactly as stored.
 * 10. Gamemode data. `saveGamemodeData` replaces the data of a gamemode only if its version is still the expected one
 *     (0: nothing was ever stored) and then increments it by one; of concurrent saves with the same expected version
 *     exactly one succeeds. It touches neither the tournaments nor the counter.
 *
 * Expected outcomes (not found, duplicate, conflict) are returned as typed results. Anything else (database down,
 * data that is not JSON) rejects the promise; after a rejected write the caller must `load` to learn whether it
 * was applied.
 */
import type { TournamentConfig, TournamentEvent } from '../types';

export type TournamentKind = 'weekly' | 'manual';

/** 'active' covers everything from enrolment to the final. A slug is only reserved while its tournament is active. */
export type TournamentStatus = 'active' | 'completed' | 'cancelled';

/** Opaque service-level data. By convention it carries its own layout version in `v`. */
export type TournamentMeta = { [key: string]: unknown };

/** Opaque service-level data of a gamemode that outlives its tournaments. Carries its layout version in `v`, too. */
export type GamemodeData = { [key: string]: unknown };

/** What `create` takes. */
export interface NewTournament {
  id: string;
  gamemodeId: string;
  name: string;
  /** Human-typeable handle, e.g. "weekly-12". Unique among active tournaments. */
  slug: string;
  kind: TournamentKind;
  /** Running number of a weekly tournament, unique per gamemode. Take it from nextWeeklyNumber. */
  number?: number;
  config: TournamentConfig;
  meta: TournamentMeta;
  createdAt: number;
  /** Defaults to 'active'. */
  status?: TournamentStatus;
  /** Defaults to 'registration'. */
  phase?: string;
}

/** A stored tournament without its log. */
export interface TournamentRecord {
  id: string;
  gamemodeId: string;
  name: string;
  slug: string;
  kind: TournamentKind;
  number?: number;
  config: TournamentConfig;
  meta: TournamentMeta;
  /** Starts at 0, +1 per successful updateMeta. */
  metaVersion: number;
  status: TournamentStatus;
  /**
   * Cache of the core's getPhase() (or whatever finer phase the service tracks), as of the last append. A string,
   * not the core's Phase type, so the core can grow phases without a storage change.
   */
  phase: string;
  /** Length of the event log. */
  eventCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface LoadedTournament {
  record: TournamentRecord;
  events: TournamentEvent[];
}

/** The cached values an append writes in the same atomic step as the events. */
export interface AppendCache {
  status: TournamentStatus;
  phase: string;
  updatedAt: number;
}

export type StoreError =
  | { code: 'notFound'; id: string }
  /** Something that must be unique already exists. `value` is the clashing id, slug, number or event id. */
  | { code: 'duplicate'; field: 'id' | 'slug' | 'number' | 'eventId'; value: string | number }
  /** Somebody else wrote first. `actual` is the stored log length or meta version: load and retry. */
  | { code: 'conflict'; what: 'events' | 'meta' | 'gamemode'; expected: number; actual: number };

export type StoreResult<T> = { ok: true; value: T } | { ok: false; error: StoreError };

export interface ListFilter {
  gamemodeId?: string;
}

export interface TournamentStore {
  /**
   * Stores a new tournament with an empty log and metaVersion 0.
   * `duplicate` when the id exists, an active tournament has the slug (only checked when the new one is active),
   * or the gamemode already has a tournament with that number.
   */
  create(tournament: NewTournament): Promise<StoreResult<TournamentRecord>>;

  /** The record and the whole log in append order, or null when there is no such tournament. */
  load(id: string): Promise<LoadedTournament | null>;

  /**
   * Atomic optimistic append, see guarantees 1-3. An empty `events` is allowed: it only writes the cache (this is
   * how a tournament is cancelled), still under the `expectedLength` check.
   * `duplicate` with field 'slug' when the write would make a second active tournament with the same slug.
   */
  appendEvents(
    id: string,
    expectedLength: number,
    events: readonly TournamentEvent[],
    cache: AppendCache,
  ): Promise<StoreResult<{ eventCount: number }>>;

  /** Replaces the meta object as a whole, see guarantee 4. `updatedAt` is left alone when it is not given. */
  updateMeta(
    id: string,
    expectedMetaVersion: number,
    meta: TournamentMeta,
    updatedAt?: number,
  ): Promise<StoreResult<{ metaVersion: number }>>;

  /** Tournaments with status 'active', oldest first (createdAt, then id). */
  listActive(filter?: ListFilter): Promise<TournamentRecord[]>;

  /** The active tournament of a gamemode: the newest one, should there be several. */
  findActiveByGamemode(gamemodeId: string): Promise<TournamentRecord | null>;

  /** The active tournament with that slug; if there is none, the newest finished one that had it. */
  findBySlug(slug: string): Promise<TournamentRecord | null>;

  /**
   * The running number for the next weekly tournament of a gamemode, starting at 1. With `consume: true` the
   * number is taken (nobody else gets it, even if the tournament is never created); with `consume: false` it is
   * only a preview that a concurrent caller may take.
   */
  nextWeeklyNumber(gamemodeId: string, options: { consume: boolean }): Promise<number>;

  /** The data of a gamemode and its version (from 1), or null when none was ever stored. */
  loadGamemodeData(gamemodeId: string): Promise<{ data: GamemodeData; version: number } | null>;

  /** Replaces the data of a gamemode as a whole, see guarantee 10. `expectedVersion` 0: there is none yet. */
  saveGamemodeData(
    gamemodeId: string,
    expectedVersion: number,
    data: GamemodeData,
  ): Promise<StoreResult<{ version: number }>>;

  /** Tournaments of a gamemode in any status, newest first (createdAt, then id), at most `limit`. */
  listRecent(gamemodeId: string, limit: number): Promise<TournamentRecord[]>;
}
