/**
 * TournamentStore on MongoDB through mongoose, without multi-document transactions (the bot runs against a
 * standalone mongod, which has none).
 *
 * Why the guarantees of ./types.ts hold (document layout: ./mongo_models.ts):
 *
 *  - Atomic append: ONE updateOne on ONE document,
 *      filter  { tournamentId, eventCount: expectedLength, 'eventLog.id': { $nin: <new ids> } }
 *      update  { $push: { eventLog: { $each: events } }, $inc: { eventCount: n }, $set: { status, phase, updatedAt } }
 *    MongoDB applies an update to a single document atomically: all of $push, $inc and $set or nothing, and
 *    filter and update are evaluated together under the document's write lock/conflict check. Two appends with
 *    the same expectedLength therefore cannot both match: the second one sees the incremented eventCount. `$each`
 *    appends in array order at the end, so the log order is the append order.
 *  - Unique event ids: the `$nin` condition is part of that same filter.
 *  - Meta: one updateOne filtered on `metaVersion`, with `$inc: { metaVersion: 1 }`.
 *  - Uniqueness of id, active slug and weekly number: unique (partial) indexes; an E11000 becomes `duplicate`.
 *    `init()` must have built the indexes, the guarantees rest on them.
 *  - Counter: one findOneAndUpdate with `$inc` and upsert on the counter document's `_id`.
 *  - Gamemode data: one updateOne on one document, filtered on `version` with `$inc: { version: 1 }`; the first save
 *    inserts the document, and the unique `_id` lets only one of several inserts through.
 *  - Read-your-writes: reads and writes go to the same (primary) node with the driver's default write concern
 *    (acknowledged). A read preference of `secondary` would break it; do not set one.
 *
 * When a write matched nothing, a second read finds out why (not found, stale length, duplicate id). That read is
 * only for the error report and is not atomic with the write, which is fine: the write itself was refused.
 *
 * No aggregation pipelines, no populate, no mongoose documents: everything is read with lean() and converted to
 * the plain records of the interface here. Payload keys that MongoDB treats specially (`$...`, `a.b`) are escaped
 * on the way in and restored on the way out, so any JSON object can be stored.
 */
import type { Model } from 'mongoose';
import type { TournamentConfig, TournamentEvent } from '../types';
import { isPlainObject, toJson } from './json';
import { TournamentCounterModel, TournamentGamemodeModel, TournamentModel } from './mongo_models';
import { checkedBatch, checkedCache, checkedGamemodeData, limitOf, newRecord, requireCount } from './shared';
import type {
  AppendCache,
  GamemodeData,
  ListFilter,
  LoadedTournament,
  NewTournament,
  StoreError,
  StoreResult,
  TournamentMeta,
  TournamentRecord,
  TournamentStore,
} from './types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyModel = Model<any>;
type Doc = Record<string, unknown>;

export interface MongoTournamentModels {
  Tournament: AnyModel;
  Counter: AnyModel;
  Gamemode: AnyModel;
}

// ---------------------------------------------------------------------------------------------------------------
// Payload keys
// ---------------------------------------------------------------------------------------------------------------

/**
 * MongoDB gives `$` and `.` in field names a meaning (operators, paths), refuses NUL, and mongoose does not like
 * an empty name. Such characters are stored percent-escaped ("a.b" -> "a%2Eb", "" -> "%"), and `%` itself as
 * "%25" so the escape can be undone. Keys without them, which is practically all, are stored as they are.
 */
