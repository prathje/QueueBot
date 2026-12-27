/**
 * MongoTournamentStore against a FAKE server (storage_fake_mongoose.ts): mongoose's casting and the BSON encoding
 * are real, the server's matching, update operators and atomicity are modelled. The same contract runs against a
 * real MongoDB with scripts/verify_tournament_store.ts.
 */
import mongoose from 'mongoose';
import { replay } from '../../src/tournament';
import { InMemoryTournamentStore } from '../../src/tournament/storage';
import {
  escapeKey,
  MongoTournamentModels,
  MongoTournamentStore,
  unescapeKey,
} from '../../src/tournament/storage/mongo';
import {
  TournamentCounterModel,
  TournamentGamemodeModel,
  TournamentModel,
} from '../../src/tournament/storage/mongo_models';
import { T0 } from './helpers';
import { AWKWARD_JSON, makeEvent, makeTournament, playThroughStore, runStorageContract } from './storage_contract';
import { FakeMongo, fakeModel } from './storage_fake_mongoose';

const modelsOn = (db: FakeMongo): MongoTournamentModels => ({
  Tournament: fakeModel(TournamentModel, db),
  Counter: fakeModel(TournamentCounterModel, db),
  Gamemode: fakeModel(TournamentGamemodeModel, db),
});

async function openStore(db: FakeMongo = new FakeMongo()): Promise<{ db: FakeMongo; store: MongoTournamentStore }> {
  const store = new MongoTournamentStore(modelsOn(db));
  await store.init();
  return { db, store };
}

runStorageContract('MongoTournamentStore on the fake server', async () => {
  const { db, store } = await openStore();
  return { store, restart: async () => (await openStore(db)).store };
});

const cache = { status: 'active', phase: 'rounds', updatedAt: T0 + 1 } as const;

/** Every value in `doc` that is not JSON (a Date, an ObjectId, ...), by path. */
function nonJson(value: unknown, path: string = ''): string[] {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return [];
  if (Array.isArray(value)) return value.flatMap((item, index) => nonJson(item, `${path}[${index}]`));
  if (typeof value === 'object' && Object.getPrototypeOf(Object.getPrototypeOf(value)) === null) {
    return Object.entries(value).flatMap(([key, item]) => nonJson(item, `${path}.${key}`));
  }
  return [path];
}

