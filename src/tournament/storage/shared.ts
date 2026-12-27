/** Input checks and orderings every TournamentStore implementation shares, so they behave the same. */
import type { TournamentEvent } from '../types';
import { toJson } from './json';
import type { AppendCache, GamemodeData, NewTournament, StoreError, TournamentRecord, TournamentStatus } from './types';

export const STATUSES: readonly TournamentStatus[] = ['active', 'completed', 'cancelled'];
export const KINDS = ['weekly', 'manual'] as const;
export const DEFAULT_PHASE = 'registration';

function requireId(value: unknown, what: string): void {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${what} must be a non-empty string`);
}

function requireTime(value: unknown, what: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${what} must be epoch milliseconds`);
}

function requireStatus(value: unknown): void {
  if (!STATUSES.includes(value as TournamentStatus)) throw new TypeError(`unknown status ${String(value)}`);
}

export function requireCount(value: unknown, what: string): void {
  if (!Number.isInteger(value) || (value as number) < 0) throw new TypeError(`${what} must be a non-negative integer`);
}

/** The record a new tournament starts as: validated, defaults filled in, a deep copy of the input. */
export function newRecord(input: NewTournament): TournamentRecord {
  requireId(input.id, 'id');
  requireId(input.gamemodeId, 'gamemodeId');
  requireId(input.slug, 'slug');
  if (typeof input.name !== 'string') throw new TypeError('name must be a string');
  if (!KINDS.includes(input.kind)) throw new TypeError(`unknown kind ${String(input.kind)}`);
  if (input.number !== undefined && !Number.isInteger(input.number)) throw new TypeError('number must be an integer');
  requireTime(input.createdAt, 'createdAt');
  const status = input.status ?? 'active';
  requireStatus(status);
  const phase = input.phase ?? DEFAULT_PHASE;
  if (typeof phase !== 'string') throw new TypeError('phase must be a string');
  if (input.config === null || typeof input.config !== 'object') throw new TypeError('config must be an object');
  if (input.meta === null || typeof input.meta !== 'object' || Array.isArray(input.meta)) {
    throw new TypeError('meta must be an object');
  }
  return {
    id: input.id,
    gamemodeId: input.gamemodeId,
    name: input.name,
    slug: input.slug,
    kind: input.kind,
    ...(input.number !== undefined ? { number: input.number } : {}),
    config: toJson(input.config, 'config'),
    meta: toJson(input.meta, 'meta'),
    metaVersion: 0,
    status,
    phase,
    eventCount: 0,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };
}

export function checkedCache(cache: AppendCache): AppendCache {
  requireStatus(cache.status);
  if (typeof cache.phase !== 'string') throw new TypeError('phase must be a string');
  requireTime(cache.updatedAt, 'updatedAt');
  return { status: cache.status, phase: cache.phase, updatedAt: cache.updatedAt };
}

/** A deep copy of a batch of events; the error when an id is twice in the batch. */
export function checkedBatch(events: readonly TournamentEvent[]): {
  events: TournamentEvent[];
  ids: string[];
  error: StoreError | null;
} {
  const copies = events.map((event, index) => {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      throw new TypeError(`events[${index}] must be an object`);
    }
    requireId(event.id, `events[${index}].id`);
    return toJson(event, `events[${index}]`);
  });
  const ids = copies.map((event) => event.id);
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  return {
    events: copies,
    ids,
    error: repeated === undefined ? null : { code: 'duplicate', field: 'eventId', value: repeated },
  };
}

/** A deep copy of what saveGamemodeData was given. */
export function checkedGamemodeData(expectedVersion: number, data: GamemodeData): GamemodeData {
  requireCount(expectedVersion, 'expectedVersion');
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new TypeError('data must be an object');
  return toJson(data, 'data');
}

const byId = (a: TournamentRecord, b: TournamentRecord): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** createdAt, then id: the order of listActive. */
export const oldestFirst = (a: TournamentRecord, b: TournamentRecord): number =>
  a.createdAt - b.createdAt || byId(a, b);
/** The order of listRecent. */
export const newestFirst = (a: TournamentRecord, b: TournamentRecord): number => oldestFirst(b, a);

export function limitOf(limit: number): number {
  requireCount(limit, 'limit');
  return limit;
}
