/**
 * The behaviour every TournamentStore must show, as one suite that runs against any implementation:
 *
 *   runStorageContract('InMemoryTournamentStore', async () => ({ store, restart: async () => store.restart() }));
 *
 * `open` is called before every test and must hand out an EMPTY database. `restart` returns a new store object
 * over the same database: what the bot has after it was restarted.
 *
 * The suite is the executable form of the guarantees listed in src/tournament/storage/types.ts.
 */
import {
  advance,
  applyEvents,
  changeSettings,
  CommandResult,
  createRng,
  createTournament,
  finaliseTeams,
  freezeLayout,
  getFinalRanking,
  getPhase,
  getStandings,
  isComplete,
  nextGameNumber,
  openEncounters,
  overrideGame,
  pause,
  recordNoShow,
  replay,
  reportGame,
  resume,
  revertEvent,
  REVERTIBLE_EVENT_TYPES,
  Rng,
  SettingsOverrides,
  startGame,
  substitutePlayer,
  TournamentConfig,
  TournamentEvent,
  TournamentState,
  withdrawTeam,
} from '../../src/tournament';
import type { AppendCache, NewTournament, TournamentStore } from '../../src/tournament/storage';
import { council, makeTeams, MINUTE, system, T0 } from './helpers';

export interface StoreHarness {
  store: TournamentStore;
  /** A new store object over the same database, as after a restart of the bot. */
  restart(): Promise<TournamentStore>;
  close?(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------------------------------------------

function nest(depth: number): unknown {
  return depth === 0 ? { leaf: [] } : { child: [nest(depth - 1)] };
}

/** JSON that a careless database layer would reshape. */
export const AWKWARD_JSON = {
  v: 1,
  emptyObject: {},
  emptyArray: [],
  emptyString: '',
  nil: null,
  nested: [[1, [2, [3, []]]], [{}], [[]], [null, [null]]],
  objectOfEmpties: { a: {}, b: [], c: { d: {} } },
  unicode: 'Zażółć gęślą jaźń 🦆 日本語 "quoted" \\ \n\t \u2028 nul:\u0000 e\u0301',
  'ключ 🗝': 'ü',
  dateLikeString: '2026-12-26T12:00:00.000Z',
  dateLikeShort: '2026-12-26',
  dateLikeNumber: 1798286400000,
  secondsLikeNumber: 1798286400,
  objectIdLike: '507f1f77bcf86cd799439011',
  numberLikeString: '12345678901234567890',
  numbers: [0, -1, 1.5, -2.25, 1e21, 5e-324, 2 ** 53 - 1, -(2 ** 31), 2 ** 31, 2 ** 32 + 1, 0.1 + 0.2, 1e-7],
  booleans: [true, false],
  'dotted.key': { $dollar: 1, 'a.b.c': [{ $set: { 'x.y': 1 } }], $: 2, '.': 3 },
  '': 'empty key',
  '%': 'percent',
  '%2E': 'looks escaped',
  'nul\u0000key': 0,
  _id: 'not an object id',
  __v: 7,
  id: 'x',
  length: 3,
  constructor: 'c',
  toString: 's',
  hasOwnProperty: 'h',
  numericKeys: { '1': 'a', '0': 'b', '10': 'c', '-1': 'd' },
  deep: nest(40),
  long: 'x'.repeat(20_000),
  snowflakes: { '1234567890123456789': ['9876543210987654321'] },
};

const copyOf = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function makeTournament(overrides: Partial<NewTournament> = {}): NewTournament {
  const id = overrides.id ?? 't1';
  return {
    id,
    gamemodeId: 'gctf',
    name: 'Weekly #1',
    slug: `slug-${id}`,
    kind: 'manual',
    config: { id, name: 'Weekly #1', seed: 7, settings: { base: { bestOf: 3 } } },
    meta: { v: 1, channelId: '123456789012345678', messageIds: [], deadlines: { checkIn: T0 + MINUTE } },
    createdAt: T0,
    ...overrides,
  };
}

/** An event for tests that only care about the log, not about the core's rules. */
export function makeEvent(position: number, extra: Record<string, unknown> = {}): TournamentEvent {
  return {
    id: `e${position}`,
    at: T0 + position,
    actor: 'council-1',
    role: 'council',
    type: 'noShowRecorded',
    kind: 'other',
    note: `event ${position}`,
    ...extra,
  } as TournamentEvent;
}

const cache = (overrides: Partial<AppendCache> = {}): AppendCache => ({
  status: 'active',
  phase: 'rounds',
  updatedAt: T0 + 1000,
  ...overrides,
});

// ---------------------------------------------------------------------------------------------------------------
// A real tournament, played through a store
// ---------------------------------------------------------------------------------------------------------------

const pick = <T>(rng: Rng, items: readonly T[]): T =>
  items[Math.min(items.length - 1, Math.floor(rng() * items.length))];

export interface PlayOptions {
  id: string;
  teams: number;
  seed: number;
  settings?: SettingsOverrides;
  /** Chance per step of a council intervention (pause, override, withdrawal, substitution, revert, ...). */
  interventions?: number;
  /** Called between commands with the number of events so far; may return another store to go on with. */
  betweenCommands?: (eventCount: number) => Promise<TournamentStore | void>;
}

/**
 * Creates a tournament in the store and plays it to the end with the real core: every command is computed
 * against the state in memory and its events are appended through the store before they count.
 * Returns the in-memory state the stored log has to replay to.
 */
export async function playThroughStore(initialStore: TournamentStore, options: PlayOptions): Promise<TournamentState> {
  const rng = createRng(options.seed);
  const config: TournamentConfig = {
    id: options.id,
    name: `Tournament ${options.id}`,
    seed: options.seed,
    settings: options.settings ?? {},
  };
  let store = initialStore;
  let state = createTournament(config);
  let now = T0;
  let substitutes = 0;

  const created = await store.create(makeTournament({ id: options.id, config, createdAt: now }));
  if (!created.ok) throw new Error(`create failed: ${JSON.stringify(created.error)}`);

  /** Appends the events of an accepted command through the store; a rejected or empty command changes nothing. */
  const commit = async (result: CommandResult): Promise<boolean> => {
    if (!result.ok || result.events.length === 0) return false;
    const applied = applyEvents(state, result.events);
    if (!applied.ok) throw new Error(`events of an accepted command do not apply: ${applied.error.code}`);
    const next = applied.state;
    const appended = await store.appendEvents(options.id, state.events.length, result.events, {
      status: isComplete(next) ? 'completed' : 'active',
      phase: getPhase(next),
      updatedAt: now,
    });
    if (!appended.ok || appended.value.eventCount !== next.events.length) {
      throw new Error(`append failed: ${JSON.stringify(appended)}`);
    }
    state = next;
    const other = await options.betweenCommands?.(state.events.length);
    if (other) store = other;
    return true;
  };

  const intervene = async (): Promise<void> => {
    const c = council(now, `council-${1 + Math.floor(rng() * 3)}`);
    const reported = Object.values(state.encounters).filter((encounter) => encounter.games.some((g) => g.result));
    const actions: Array<() => Promise<unknown>> = [
      () => commit(state.paused ? resume(state, {}, c) : pause(state, { reason: 'server down ⚠' }, c)),
      () => commit(recordNoShow(state, { kind: 'missedReadyUp', teamId: pick(rng, state.teams).id }, system(now))),
      () => commit(changeSettings(state, { target: { level: 'base' }, patch: { breakMinutes: 1 } }, c)),
      () => commit(withdrawTeam(state, { teamId: pick(rng, state.teams).id, reason: 'left' }, c)),
      async () => {
        const team = pick(rng, state.teams);
        if (team.players.length === 0) return;
        await commit(substitutePlayer(state, { teamId: team.id, out: team.players[0], in: `sub-${++substitutes}` }, c));
      },
      async () => {
        if (reported.length === 0) return;
        const encounter = pick(rng, reported);
        const game = encounter.games.find((candidate) => candidate.result)!;
        const winner = game.result!.winner === 'A' ? 'B' : 'A';
        await commit(overrideGame(state, { encounterId: encounter.id, gameNumber: game.number, winner }, c));
      },
      async () => {
        const candidates = state.events.filter((event) => REVERTIBLE_EVENT_TYPES.includes(event.type));
        if (candidates.length > 0) await commit(revertEvent(state, { eventId: pick(rng, candidates).id }, c));
      },
    ];
    await pick(rng, actions)();
  };

  await commit(finaliseTeams(state, { teams: makeTeams(options.teams), standby: ['sub-a', 'sub-b'] }, system(now)));
  await commit(freezeLayout(state, system(now)));

  for (let step = 0; !isComplete(state); step++) {
    if (step > 20_000) throw new Error(`no end in sight in phase ${getPhase(state)}`);
    now += MINUTE;
    if (rng() < (options.interventions ?? 0)) {
      await intervene();
      continue;
    }
    if (state.paused) {
      await commit(resume(state, {}, council(now)));
      continue;
    }
    if (await commit(advance(state, system(now)))) continue;
    const open = openEncounters(state);
    if (open.length === 0) throw new Error(`nothing to do in phase ${getPhase(state)}`);
    const encounter = pick(rng, open);
    const gameNumber = nextGameNumber(encounter);
    if (rng() < 0.7) await commit(startGame(state, { encounterId: encounter.id, matchId: `m-${step}` }, system(now)));
    const winner = rng() < 0.5 ? 'A' : 'B';
    const score = rng() < 0.6 ? (winner === 'A' ? { a: 10, b: 3 } : { a: 3, b: 10 }) : undefined;
    const done = await commit(reportGame(state, { encounterId: encounter.id, gameNumber, winner, score }, system(now)));
    if (!done) throw new Error('a result for an open encounter was not accepted');
  }
  return state;
}

// ---------------------------------------------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------------------------------------------

export function runStorageContract(name: string, open: () => Promise<StoreHarness>): void {
  describe(`TournamentStore contract: ${name}`, () => {
    let harness: StoreHarness;
    let store: TournamentStore;

    beforeEach(async () => {
      harness = await open();
      store = harness.store;
    });

    afterEach(async () => {
      await harness.close?.();
    });

    const mustCreate = async (overrides: Partial<NewTournament> = {}) => {
      const result = await store.create(makeTournament(overrides));
      if (!result.ok) throw new Error(`create failed: ${JSON.stringify(result.error)}`);
      return result.value;
    };

    const mustAppend = async (id: string, from: number, count: number, overrides: Partial<AppendCache> = {}) => {
      const events = Array.from({ length: count }, (_, index) => makeEvent(from + index));
      const result = await store.appendEvents(id, from, events, cache(overrides));
      if (!result.ok) throw new Error(`append failed: ${JSON.stringify(result.error)}`);
      return events;
    };

    describe('create and load', () => {
      it('returns the record with its defaults and loads it back with an empty log', async () => {
        const input = makeTournament({ kind: 'weekly', number: 12 });
        const expected = {
          ...copyOf(input),
          metaVersion: 0,
          status: 'active',
          phase: 'registration',
          eventCount: 0,
          updatedAt: T0,
        };
        expect(await store.create(input)).toEqual({ ok: true, value: expected });
        expect(await store.load('t1')).toEqual({ record: expected, events: [] });
      });

      it('keeps status and phase when they are given, and has no number unless one was given', async () => {
        const record = await mustCreate({ status: 'completed', phase: 'imported' });
        expect(record).toMatchObject({ status: 'completed', phase: 'imported' });
        expect('number' in record).toBe(false);
        const loaded = await store.load('t1');
        expect(loaded!.record).toEqual(record);
        expect('number' in loaded!.record).toBe(false);
      });

      it('answers null for a tournament that does not exist', async () => {
        await mustCreate();
        expect(await store.load('nope')).toBeNull();
        expect(await store.load('')).toBeNull();
        expect(await store.load('T1')).toBeNull();
      });

      it('gives awkward JSON back exactly: empties, nulls, nesting, unicode, odd keys, date look-alikes', async () => {
        const config = {
          id: 't1',
          name: 'N',
          seed: 1,
          settings: { base: { extra: AWKWARD_JSON } },
        } as TournamentConfig;
        const meta = { v: 2, payload: AWKWARD_JSON, list: [AWKWARD_JSON, [], {}] };
        const name = 'Größe 🏆 "Final" \u0000 <b>';
        const created = await store.create(makeTournament({ config, meta, name, slug: 'wöchentlich-🦆' }));
        expect(created.ok).toBe(true);
        const events = [makeEvent(0, { note: AWKWARD_JSON.unicode, payload: AWKWARD_JSON }), makeEvent(1, { a: [] })];
        expect((await store.appendEvents('t1', 0, events, cache())).ok).toBe(true);
        expect((await store.updateMeta('t1', 0, { ...meta, again: AWKWARD_JSON })).ok).toBe(true);

        const loaded = (await (await harness.restart()).load('t1'))!;
        expect(loaded.record.config).toStrictEqual(copyOf(config));
        expect(loaded.record.meta).toStrictEqual(copyOf({ ...meta, again: AWKWARD_JSON }));
        expect(loaded.record.name).toBe(name);
        expect(loaded.record.slug).toBe('wöchentlich-🦆');
        expect(loaded.events).toStrictEqual(copyOf(events));
        // Byte for byte, apart from the order of keys, which JSON does not define.
        const sorted = (value: unknown): unknown =>
          value === null || typeof value !== 'object'
            ? value
            : Array.isArray(value)
              ? value.map(sorted)
              : Object.entries(value)
                  .sort(([a], [b]) => (a < b ? -1 : 1))
                  .map(([key, item]) => [key, sorted(item)]);
        expect(JSON.stringify(sorted(loaded.events))).toBe(JSON.stringify(sorted(events)));
        expect(JSON.stringify(sorted(loaded.record.config))).toBe(JSON.stringify(sorted(config)));
        // Times stay numbers, date-like strings stay strings.
        expect(typeof loaded.record.createdAt).toBe('number');
        expect(typeof loaded.record.updatedAt).toBe('number');
        const payload = loaded.record.meta.payload as typeof AWKWARD_JSON;
        expect(typeof payload.dateLikeString).toBe('string');
        expect(typeof payload.dateLikeNumber).toBe('number');
        expect(typeof payload.objectIdLike).toBe('string');
        expect(typeof payload._id).toBe('string');
      });

      it('leaves out properties that are undefined, like JSON does, and returns plain objects only', async () => {
        const meta = { v: 1, gone: undefined, kept: null, inner: { gone: undefined, list: [{ gone: undefined }] } };
        await mustCreate({ meta });
        const event = makeEvent(0, { reason: undefined, score: undefined });
        expect((await store.appendEvents('t1', 0, [event], cache())).ok).toBe(true);
        const loaded = (await store.load('t1'))!;
        expect(loaded.record.meta).toStrictEqual({ v: 1, kept: null, inner: { list: [{}] } });
        expect('reason' in loaded.events[0]).toBe(false);
        expect(loaded.events[0]).toStrictEqual(copyOf(event));

        const assertPlain = (value: unknown, path: string): void => {
          if (value === null || typeof value !== 'object') return;
          if (!Array.isArray(value)) {
            const proto = Object.getPrototypeOf(value);
            if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new Error(`not a plain object: ${path}`);
          }
          for (const [key, item] of Object.entries(value)) assertPlain(item, `${path}.${key}`);
        };
        assertPlain(loaded, 'loaded');
        assertPlain(await store.listActive(), 'listActive');
        // No database fields leak into the record.
        expect(Object.keys(loaded.record).sort()).toEqual(
          [
            'config',
            'createdAt',
            'eventCount',
            'gamemodeId',
            'id',
            'kind',
            'meta',
            'metaVersion',
            'name',
            'phase',
            'slug',
            'status',
            'updatedAt',
          ].sort(),
        );
      });

      it('rejects data that is not JSON instead of storing something else', async () => {
        const bad: unknown[] = [new Date(T0), new Map(), NaN, Infinity, () => 1, BigInt(1), [undefined]];
        for (const value of bad) {
          await expect(store.create(makeTournament({ meta: { v: 1, value } }))).rejects.toThrow();
        }
        expect(await store.load('t1')).toBeNull();

        await mustCreate();
        for (const value of bad) {
          await expect(store.updateMeta('t1', 0, { v: 1, value })).rejects.toThrow();
          await expect(store.appendEvents('t1', 0, [makeEvent(0), makeEvent(1, { value })], cache())).rejects.toThrow();
        }
        await expect(store.appendEvents('t1', 0, [{ at: 1 } as unknown as TournamentEvent], cache())).rejects.toThrow();
        const loaded = (await store.load('t1'))!;
        expect(loaded.events).toEqual([]);
        expect(loaded.record).toMatchObject({ metaVersion: 0, eventCount: 0, phase: 'registration' });
      });
    });

    describe('uniqueness', () => {
      it('rejects a second tournament with the same id and leaves the first alone', async () => {
        const first = await mustCreate({ name: 'first' });
        const second = await store.create(makeTournament({ name: 'second', slug: 'other' }));
        expect(second).toEqual({ ok: false, error: { code: 'duplicate', field: 'id', value: 't1' } });
        expect((await store.load('t1'))!.record).toEqual(first);
      });

      it('rejects an active slug, also across gamemodes, and stores nothing', async () => {
        await mustCreate({ id: 'a', slug: 'weekly-1' });
        const clash = await store.create(makeTournament({ id: 'b', slug: 'weekly-1', gamemodeId: 'other' }));
        expect(clash).toEqual({ ok: false, error: { code: 'duplicate', field: 'slug', value: 'weekly-1' } });
        expect(await store.load('b')).toBeNull();
        expect((await store.listActive()).map((record) => record.id)).toEqual(['a']);
      });

      it('frees the slug when the tournament is completed or cancelled', async () => {
        await mustCreate({ id: 'a', slug: 'weekly' });
        await mustAppend('a', 0, 1, { status: 'completed', phase: 'completed' });
        await mustCreate({ id: 'b', slug: 'weekly', createdAt: T0 + 1 });
        expect((await store.appendEvents('b', 0, [], cache({ status: 'cancelled' }))).ok).toBe(true);
        await mustCreate({ id: 'c', slug: 'weekly', createdAt: T0 + 2 });
        // A finished tournament can be stored under a slug that is in use.
        await mustCreate({ id: 'd', slug: 'weekly', status: 'completed', createdAt: T0 + 3 });

        expect((await store.listActive()).map((record) => record.id)).toEqual(['c']);
        expect((await store.findBySlug('weekly'))!.id).toBe('c');
        expect((await store.listRecent('gctf', 10)).map((record) => record.id)).toEqual(['d', 'c', 'b', 'a']);
      });

      it('refuses to reactivate a tournament whose slug has been taken meanwhile', async () => {
        await mustCreate({ id: 'a', slug: 'weekly' });
        await mustAppend('a', 0, 2, { status: 'completed', phase: 'completed' });
        await mustCreate({ id: 'b', slug: 'weekly' });

        const reopened = await store.appendEvents('a', 2, [makeEvent(2)], cache({ status: 'active' }));
        expect(reopened).toEqual({ ok: false, error: { code: 'duplicate', field: 'slug', value: 'weekly' } });
        const loaded = (await store.load('a'))!;
        expect(loaded.events).toHaveLength(2);
        expect(loaded.record).toMatchObject({ status: 'completed', eventCount: 2 });

        // Once the other one is over, it works.
        expect((await store.appendEvents('b', 0, [], cache({ status: 'cancelled' }))).ok).toBe(true);
        expect((await store.appendEvents('a', 2, [makeEvent(2)], cache({ status: 'active' }))).ok).toBe(true);
      });

      it('rejects a weekly number that the gamemode already has, whatever the status', async () => {
        await mustCreate({ id: 'a', kind: 'weekly', number: 3, status: 'completed' });
        const clash = await store.create(makeTournament({ id: 'b', kind: 'weekly', number: 3 }));
        expect(clash).toEqual({ ok: false, error: { code: 'duplicate', field: 'number', value: 3 } });
        expect(await store.load('b')).toBeNull();
        // Another gamemode has its own numbers; tournaments without a number never clash.
        await mustCreate({ id: 'c', kind: 'weekly', number: 3, gamemodeId: 'other' });
        await mustCreate({ id: 'd' });
        await mustCreate({ id: 'e' });
      });

      it('lets exactly one of several concurrent creates with the same id or slug win', async () => {
        const sameId = await Promise.all(
          Array.from({ length: 6 }, (_, index) => store.create(makeTournament({ id: 'x', slug: `s${index}` }))),
        );
        expect(sameId.filter((result) => result.ok)).toHaveLength(1);
        for (const result of sameId) {
          if (!result.ok) expect(result.error).toEqual({ code: 'duplicate', field: 'id', value: 'x' });
        }

        const sameSlug = await Promise.all(
          Array.from({ length: 6 }, (_, index) => store.create(makeTournament({ id: `y${index}`, slug: 'shared' }))),
        );
        expect(sameSlug.filter((result) => result.ok)).toHaveLength(1);
        for (const result of sameSlug) {
          if (!result.ok) expect(result.error).toEqual({ code: 'duplicate', field: 'slug', value: 'shared' });
        }
        expect(await store.listActive()).toHaveLength(2);
      });
    });

    describe('appendEvents', () => {
      it('appends batches in order and updates count, status, phase and updatedAt with them', async () => {
        const created = await mustCreate();
        const first = await mustAppend('t1', 0, 3, { phase: 'seeded', updatedAt: T0 + 5 });
        const second = await mustAppend('t1', 3, 1, { phase: 'rounds', updatedAt: T0 + 6 });
        const third = [makeEvent(4), makeEvent(5), makeEvent(6), makeEvent(7)];
        const result = await store.appendEvents(
          't1',
          4,
          third,
          cache({ status: 'completed', phase: 'completed', updatedAt: T0 + 7 }),
        );
        expect(result).toEqual({ ok: true, value: { eventCount: 8 } });

        const loaded = (await store.load('t1'))!;
        expect(loaded.events).toEqual([...first, ...second, ...third]);
        expect(loaded.events.map((event) => event.id)).toEqual(['e0', 'e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7']);
        expect(loaded.record).toEqual({
          ...created,
          status: 'completed',
          phase: 'completed',
          eventCount: 8,
          updatedAt: T0 + 7,
        });
      });

      it('keeps the order of a large log', async () => {
        await mustCreate();
        let length = 0;
        for (const size of [1, 250, 2, 400, 1]) {
          await mustAppend('t1', length, size);
          length += size;
        }
        const loaded = (await store.load('t1'))!;
        expect(loaded.record.eventCount).toBe(654);
        expect(loaded.events.map((event) => event.id)).toEqual(Array.from({ length: 654 }, (_, index) => `e${index}`));
      });

      it('answers a conflict for a stale or a too high expectedLength and changes nothing', async () => {
        await mustCreate();
        const events = await mustAppend('t1', 0, 3, { phase: 'seeded', updatedAt: T0 + 5 });
        const before = await store.load('t1');

        for (const expected of [0, 2, 4, 99]) {
          const result = await store.appendEvents(
            't1',
            expected,
            [makeEvent(50 + expected)],
            cache({ status: 'cancelled', phase: 'x', updatedAt: T0 + 99 }),
          );
          expect(result).toEqual({ ok: false, error: { code: 'conflict', what: 'events', expected, actual: 3 } });
        }
        // The usual race: the command was computed against an old state, so it also reuses an id.
        expect(await store.appendEvents('t1', 2, [makeEvent(2)], cache())).toEqual({
          ok: false,
          error: { code: 'conflict', what: 'events', expected: 2, actual: 3 },
        });
        expect(await store.load('t1')).toEqual(before);
        expect(before!.events).toEqual(events);
      });

      it('lets exactly one of two concurrent appends with the same expectedLength win', async () => {
        await mustCreate();
        await mustAppend('t1', 0, 2);
        const a = [makeEvent(2, { note: 'from a' }), makeEvent(3, { note: 'from a' })];
        const b = [makeEvent(2, { note: 'from b' })];
        const [resultA, resultB] = await Promise.all([
          store.appendEvents('t1', 2, a, cache({ phase: 'a' })),
          store.appendEvents('t1', 2, b, cache({ phase: 'b' })),
        ]);
        expect([resultA.ok, resultB.ok].sort()).toEqual([false, true]);
        const [winner, loser, phase] = resultA.ok ? [a, resultB, 'a'] : [b, resultA, 'b'];
        expect(loser).toEqual({
          ok: false,
          error: { code: 'conflict', what: 'events', expected: 2, actual: 2 + winner.length },
        });
        const loaded = (await store.load('t1'))!;
        expect(loaded.events.slice(2)).toEqual(winner);
        expect(loaded.record).toMatchObject({ eventCount: 2 + winner.length, phase });

        // The loser reloads and retries against the new length.
        const retry = await store.appendEvents('t1', loaded.events.length, [makeEvent(loaded.events.length)], cache());
        expect(retry.ok).toBe(true);
      });

      it('never interleaves or loses events when many writers race for many rounds', async () => {
        await mustCreate();
        const writers = 8;
        let wins = 0;
        for (let round = 0; round < 10; round++) {
          const length = (await store.load('t1'))!.events.length;
          const results = await Promise.all(
            Array.from({ length: writers }, (_, writer) =>
              store.appendEvents(
                't1',
                length,
                Array.from({ length: 1 + (writer % 3) }, (__, index) =>
                  makeEvent(length + index, { writer, round, index }),
                ),
                cache({ phase: `w${writer}` }),
              ),
            ),
          );
          expect(results.filter((result) => result.ok)).toHaveLength(1);
          wins++;
        }
        const loaded = (await store.load('t1'))!;
        expect(loaded.record.eventCount).toBe(loaded.events.length);
        expect(loaded.events.map((event) => event.id)).toEqual(loaded.events.map((_, index) => `e${index}`));
        // Every batch is there as a whole, from one writer.
        const batches = new Map<number, Array<Record<string, number>>>();
        for (const event of loaded.events as unknown as Array<Record<string, number>>) {
          batches.set(event.round, [...(batches.get(event.round) ?? []), event]);
        }
        expect(batches.size).toBe(wins);
        for (const batch of batches.values()) {
          expect(new Set(batch.map((event) => event.writer)).size).toBe(1);
          expect(batch).toHaveLength(1 + (batch[0].writer % 3));
          expect(batch.map((event) => event.index)).toEqual(batch.map((_, index) => index));
        }
      });

      it('rejects an event id that is already in the log', async () => {
        await mustCreate();
        await mustAppend('t1', 0, 3);
        const before = await store.load('t1');
        for (const known of [0, 1, 2]) {
          const result = await store.appendEvents(
            't1',
            3,
            [makeEvent(known, { note: 'again' })],
            cache({ phase: 'x' }),
          );
          expect(result).toEqual({ ok: false, error: { code: 'duplicate', field: 'eventId', value: `e${known}` } });
        }
        expect(await store.load('t1')).toEqual(before);
      });

      it('stores all events of a batch or none: one bad event rejects the whole batch', async () => {
        await mustCreate();
        await mustAppend('t1', 0, 2, { phase: 'seeded', updatedAt: T0 + 5 });
        const before = await store.load('t1');

        // The last event of the batch repeats an id from the log.
        const againstLog = await store.appendEvents(
          't1',
          2,
          [makeEvent(2), makeEvent(3), makeEvent(4), makeEvent(1)],
          cache({ status: 'completed', phase: 'completed', updatedAt: T0 + 50 }),
        );
        expect(againstLog).toEqual({ ok: false, error: { code: 'duplicate', field: 'eventId', value: 'e1' } });
        expect(await store.load('t1')).toEqual(before);

        // An id twice within the batch.
        const withinBatch = await store.appendEvents(
          't1',
          2,
          [makeEvent(2), makeEvent(3), makeEvent(2)],
          cache({ phase: 'x' }),
        );
        expect(withinBatch).toEqual({ ok: false, error: { code: 'duplicate', field: 'eventId', value: 'e2' } });
        expect(await store.load('t1')).toEqual(before);
        expect(await (await harness.restart()).load('t1')).toEqual(before);

        // And the good part of those batches can still be appended afterwards.
        expect((await store.appendEvents('t1', 2, [makeEvent(2), makeEvent(3)], cache())).ok).toBe(true);
      });

      it('answers notFound for a tournament that does not exist, and creates nothing', async () => {
        const result = await store.appendEvents('ghost', 0, [makeEvent(0)], cache());
        expect(result).toEqual({ ok: false, error: { code: 'notFound', id: 'ghost' } });
        expect(await store.load('ghost')).toBeNull();
        expect(await store.listActive()).toEqual([]);
      });

      it('writes only the cache for an empty batch, under the same length check', async () => {
        const created = await mustCreate();
        const events = await mustAppend('t1', 0, 2);
        const stale = await store.appendEvents('t1', 1, [], cache({ status: 'cancelled' }));
        expect(stale).toEqual({ ok: false, error: { code: 'conflict', what: 'events', expected: 1, actual: 2 } });

        const cancelled = await store.appendEvents(
          't1',
          2,
          [],
          cache({ status: 'cancelled', phase: 'cancelled', updatedAt: T0 + 9 }),
        );
        expect(cancelled).toEqual({ ok: true, value: { eventCount: 2 } });
        expect(await store.load('t1')).toEqual({
          record: { ...created, status: 'cancelled', phase: 'cancelled', eventCount: 2, updatedAt: T0 + 9 },
          events,
        });
      });

      it('keeps the logs of different tournaments apart', async () => {
        await mustCreate({ id: 'a' });
        await mustCreate({ id: 'b' });
        const a = await mustAppend('a', 0, 3);
        const b = [makeEvent(0, { note: 'b' })];
        expect((await store.appendEvents('b', 0, b, cache())).ok).toBe(true);
        expect((await store.load('a'))!.events).toEqual(a);
        expect((await store.load('b'))!.events).toEqual(b);
      });
    });

    describe('updateMeta', () => {
      it('replaces the meta object as a whole and counts the version up', async () => {
        const created = await mustCreate();
        const first = await store.updateMeta('t1', 0, { v: 1, poll: { options: ['a', 'b'], votes: {} } }, T0 + 3);
        expect(first).toEqual({ ok: true, value: { metaVersion: 1 } });
        const second = await store.updateMeta('t1', 1, { v: 2 });
        expect(second).toEqual({ ok: true, value: { metaVersion: 2 } });
        // The old keys are gone: a replacement, not a merge. Without a time, updatedAt stays.
        expect((await store.load('t1'))!.record).toEqual({
          ...created,
          meta: { v: 2 },
          metaVersion: 2,
          updatedAt: T0 + 3,
        });
        expect((await store.updateMeta('t1', 2, {})).ok).toBe(true);
        expect((await store.load('t1'))!.record.meta).toStrictEqual({});
      });

      it('answers a conflict for a stale version and notFound for an unknown tournament', async () => {
        await mustCreate();
        expect((await store.updateMeta('t1', 0, { v: 1, step: 1 })).ok).toBe(true);
        for (const expected of [0, 2, 7]) {
          expect(await store.updateMeta('t1', expected, { v: 1, step: 'lost' }, T0 + 77)).toEqual({
            ok: false,
            error: { code: 'conflict', what: 'meta', expected, actual: 1 },
          });
        }
        expect((await store.load('t1'))!.record).toMatchObject({
          meta: { v: 1, step: 1 },
          metaVersion: 1,
          updatedAt: T0,
        });
        expect(await store.updateMeta('ghost', 0, { v: 1 })).toEqual({
          ok: false,
          error: { code: 'notFound', id: 'ghost' },
        });
        expect(await store.load('ghost')).toBeNull();
      });

      it('lets exactly one of several concurrent updates with the same version win', async () => {
        await mustCreate();
        const results = await Promise.all(
          Array.from({ length: 6 }, (_, writer) => store.updateMeta('t1', 0, { v: 1, writer })),
        );
        const winners = results.flatMap((result, writer) => (result.ok ? [writer] : []));
        expect(winners).toHaveLength(1);
        for (const result of results) {
          if (!result.ok) expect(result.error).toEqual({ code: 'conflict', what: 'meta', expected: 0, actual: 1 });
        }
        expect((await store.load('t1'))!.record).toMatchObject({ meta: { v: 1, writer: winners[0] }, metaVersion: 1 });
      });

      it('is independent of the log: appends keep meta and its version, meta updates keep the log', async () => {
        await mustCreate();
        const events = await mustAppend('t1', 0, 2);
        expect((await store.updateMeta('t1', 0, { v: 1, a: 1 })).ok).toBe(true);
        await mustAppend('t1', 2, 1, { phase: 'final' });
        const [append, meta] = await Promise.all([
          store.appendEvents('t1', 3, [makeEvent(3)], cache({ phase: 'completed', status: 'completed' })),
          store.updateMeta('t1', 1, { v: 1, a: 2 }),
        ]);
        expect(append.ok).toBe(true);
        expect(meta.ok).toBe(true);
        const loaded = (await store.load('t1'))!;
        expect(loaded.events.slice(0, 2)).toEqual(events);
        expect(loaded.record).toMatchObject({
          meta: { v: 1, a: 2 },
          metaVersion: 2,
          eventCount: 4,
          phase: 'completed',
          status: 'completed',
        });
      });
    });

    describe('lists', () => {
      it('lists active tournaments oldest first, by gamemode on request, and follows status changes', async () => {
        expect(await store.listActive()).toEqual([]);
        expect(await store.findActiveByGamemode('gctf')).toBeNull();
        const b = await mustCreate({ id: 'b', gamemodeId: 'gctf', createdAt: T0 + 2 });
        const a = await mustCreate({ id: 'a', gamemodeId: 'gctf', createdAt: T0 + 1 });
        const c = await mustCreate({ id: 'c', gamemodeId: 'ictf', createdAt: T0 + 1 });
        await mustCreate({ id: 'd', gamemodeId: 'ictf', createdAt: T0, status: 'completed' });
        await mustCreate({ id: 'e', gamemodeId: 'gctf', createdAt: T0, status: 'cancelled' });

        expect(await store.listActive()).toEqual([a, c, b]);
        expect(await store.listActive({})).toEqual([a, c, b]);
        expect(await store.listActive({ gamemodeId: 'gctf' })).toEqual([a, b]);
        expect(await store.listActive({ gamemodeId: 'ictf' })).toEqual([c]);
        expect(await store.listActive({ gamemodeId: 'none' })).toEqual([]);
        expect(await store.findActiveByGamemode('gctf')).toEqual(b);
        expect(await store.findActiveByGamemode('ictf')).toEqual(c);
        expect(await store.findActiveByGamemode('none')).toBeNull();

        await mustAppend('b', 0, 2, { status: 'active', phase: 'rounds' });
        expect((await store.listActive({ gamemodeId: 'gctf' })).map((r) => [r.id, r.phase, r.eventCount])).toEqual([
          ['a', 'registration', 0],
          ['b', 'rounds', 2],
        ]);
        await mustAppend('b', 2, 1, { status: 'completed', phase: 'completed' });
        expect((await store.listActive()).map((record) => record.id)).toEqual(['a', 'c']);
        expect(await store.findActiveByGamemode('gctf')).toEqual(a);
        expect((await store.appendEvents('a', 0, [], cache({ status: 'cancelled' }))).ok).toBe(true);
        expect(await store.findActiveByGamemode('gctf')).toBeNull();
        expect((await store.listActive()).map((record) => record.id)).toEqual(['c']);
        // Lists carry records, never logs.
        for (const record of await store.listRecent('gctf', 10)) expect('events' in record).toBe(false);
      });

      it('lists the recent tournaments of a gamemode newest first, in any status, up to the limit', async () => {
        for (let index = 0; index < 5; index++) {
          await mustCreate({
            id: `t${index}`,
            createdAt: T0 + index * MINUTE,
            status: index % 2 === 0 ? 'completed' : 'cancelled',
          });
        }
        await mustCreate({ id: 'same-time-a', createdAt: T0 + 4 * MINUTE });
        await mustCreate({ id: 'other', gamemodeId: 'ictf', createdAt: T0 + 9 * MINUTE });

        const ids = async (limit: number) => (await store.listRecent('gctf', limit)).map((record) => record.id);
        expect(await ids(10)).toEqual(['t4', 'same-time-a', 't3', 't2', 't1', 't0']);
        expect(await ids(3)).toEqual(['t4', 'same-time-a', 't3']);
        expect(await ids(1)).toEqual(['t4']);
        expect(await ids(0)).toEqual([]);
        expect(await store.listRecent('none', 5)).toEqual([]);
        expect((await store.listRecent('ictf', 5)).map((record) => record.id)).toEqual(['other']);
      });

      it('finds by slug: the active tournament first, otherwise the newest finished one', async () => {
        expect(await store.findBySlug('weekly')).toBeNull();
        const old = await mustCreate({ id: 'old', slug: 'weekly', status: 'completed', createdAt: T0 });
        expect(await store.findBySlug('weekly')).toEqual(old);
        const newer = await mustCreate({ id: 'newer', slug: 'weekly', status: 'cancelled', createdAt: T0 + 5 });
        expect(await store.findBySlug('weekly')).toEqual(newer);
        const active = await mustCreate({ id: 'active', slug: 'weekly', createdAt: T0 + 1 });
        expect(await store.findBySlug('weekly')).toEqual(active);
        expect(await store.findBySlug('Weekly')).toBeNull();
        expect(await store.findBySlug('week')).toBeNull();
      });
    });

    describe('weekly counter', () => {
      it('counts from 1 per gamemode and only advances when a number is consumed', async () => {
        expect(await store.nextWeeklyNumber('gctf', { consume: false })).toBe(1);
        expect(await store.nextWeeklyNumber('gctf', { consume: false })).toBe(1);
        expect(await store.nextWeeklyNumber('gctf', { consume: true })).toBe(1);
        expect(await store.nextWeeklyNumber('gctf', { consume: false })).toBe(2);
        expect(await store.nextWeeklyNumber('gctf', { consume: true })).toBe(2);
        expect(await store.nextWeeklyNumber('gctf', { consume: true })).toBe(3);
        expect(await store.nextWeeklyNumber('ictf', { consume: true })).toBe(1);
        expect(await store.nextWeeklyNumber('gctf', { consume: false })).toBe(4);
        // Creating tournaments does not move it.
        await mustCreate({ kind: 'weekly', number: 3 });
        expect(await store.nextWeeklyNumber('gctf', { consume: false })).toBe(4);
        // Odd names are just names.
        expect(await store.nextWeeklyNumber('weekly:gctf', { consume: true })).toBe(1);
        expect(await store.nextWeeklyNumber('a.b $c', { consume: true })).toBe(1);
        expect(await store.nextWeeklyNumber('a.b $c', { consume: true })).toBe(2);
      });

      it('hands every number out once to concurrent callers, also on first use', async () => {
        const first = await Promise.all(
          Array.from({ length: 20 }, () => store.nextWeeklyNumber('gctf', { consume: true })),
        );
        expect([...first].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
        const other = await harness.restart();
        const mixed = await Promise.all(
          Array.from({ length: 20 }, (_, index) =>
            (index % 2 === 0 ? store : other).nextWeeklyNumber('gctf', { consume: true }),
          ),
        );
        expect([...mixed].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, index) => index + 21));
        expect(await other.nextWeeklyNumber('gctf', { consume: false })).toBe(41);
      });
    });

    describe('gamemode data', () => {
      it('is null at first, then replaced as a whole under its version', async () => {
        expect(await store.loadGamemodeData('gctf')).toBeNull();
        expect(await store.saveGamemodeData('gctf', 1, { v: 1 })).toEqual({
          ok: false,
          error: { code: 'conflict', what: 'gamemode', expected: 1, actual: 0 },
        });
        expect(await store.saveGamemodeData('gctf', 0, { v: 1, a: 1 })).toEqual({ ok: true, value: { version: 1 } });
        expect(await store.saveGamemodeData('gctf', 1, { v: 1, b: 2 })).toEqual({ ok: true, value: { version: 2 } });
        for (const stale of [0, 1, 3]) {
          expect(await store.saveGamemodeData('gctf', stale, { v: 1 })).toEqual({
            ok: false,
            error: { code: 'conflict', what: 'gamemode', expected: stale, actual: 2 },
          });
        }
        expect(await store.loadGamemodeData('gctf')).toEqual({ data: { v: 1, b: 2 }, version: 2 });
        expect(await store.loadGamemodeData('ictf')).toBeNull();
        expect(await (await harness.restart()).loadGamemodeData('gctf')).toEqual({
          data: { v: 1, b: 2 },
          version: 2,
        });
        expect(await store.nextWeeklyNumber('gctf', { consume: false })).toBe(1);
      });

      it('lets exactly one of several concurrent saves through, also the first ones', async () => {
        for (const expected of [0, 1]) {
          const results = await Promise.all(
            Array.from({ length: 10 }, (_, index) => store.saveGamemodeData('gctf', expected, { index })),
          );
          expect(results.filter((result) => result.ok)).toHaveLength(1);
          const winner = results.findIndex((result) => result.ok);
          expect(await store.loadGamemodeData('gctf')).toEqual({ data: { index: winner }, version: expected + 1 });
        }
      });

      it('keeps any JSON as it is, takes nothing else, and shares nothing with the caller', async () => {
        const input = copyOf(AWKWARD_JSON) as Record<string, unknown>;
        const saving = store.saveGamemodeData('gctf', 0, input);
        input.v = 'changed';
        await saving;
        const loaded = (await store.loadGamemodeData('gctf'))!;
        expect(loaded.data).toEqual(AWKWARD_JSON);
        loaded.data.v = 'changed';
        expect((await store.loadGamemodeData('gctf'))!.data).toEqual(AWKWARD_JSON);
        await expect(store.saveGamemodeData('gctf', 1, { at: new Date(0) })).rejects.toThrow('not plain JSON');
        await expect(store.saveGamemodeData('gctf', 1, [] as never)).rejects.toThrow(TypeError);
        await expect(store.saveGamemodeData('gctf', -1, {})).rejects.toThrow(TypeError);
      });
    });

    describe('isolation', () => {
      it('is not affected by the caller changing what it passed in, even before the call has finished', async () => {
        const input = makeTournament({ meta: { v: 1, list: [1, 2], inner: { a: 1 } } });
        const expected = copyOf(input);
        const creating = store.create(input);
        (input.meta.list as number[]).push(3);
        (input.meta.inner as Record<string, number>).a = 2;
        input.config.name = 'changed';
        (input.config.settings!.base as Record<string, unknown>).bestOf = 99;
        input.name = 'changed';
        await creating;

        const events = [makeEvent(0, { nested: { list: [1] } }), makeEvent(1)];
        const expectedEvents = copyOf(events);
        const appending = store.appendEvents('t1', 0, events, cache());
        (events[0] as unknown as { nested: { list: number[] } }).nested.list.push(2);
        events[1].actor = 'changed';
        events.push(makeEvent(2));
        await appending;

        const meta = { v: 1, deep: { list: ['a'] } };
        const updating = store.updateMeta('t1', 0, meta);
        meta.deep.list.push('b');
        await updating;

        const loaded = (await store.load('t1'))!;
        expect(loaded.record).toMatchObject({
          name: expected.name,
          config: expected.config,
          meta: { v: 1, deep: { list: ['a'] } },
        });
        expect(loaded.events).toEqual(expectedEvents);
      });

      it('is not affected by the caller changing what it got back', async () => {
        const created = await mustCreate({ meta: { v: 1, list: [1], inner: { a: 1 } } });
        await mustAppend('t1', 0, 2);
        const pristine = copyOf((await store.load('t1'))!);

        created.meta.v = 'changed';
        (created.config as unknown as Record<string, unknown>).seed = -1;
        const first = (await store.load('t1'))!;
        first.record.meta.added = true;
        (first.record.meta.list as number[]).push(2);
        first.record.status = 'cancelled';
        first.record.config.name = 'changed';
        first.events[0].actor = 'changed';
        first.events.pop();
        first.events.push(makeEvent(99));
        for (const record of await store.listActive()) (record.meta.inner as Record<string, number>).a = 2;
        for (const record of await store.listRecent('gctf', 5)) record.config.seed = 123;
        (await store.findBySlug('slug-t1'))!.meta.v = 'x';
        (await store.findActiveByGamemode('gctf'))!.meta.v = 'y';

        expect(await store.load('t1')).toEqual(pristine);
        expect(await store.listActive()).toEqual([pristine.record]);
        // Two loads never share anything either.
        const [one, two] = await Promise.all([store.load('t1'), store.load('t1')]);
        expect(one!.events[0]).not.toBe(two!.events[0]);
        expect(one!.record.meta).not.toBe(two!.record.meta);
      });
    });

    describe('restart', () => {
      it('finds everything again: records, logs, meta versions, statuses and the counter', async () => {
        await mustCreate({ id: 'a', kind: 'weekly', number: 1, createdAt: T0 });
        await mustCreate({ id: 'b', gamemodeId: 'ictf', createdAt: T0 + 1 });
        await mustCreate({ id: 'c', createdAt: T0 + 2 });
        await mustAppend('a', 0, 5, { phase: 'rounds', updatedAt: T0 + 9 });
        await mustAppend('c', 0, 2, { status: 'completed', phase: 'completed' });
        expect((await store.updateMeta('a', 0, { v: 1, messageIds: ['1', '2'] })).ok).toBe(true);
        expect((await store.updateMeta('a', 1, { v: 1, messageIds: ['1', '2', '3'] })).ok).toBe(true);
        await store.nextWeeklyNumber('gctf', { consume: true });
        await store.nextWeeklyNumber('gctf', { consume: true });

        const before = {
          a: await store.load('a'),
          b: await store.load('b'),
          c: await store.load('c'),
          active: await store.listActive(),
          recent: await store.listRecent('gctf', 10),
        };
        const restarted = await harness.restart();
        expect({
          a: await restarted.load('a'),
          b: await restarted.load('b'),
          c: await restarted.load('c'),
          active: await restarted.listActive(),
          recent: await restarted.listRecent('gctf', 10),
        }).toEqual(before);
        expect(before.a!.record).toMatchObject({ metaVersion: 2, eventCount: 5, phase: 'rounds', number: 1 });
        expect(before.active.map((record) => record.id)).toEqual(['a', 'b']);
        expect(await restarted.nextWeeklyNumber('gctf', { consume: true })).toBe(3);

        // Work goes on where it stopped, and the old rules still hold; the store from before the restart sees it.
        expect((await restarted.appendEvents('a', 4, [makeEvent(5)], cache())).ok).toBe(false);
        expect((await restarted.appendEvents('a', 5, [makeEvent(5)], cache())).ok).toBe(true);
        expect((await restarted.updateMeta('a', 2, { v: 1 })).ok).toBe(true);
        expect((await restarted.create(makeTournament({ id: 'a' }))).ok).toBe(false);
        expect((await restarted.create(makeTournament({ id: 'z', slug: 'slug-b' }))).ok).toBe(false);
        expect((await store.load('a'))!.record).toMatchObject({ eventCount: 6, metaVersion: 3 });
      });
    });

    describe('with the real core', () => {
      it('replays a stored tournament to the very state it had in memory, across restarts', async () => {
        let restarts = 0;
        const state = await playThroughStore(store, {
          id: 'weekly-7',
          teams: 9,
          seed: 20261226,
          settings: { base: { bestOf: 3, extra: { note: 'ünïcödé', empty: {}, list: [] } } },
          interventions: 0.15,
          // The bot is restarted now and then, in the middle of the tournament.
          betweenCommands: async (eventCount) => {
            if (eventCount % 25 !== 0) return;
            restarts++;
            const restarted = await harness.restart();
            const loaded = (await restarted.load('weekly-7'))!;
            expect(loaded.events).toHaveLength(eventCount);
            return restarted;
          },
        });
        expect(restarts).toBeGreaterThan(1);
        expect(isComplete(state)).toBe(true);
        expect(state.events.length).toBeGreaterThan(60);
        // The run exercised more than the happy path.
        const types = new Set(state.events.map((event) => event.type));
        for (const type of ['teamsFinalised', 'layoutFrozen', 'roundPaired', 'gameReported', 'eventReverted']) {
          expect(types).toContain(type);
        }

        const loaded = (await (await harness.restart()).load('weekly-7'))!;
        expect(loaded.record).toMatchObject({
          status: 'completed',
          phase: 'completed',
          eventCount: state.events.length,
        });
        expect(loaded.record.config).toStrictEqual(copyOf(state.config));
        expect(loaded.events).toStrictEqual(copyOf(state.events));
        expect(new Set(loaded.events.map((event) => event.id)).size).toBe(loaded.events.length);

        const replayed = replay(loaded.record.config, loaded.events);
        expect(replayed).toEqual(state);
        expect(JSON.stringify(replayed)).toBe(JSON.stringify(state));
        expect(getStandings(replayed)).toEqual(getStandings(state));
        expect(getFinalRanking(replayed)).toEqual(getFinalRanking(state));
        expect(await store.listActive()).toEqual([]);
        expect((await store.listRecent('gctf', 1))[0].id).toBe('weekly-7');
      });

      it('continues a tournament from nothing but the store after a restart mid-way', async () => {
        // First process: plays the first 30 events, then dies.
        class Died extends Error {}
        await expect(
          playThroughStore(store, {
            id: 'w',
            teams: 6,
            seed: 5,
            betweenCommands: async (count) => {
              if (count >= 30) throw new Died();
            },
          }),
        ).rejects.toBeInstanceOf(Died);

        // Second process: knows only the id.
        const restarted = await harness.restart();
        const loaded = (await restarted.load('w'))!;
        expect(loaded.record.status).toBe('active');
        let state = replay(loaded.record.config, loaded.events);
        expect(state.events.length).toBeGreaterThanOrEqual(30);
        expect(getPhase(state)).toBe(loaded.record.phase);
        const rng = createRng(99);
        let now = T0 + 1000 * MINUTE;
        for (let step = 0; !isComplete(state); step++) {
          if (step > 5000) throw new Error('no end in sight');
          now += MINUTE;
          let result = advance(state, system(now));
          if (!result.ok || result.events.length === 0) {
            const encounter = openEncounters(state)[0];
            result = reportGame(
              state,
              { encounterId: encounter.id, gameNumber: nextGameNumber(encounter), winner: rng() < 0.5 ? 'A' : 'B' },
              system(now),
            );
          }
          if (!result.ok) throw new Error(result.error.message);
          const applied = applyEvents(state, result.events);
          if (!applied.ok) throw new Error(applied.error.message);
          const appended = await restarted.appendEvents('w', state.events.length, result.events, {
            status: isComplete(applied.state) ? 'completed' : 'active',
            phase: getPhase(applied.state),
            updatedAt: now,
          });
          expect(appended.ok).toBe(true);
          state = applied.state;
        }
        const final = (await (await harness.restart()).load('w'))!;
        expect(final.record).toMatchObject({ status: 'completed', eventCount: state.events.length });
        expect(replay(final.record.config, final.events)).toEqual(state);
      });
    });
  });
}