describe('MongoTournamentStore: what is in the database', () => {
  it('keeps one document per tournament, with the log inside and nothing but JSON below the _id', async () => {
    const { db, store } = await openStore();
    await store.create(makeTournament({ kind: 'weekly', number: 4 }));
    await store.appendEvents('t1', 0, [makeEvent(0), makeEvent(1)], cache);
    await store.appendEvents('t1', 2, [makeEvent(2)], { ...cache, updatedAt: T0 + 2 });
    await store.updateMeta('t1', 0, { v: 1, poll: {} });
    await store.nextWeeklyNumber('gctf', { consume: true });

    const docs = db.docs('tournaments');
    expect(docs).toHaveLength(1);
    const { _id, ...doc } = docs[0];
    expect(_id).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(nonJson(doc)).toEqual([]);
    expect(doc).toEqual({
      tournamentId: 't1',
      gamemodeId: 'gctf',
      name: 'Weekly #1',
      slug: 'slug-t1',
      kind: 'weekly',
      number: 4,
      status: 'active',
      phase: 'rounds',
      config: makeTournament().config,
      meta: { v: 1, poll: {} },
      metaVersion: 1,
      eventLog: [makeEvent(0), makeEvent(1), makeEvent(2)],
      eventCount: 3,
      createdAt: T0,
      updatedAt: T0 + 2,
    });
    expect(db.docs('tournament_counters')).toEqual([{ _id: 'weekly:gctf', value: 1 }]);
  });

  it('does a successful append, and a successful meta update, as exactly one write to the server', async () => {
    const { db, store } = await openStore();
    await store.create(makeTournament());
    db.ops.length = 0;
    await store.appendEvents('t1', 0, [makeEvent(0), makeEvent(1), makeEvent(2)], cache);
    expect(db.ops).toEqual(['tournaments.updateOne']);
    db.ops.length = 0;
    await store.updateMeta('t1', 0, { v: 2 });
    expect(db.ops).toEqual(['tournaments.updateOne']);
    db.ops.length = 0;
    await store.create(makeTournament({ id: 't2' }));
    expect(db.ops).toEqual(['tournaments.create']);
    db.ops.length = 0;
    await store.nextWeeklyNumber('gctf', { consume: true });
    expect(db.ops).toEqual(['tournament_counters.findOneAndUpdate']);
    // A refused append is one write (which matches nothing) and one read to say why.
    db.ops.length = 0;
    await store.appendEvents('t1', 1, [makeEvent(3)], cache);
    expect(db.ops).toEqual(['tournaments.updateOne', 'tournaments.findOne']);
  });

  it('does not read the log for lists', async () => {
    const { db, store } = await openStore();
    await store.create(makeTournament());
    await store.appendEvents('t1', 0, [makeEvent(0)], cache);
    // The fake applies the projection the store asks for; a record built from it must still be complete.
    const [listed] = await store.listActive();
    expect(listed).toEqual((await store.load('t1'))!.record);
    expect(db.ops.slice(-2)).toEqual(['tournaments.find', 'tournaments.findOne']);
  });

  it('escapes the keys MongoDB gives a meaning to, and only those', async () => {
    const { db, store } = await openStore();
    const meta = { v: 1, 'a.b': { $set: 1, '': 2, '%': 3, plain: 4, ключ: 5 }, list: [{ 'x.y': null }] };
    await store.create(makeTournament({ meta }));
    await store.appendEvents('t1', 0, [makeEvent(0, { 'dotted.key': { $inc: 1 } })], cache);
    const [doc] = db.docs('tournaments');
    expect(doc.meta).toEqual({
      v: 1,
      'a%2Eb': { '%24set': 1, '%': 2, '%25': 3, plain: 4, ключ: 5 },
      list: [{ 'x%2Ey': null }],
    });
    expect(doc.eventLog[0]['dotted%2Ekey']).toEqual({ '%24inc': 1 });
    const loaded = (await store.load('t1'))!;
    expect(loaded.record.meta).toStrictEqual(meta);
    expect(loaded.events[0]).toStrictEqual(makeEvent(0, { 'dotted.key': { $inc: 1 } }));
  });

  it('escapes and restores any key', () => {
    const keys = [
      '',
      '%',
      '%%',
      '%2E',
      '%25',
      '.',
      '$',
      'a.b.c',
      '$set',
      'nul\u0000',
      'plain',
      'ü🦆',
      '%_',
      '.%.$',
      '%%2E',
    ];
    for (const key of keys) {
      const escaped = escapeKey(key);
      expect(escaped).not.toMatch(/[.$\0]/);
      expect(escaped).not.toBe('');
      expect(unescapeKey(escaped)).toBe(key);
    }
    expect(new Set(keys.map(escapeKey)).size).toBe(keys.length);
    expect(escapeKey('plain_key-1')).toBe('plain_key-1');
    const keysOf = (value: unknown): string[] =>
      value === null || typeof value !== 'object'
        ? []
        : Array.isArray(value)
          ? value.flatMap(keysOf)
          : Object.entries(value).flatMap(([key, item]) => [key, ...keysOf(item)]);
    for (const key of keysOf(AWKWARD_JSON)) expect(unescapeKey(escapeKey(key))).toBe(key);
  });

  it('still refuses a duplicate event id when the application sets strictQuery globally', async () => {
    // The duplicate check is a filter on `eventLog.id`, which is not a schema path: strictQuery must not drop it.
    mongoose.set('strictQuery', true);
    try {
      const { store } = await openStore();
      await store.create(makeTournament());
      await store.appendEvents('t1', 0, [makeEvent(0)], cache);
      expect(await store.appendEvents('t1', 1, [makeEvent(0)], cache)).toEqual({
        ok: false,
        error: { code: 'duplicate', field: 'eventId', value: 'e0' },
      });
    } finally {
      mongoose.set('strictQuery', false);
    }
  });

  it('refuses to load a document that was tampered with', async () => {
    const { db, store } = await openStore();
    await store.create(makeTournament());
    await store.appendEvents('t1', 0, [makeEvent(0)], cache);
    const collection = db.collection('tournaments');
    const [doc] = collection.read();

    collection.write({ ...doc, eventCount: 5 }, 0);
    await expect(store.load('t1')).rejects.toThrow('corrupt');
    // A Date as the driver would hand it out (jest's own Date class is foreign to the BSON library).
    const { at } = mongoose.mongo.BSON.EJSON.parse('{"at":{"$date":"2027-01-15T08:00:00Z"}}') as { at: Date };
    collection.write({ ...doc, meta: { v: 1, at } }, 0);
    await expect(store.load('t1')).rejects.toThrow('not plain JSON at t1.meta.at: Date');
    collection.write({ ...doc, eventLog: [{ ...doc.eventLog[0], ref: new mongoose.Types.ObjectId() }] }, 0);
    await expect(store.load('t1')).rejects.toThrow('not plain JSON at t1.events[0].ref');
    collection.write(doc, 0);
    expect((await store.load('t1'))!.events).toEqual([makeEvent(0)]);
  });

  it('depends on init(): without the unique indexes a second active slug would get in', async () => {
    const db = new FakeMongo();
    const store = new MongoTournamentStore(modelsOn(db));
    await store.create(makeTournament({ id: 'a', slug: 'weekly' }));
    expect((await store.create(makeTournament({ id: 'b', slug: 'weekly' }))).ok).toBe(true);
    // And init() over such data fails loudly instead of leaving the index out.
    await expect(store.init()).rejects.toThrow('E11000');
  });

  it('tells the unique indexes apart from the error message alone (old servers send no keyPattern)', async () => {
    const db = new FakeMongo();
    const models = modelsOn(db);
    const failing = (index: string) =>
      new MongoTournamentStore({
        ...models,
        Tournament: new Proxy(models.Tournament, {
          get: (target, property, receiver) =>
            property === 'create'
              ? async () => {
                  throw Object.assign(
                    new Error(`E11000 duplicate key error collection: db.tournaments index: ${index}`),
                    {
                      code: 11000,
                    },
                  );
                }
              : Reflect.get(target, property, receiver),
        }),
      });
    const input = makeTournament({ kind: 'weekly', number: 2 });
    expect(await failing('tournamentId_1 dup key: { tournamentId: "t1" }').create(input)).toMatchObject({
      error: { code: 'duplicate', field: 'id', value: 't1' },
    });
    expect(await failing('slug_1 dup key: { slug: "slug-t1" }').create(input)).toMatchObject({
      error: { code: 'duplicate', field: 'slug', value: 'slug-t1' },
    });
    expect(
      await failing('gamemodeId_1_number_1 dup key: { gamemodeId: "gctf", number: 2 }').create(input),
    ).toMatchObject({
      error: { code: 'duplicate', field: 'number', value: 2 },
    });
    await expect(failing('somethingElse_1 dup key: {}').create(input)).rejects.toThrow('E11000');
  });

  it('passes other database errors on', async () => {
    const db = new FakeMongo();
    const models = modelsOn(db);
    const down = new Error('connection refused');
    const store = new MongoTournamentStore({
      ...models,
      Tournament: new Proxy(models.Tournament, {
        get: () => () => {
          throw down;
        },
      }),
    });
    await expect(store.create(makeTournament())).rejects.toBe(down);
    await expect(store.load('t1')).rejects.toBe(down);
    await expect(store.appendEvents('t1', 0, [makeEvent(0)], cache)).rejects.toBe(down);
    await expect(store.updateMeta('t1', 0, { v: 1 })).rejects.toBe(down);
    await expect(store.listActive()).rejects.toBe(down);
  });
});