export function escapeKey(key: string): string {
  if (key === '') return '%';
  return key.replace(/[%.$\0]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

export function unescapeKey(key: string): string {
  if (key === '%') return '';
  return key.replace(/%([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function mapKeys(value: unknown, rename: (key: string) => string): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => mapKeys(item, rename));
  // A Date, ObjectId, ... is left as it is: on the way out toJson refuses it, instead of it turning into {}.
  if (!isPlainObject(value)) return value;
  const result: Doc = {};
  for (const [key, item] of Object.entries(value)) result[rename(key)] = mapKeys(item, rename);
  return result;
}

/** JSON payload -> what is stored. The result shares nothing with the argument. */
const encode = (value: unknown): unknown => mapKeys(value, escapeKey);
/** Stored payload -> JSON, checked: a Date or ObjectId somebody put into the database by hand is refused. */
const decode = <T>(value: unknown, path: string): T => toJson(mapKeys(value, unescapeKey), path) as T;

// ---------------------------------------------------------------------------------------------------------------

function isDuplicateKey(error: unknown): error is { code: number; keyPattern?: Doc; message?: string } {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000;
}

/** Which unique index an E11000 is about. */
function duplicateOf(error: { keyPattern?: Doc; message?: string }, record: TournamentRecord): StoreError {
  const keys = error.keyPattern ? Object.keys(error.keyPattern) : [];
  const message = error.message ?? '';
  const about = (field: string): boolean =>
    keys.length > 0 ? keys.includes(field) : new RegExp(`index: \\S*${field}`).test(message);
  if (about('tournamentId')) return { code: 'duplicate', field: 'id', value: record.id };
  if (about('number')) return { code: 'duplicate', field: 'number', value: record.number ?? Number.NaN };
  if (about('slug')) return { code: 'duplicate', field: 'slug', value: record.slug };
  throw error;
}

function toRecord(doc: Doc): TournamentRecord {
  const id = doc.tournamentId as string;
  return {
    id,
    gamemodeId: doc.gamemodeId as string,
    name: (doc.name as string | undefined) ?? '',
    slug: doc.slug as string,
    kind: doc.kind as TournamentRecord['kind'],
    ...(typeof doc.number === 'number' ? { number: doc.number } : {}),
    config: decode<TournamentConfig>(doc.config, `${id}.config`),
    meta: decode<TournamentMeta>(doc.meta, `${id}.meta`),
    metaVersion: doc.metaVersion as number,
    status: doc.status as TournamentRecord['status'],
    phase: (doc.phase as string | undefined) ?? '',
    eventCount: doc.eventCount as number,
    createdAt: doc.createdAt as number,
    updatedAt: doc.updatedAt as number,
  };
}

const WITHOUT_LOG = { eventLog: 0 } as const;
const counterKey = (gamemodeId: string): string => `weekly:${gamemodeId}`;

export class MongoTournamentStore implements TournamentStore {
  private readonly Tournament: AnyModel;
  private readonly Counter: AnyModel;
  private readonly Gamemode: AnyModel;

  /** The models are injectable for tests; production uses the real ones on the default mongoose connection. */
  constructor(
    models: MongoTournamentModels = {
      Tournament: TournamentModel,
      Counter: TournamentCounterModel,
      Gamemode: TournamentGamemodeModel,
    },
  ) {
    this.Tournament = models.Tournament;
    this.Counter = models.Counter;
    this.Gamemode = models.Gamemode;
  }

  /**
   * Builds the indexes and waits for them. Call once at startup, before the first write: uniqueness of ids, active
   * slugs and weekly numbers is enforced by the unique indexes and by nothing else. Rejects when an index cannot
   * be built (existing data violates it).
   */
  async init(): Promise<void> {
    await this.Tournament.createIndexes();
    await this.Counter.createIndexes();
    await this.Gamemode.createIndexes();
  }

  async create(tournament: NewTournament): Promise<StoreResult<TournamentRecord>> {
    const record = newRecord(tournament);
    const { id, config, meta, ...fields } = record;
    try {
      await this.Tournament.create({
        ...fields,
        tournamentId: id,
        config: encode(config),
        meta: encode(meta),
        eventLog: [],
      });
    } catch (error) {
      if (isDuplicateKey(error)) return { ok: false, error: duplicateOf(error, record) };
      throw error;
    }
    return { ok: true, value: record };
  }

  async load(id: string): Promise<LoadedTournament | null> {
    const doc = (await this.Tournament.findOne({ tournamentId: id }).lean()) as Doc | null;
    if (!doc) return null;
    const record = toRecord(doc);
    const log = Array.isArray(doc.eventLog) ? doc.eventLog : [];
    if (log.length !== record.eventCount) {
      // Cannot happen through this store (both change in one atomic update); somebody edited the document.
      throw new Error(`tournament ${id} is corrupt: eventCount ${record.eventCount}, but ${log.length} events`);
    }
    return { record, events: log.map((event, index) => decode<TournamentEvent>(event, `${id}.events[${index}]`)) };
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
    if (batch.error) return { ok: false, error: batch.error };

    const filter: Doc = { tournamentId: id, eventCount: expectedLength };
    const update: Doc = { $set: cached };
    if (batch.events.length > 0) {
      filter['eventLog.id'] = { $nin: batch.ids };
      update.$push = { eventLog: { $each: batch.events.map(encode) } };
      update.$inc = { eventCount: batch.events.length };
    }

    let matched: number;
    try {
      matched = (await this.Tournament.updateOne(filter, update)).matchedCount;
    } catch (error) {
      // The only unique index an append can run into: the tournament became active again and its slug is taken.
      if (isDuplicateKey(error)) {
        const current = (await this.Tournament.findOne({ tournamentId: id }, WITHOUT_LOG).lean()) as Doc | null;
        return { ok: false, error: { code: 'duplicate', field: 'slug', value: (current?.slug as string) ?? '' } };
      }
      throw error;
    }
    if (matched === 1) return { ok: true, value: { eventCount: expectedLength + batch.events.length } };

    // Refused. Find out why, for the caller.
    const current = (await this.Tournament.findOne(
      { tournamentId: id },
      { eventCount: 1, 'eventLog.id': 1 },
    ).lean()) as {
      eventCount: number;
      eventLog?: Array<{ id?: unknown }>;
    } | null;
    if (!current) return { ok: false, error: { code: 'notFound', id } };
    if (current.eventCount !== expectedLength) {
      return {
        ok: false,
        error: { code: 'conflict', what: 'events', expected: expectedLength, actual: current.eventCount },
      };
    }
    const known = new Set((current.eventLog ?? []).map((event) => event.id));
    const duplicate = batch.ids.find((eventId) => known.has(eventId));
    if (duplicate !== undefined) return { ok: false, error: { code: 'duplicate', field: 'eventId', value: duplicate } };
    throw new Error(`append to tournament ${id} was refused for no visible reason (document changed by hand?)`);
  }

  async updateMeta(
    id: string,
    expectedMetaVersion: number,
    meta: TournamentMeta,
    updatedAt?: number,
  ): Promise<StoreResult<{ metaVersion: number }>> {
    requireCount(expectedMetaVersion, 'expectedMetaVersion');
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) throw new TypeError('meta must be an object');
    const copy = encode(toJson(meta, 'meta'));

    const result = await this.Tournament.updateOne(
      { tournamentId: id, metaVersion: expectedMetaVersion },
      { $set: { meta: copy, ...(updatedAt !== undefined ? { updatedAt } : {}) }, $inc: { metaVersion: 1 } },
    );
    if (result.matchedCount === 1) return { ok: true, value: { metaVersion: expectedMetaVersion + 1 } };

    const current = (await this.Tournament.findOne({ tournamentId: id }, { metaVersion: 1 }).lean()) as {
      metaVersion: number;
    } | null;
    if (!current) return { ok: false, error: { code: 'notFound', id } };
    return {
      ok: false,
      error: { code: 'conflict', what: 'meta', expected: expectedMetaVersion, actual: current.metaVersion },
    };
  }

  async listActive(filter: ListFilter = {}): Promise<TournamentRecord[]> {
    const query: Doc = { status: 'active' };
    if (filter.gamemodeId !== undefined) query.gamemodeId = filter.gamemodeId;
    const docs = (await this.Tournament.find(query, WITHOUT_LOG)
      .sort({ createdAt: 1, tournamentId: 1 })
      .lean()) as Doc[];
    return docs.map(toRecord);
  }

  async findActiveByGamemode(gamemodeId: string): Promise<TournamentRecord | null> {
    const docs = (await this.Tournament.find({ status: 'active', gamemodeId }, WITHOUT_LOG)
      .sort({ createdAt: -1, tournamentId: -1 })
      .limit(1)
      .lean()) as Doc[];
    return docs.length > 0 ? toRecord(docs[0]) : null;
  }

  async findBySlug(slug: string): Promise<TournamentRecord | null> {
    const active = (await this.Tournament.findOne({ slug, status: 'active' }, WITHOUT_LOG).lean()) as Doc | null;
    if (active) return toRecord(active);
    const docs = (await this.Tournament.find({ slug }, WITHOUT_LOG)
      .sort({ createdAt: -1, tournamentId: -1 })
      .limit(1)
      .lean()) as Doc[];
    return docs.length > 0 ? toRecord(docs[0]) : null;
  }

  async nextWeeklyNumber(gamemodeId: string, options: { consume: boolean }): Promise<number> {
    const key = counterKey(gamemodeId);
    if (!options.consume) {
      const counter = (await this.Counter.findOne({ _id: key }).lean()) as { value?: number } | null;
      return (counter?.value ?? 0) + 1;
    }
    for (let attempt = 1; ; attempt++) {
      try {
        const counter = (await this.Counter.findOneAndUpdate(
          { _id: key },
          { $inc: { value: 1 } },
          { upsert: true, new: true },
        ).lean()) as unknown as { value: number };
        return counter.value;
      } catch (error) {
        // Two first-ever callers can both try to insert the counter; the loser simply increments it.
        if (!isDuplicateKey(error) || attempt >= 5) throw error;
      }
    }
  }

  async loadGamemodeData(gamemodeId: string): Promise<{ data: GamemodeData; version: number } | null> {
    const doc = (await this.Gamemode.findOne({ _id: gamemodeId }).lean()) as Doc | null;
    if (!doc) return null;
    return { data: decode<GamemodeData>(doc.data, `gamemode ${gamemodeId}`), version: doc.version as number };
  }

  async saveGamemodeData(
    gamemodeId: string,
    expectedVersion: number,
    data: GamemodeData,
  ): Promise<StoreResult<{ version: number }>> {
    const copy = encode(checkedGamemodeData(expectedVersion, data));
    if (expectedVersion === 0) {
      try {
        await this.Gamemode.create({ _id: gamemodeId, version: 1, data: copy });
        return { ok: true, value: { version: 1 } };
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
      }
    } else {
      const result = await this.Gamemode.updateOne(
        { _id: gamemodeId, version: expectedVersion },
        { $set: { data: copy }, $inc: { version: 1 } },
      );
      if (result.matchedCount === 1) return { ok: true, value: { version: expectedVersion + 1 } };
    }
    const current = (await this.Gamemode.findOne({ _id: gamemodeId }).lean()) as { version: number } | null;
    return {
      ok: false,
      error: { code: 'conflict', what: 'gamemode', expected: expectedVersion, actual: current?.version ?? 0 },
    };
  }

  async listRecent(gamemodeId: string, limit: number): Promise<TournamentRecord[]> {
    const count = limitOf(limit);
    if (count === 0) return [];
    const docs = (await this.Tournament.find({ gamemodeId }, WITHOUT_LOG)
      .sort({ createdAt: -1, tournamentId: -1 })
      .limit(count)
      .lean()) as Doc[];
    return docs.map(toRecord);
  }
}
