/**
 * Verifies MongoTournamentStore against a REAL MongoDB: the storage contract of
 * tests/tournament/storage_contract.ts (the same suite the unit tests run against the in-memory store and a fake
 * server), plus a few checks that only make sense with a real server (indexes, raw documents, racing connections,
 * document size).
 *
 * Not part of `npm test` (jest only looks in src/ and tests/). Run it by hand, once per MongoDB version you care
 * about:
 *
 *   MONGODB_URI=mongodb://localhost:27017 \
 *     npx jest --rootDir . --roots scripts --testMatch '<rootDir>/scripts/verify_tournament_store.ts' --verbose
 *
 * It takes a minute or two, needs no replica set, and prints the server version and the size of a 64-team
 * tournament's document.
 *
 * Safety: it never touches the database named in the URI. It works in a throwaway database
 * `queuebot_store_verify_<random>` on that server and drops it at the end (also when tests fail). Should a run be
 * killed half-way, a database with that prefix is left behind and can simply be dropped.
 */
import mongoose, { Connection } from 'mongoose';
import { MongoTournamentStore } from '../src/tournament/storage/mongo';
import {
  TournamentCounterModel,
  TournamentGamemodeModel,
  TournamentModel,
} from '../src/tournament/storage/mongo_models';
import { T0 } from '../tests/tournament/helpers';
import {
  AWKWARD_JSON,
  makeEvent,
  makeTournament,
  playThroughStore,
  runStorageContract,
} from '../tests/tournament/storage_contract';