describe('MongoTournamentStore: document size', () => {
  it('stays far below the 16 MB document limit for a large tournament', async () => {
    // 16 teams, everybody against everybody, best of 3, with council interventions, played by the real core (through the in-memory store,
    // which is fast), then stored through the Mongo store to see what the document weighs as BSON.
    const memory = new InMemoryTournamentStore();
    const state = await playThroughStore(memory, {
      id: 'big',
      teams: 16,
      seed: 11,
      settings: { base: { bestOf: 3, maxDurationMinutes: 100_000 } },
      interventions: 0.05,
    });
    const played = (await memory.load('big'))!;
    expect(played.events.length).toBeGreaterThan(400);

    const { db, store } = await openStore();
    expect((await store.create(makeTournament({ id: 'big', config: played.record.config }))).ok).toBe(true);
    for (let from = 0; from < played.events.length; from += 100) {
      const appended = await store.appendEvents('big', from, played.events.slice(from, from + 100), cache);
      expect(appended.ok).toBe(true);
    }
    const loaded = (await store.load('big'))!;
    expect(replay(loaded.record.config, loaded.events)).toEqual(state);

    const [bytes] = db.sizes('tournaments');
    expect(bytes).toBeLessThan(16 * 1024 * 1024 * 0.05);
    // What the log costs per event, to extrapolate from: see the estimate in mongo_models.ts.
    expect(bytes / played.events.length).toBeGreaterThan(200);
    expect(bytes / played.events.length).toBeLessThan(600);
  });
});