const uri = process.env.MONGODB_URI;
const dbName = `queuebot_store_verify_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const cache = { status: 'active', phase: 'rounds', updatedAt: T0 + 1 } as const;

if (!uri) {
  it('needs MONGODB_URI', () => {
    throw new Error('set MONGODB_URI, e.g. MONGODB_URI=mongodb://localhost:27017');
  });
} else {
  jest.setTimeout(120_000);
  const connections: Connection[] = [];

  /** A store on a connection of its own: what another bot process (or the bot after a restart) has. */
  const connect = async (): Promise<MongoTournamentStore> => {
    const connection = await mongoose.createConnection(uri, { dbName, serverSelectionTimeoutMS: 5000 }).asPromise();
    connections.push(connection);
    const store = new MongoTournamentStore({
      Tournament: connection.model('Tournament', TournamentModel.schema),
      Counter: connection.model('TournamentCounter', TournamentCounterModel.schema),
      Gamemode: connection.model('TournamentGamemode', TournamentGamemodeModel.schema),
    });
    await store.init();
    return store;
  };

  const raw = (collection: string) => connections[0].db!.collection(collection);

  /** Empties the database but keeps the collections and their indexes. */
  const open = async (): Promise<MongoTournamentStore> => {
    const store = connections.length > 0 ? null : await connect();
    await raw('tournaments').deleteMany({});
    await raw('tournament_counters').deleteMany({});
    await raw('tournament_gamemodes').deleteMany({});
    while (connections.length > 1) await connections.pop()!.close();
    return store ?? new MongoTournamentStore(modelsOf(connections[0]));
  };

  const modelsOf = (connection: Connection) => ({
    Tournament: connection.models.Tournament,
    Counter: connection.models.TournamentCounter,
    Gamemode: connection.models.TournamentGamemode,
  });

  afterAll(async () => {
    if (connections.length > 0) await connections[0].db!.dropDatabase();
    await Promise.all(connections.map((connection) => connection.close()));
  });

  runStorageContract(`MongoTournamentStore on a real MongoDB (database ${dbName})`, async () => ({
    store: await open(),
    restart: connect,
  }));

  describe('MongoTournamentStore on a real MongoDB: beyond the contract', () => {
    let store: MongoTournamentStore;
    beforeEach(async () => {
      store = await open();
    });

    it('reports the server it ran against', async () => {
      const info = await connections[0].db!.admin().serverInfo();
      const hello = await connections[0].db!.admin().command({ hello: 1 });
      // eslint-disable-next-line no-console
      console.log(
        `MongoDB ${info.version}, ${hello.setName ? `replica set ${hello.setName}` : 'standalone (no transactions)'}, ` +
          `mongoose ${mongoose.version}, database ${dbName}`,
      );
      expect(typeof info.version).toBe('string');
    });

    it('has built the unique indexes, the partial ones with their filters', async () => {
      const indexes = await raw('tournaments').indexes();
      const find = (key: Record<string, number>) =>
        indexes.find((index) => JSON.stringify(index.key) === JSON.stringify(key));
      expect(find({ tournamentId: 1 })).toMatchObject({ unique: true });
      expect(find({ slug: 1 })).toMatchObject({ unique: true, partialFilterExpression: { status: 'active' } });
      expect(find({ gamemodeId: 1, number: 1 })).toMatchObject({
        unique: true,
        partialFilterExpression: { number: { $type: 'number' } },
      });
      expect(find({ gamemodeId: 1, createdAt: -1 })).toBeDefined();
    });

    it('stores one document per tournament without Dates or other BSON types below the _id', async () => {
      await store.create(makeTournament({ kind: 'weekly', number: 4, meta: { v: 1, payload: AWKWARD_JSON } }));
      await store.appendEvents('t1', 0, [makeEvent(0, { payload: AWKWARD_JSON }), makeEvent(1)], cache);
      await store.updateMeta('t1', 0, { v: 2, payload: AWKWARD_JSON });
      await store.nextWeeklyNumber('gctf', { consume: true });

      const docs = await raw('tournaments').find({}).toArray();
      expect(docs).toHaveLength(1);
      const { _id, ...doc } = docs[0];
      expect(String(_id)).toMatch(/^[0-9a-f]{24}$/);
      const foreign: string[] = [];
      const walk = (value: unknown, path: string): void => {
        if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return;
        if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${path}[${index}]`));
        else if (Object.getPrototypeOf(Object.getPrototypeOf(value)) === null) {
          for (const [key, item] of Object.entries(value as object)) walk(item, `${path}.${key}`);
        } else foreign.push(path);
      };
      walk(doc, '');
      expect(foreign).toEqual([]);
      expect(Object.keys(doc).sort()).toEqual(
        [
          'config',
          'createdAt',
          'eventCount',
          'eventLog',
          'gamemodeId',
          'kind',
          'meta',
          'metaVersion',
          'name',
          'number',
          'phase',
          'slug',
          'status',
          'tournamentId',
          'updatedAt',
        ].sort(),
      );
      expect(doc).toMatchObject({ eventCount: 2, metaVersion: 1, createdAt: T0, updatedAt: T0 + 1 });
      expect(doc.eventLog.map((event: { id: string }) => event.id)).toEqual(['e0', 'e1']);
      expect(await raw('tournament_counters').find({}).toArray()).toEqual([{ _id: 'weekly:gctf', value: 1 }]);
    });

    it('lets one writer win per round when separate connections race for the same length, 40 rounds', async () => {
      const stores = [store, await connect(), await connect(), await connect()];
      await store.create(makeTournament());
      for (let round = 0; round < 40; round++) {
        const length = (await store.load('t1'))!.events.length;
        const results = await Promise.all(
          stores.flatMap((writerStore, connection) =>
            [0, 1, 2].map((slot) =>
              writerStore.appendEvents(
                't1',
                length,
                Array.from({ length: 1 + slot }, (_, index) => makeEvent(length + index, { round, connection, slot })),
                cache,
              ),
            ),
          ),
        );
        expect(results.filter((result) => result.ok)).toHaveLength(1);
        for (const result of results) {
          if (!result.ok) expect(result.error).toMatchObject({ code: 'conflict', what: 'events', expected: length });
        }
      }
      const loaded = (await stores[1].load('t1'))!;
      expect(loaded.record.eventCount).toBe(loaded.events.length);
      expect(loaded.events.map((event) => event.id)).toEqual(loaded.events.map((_, index) => `e${index}`));
      const rounds = new Map<number, Array<Record<string, number>>>();
      for (const event of loaded.events as unknown as Array<Record<string, number>>) {
        rounds.set(event.round, [...(rounds.get(event.round) ?? []), event]);
      }
      expect(rounds.size).toBe(40);
      for (const batch of rounds.values()) {
        expect(new Set(batch.map((event) => `${event.connection}/${event.slot}`)).size).toBe(1);
        expect(batch).toHaveLength(1 + batch[0].slot);
      }
    });

    it('hands out weekly numbers once across connections, 200 of them, from an empty counter', async () => {
      const stores = [store, await connect(), await connect(), await connect()];
      const numbers = await Promise.all(
        Array.from({ length: 200 }, (_, index) => stores[index % 4].nextWeeklyNumber('gctf', { consume: true })),
      );
      expect([...numbers].sort((a, b) => a - b)).toEqual(Array.from({ length: 200 }, (_, index) => index + 1));
    });

    it('lets one of many racing connections create an id, an active slug, a weekly number', async () => {
      const stores = [store, await connect(), await connect(), await connect()];
      const race = async (make: (index: number) => Parameters<MongoTournamentStore['create']>[0]) => {
        const results = await Promise.all(Array.from({ length: 12 }, (_, i) => stores[i % 4].create(make(i))));
        return results.filter((result) => result.ok).length;
      };
      expect(await race((i) => makeTournament({ id: 'same', slug: `s-${i}` }))).toBe(1);
      expect(await race((i) => makeTournament({ id: `slug-${i}`, slug: 'same' }))).toBe(1);
      expect(await race((i) => makeTournament({ id: `n-${i}`, slug: `n-${i}`, kind: 'weekly', number: 9 }))).toBe(1);
    });

    it('keeps a 64-team tournament with council interventions far below the 16 MB document limit', async () => {
      const state = await playThroughStore(store, {
        id: 'big',
        teams: 64,
        seed: 3,
        settings: { base: { bestOf: 3, swissRounds: 10 } },
        interventions: 0.05,
      });
      const [doc] = await raw('tournaments').find({ tournamentId: 'big' }).toArray();
      const bytes = mongoose.mongo.BSON.calculateObjectSize(doc);
      // eslint-disable-next-line no-console
      console.log(
        `64 teams, ${state.layout!.plan.format}, ${state.rounds.length} rounds: ${state.events.length} events, ` +
          `${bytes} bytes of BSON = ${((bytes / (16 * 1024 * 1024)) * 100).toFixed(1)}% of the 16 MB limit`,
      );
      expect(bytes).toBeLessThan(16 * 1024 * 1024 * 0.5);
      const loaded = (await (await connect()).load('big'))!;
      expect(loaded.events).toHaveLength(state.events.length);
    });
  });
}
