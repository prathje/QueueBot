import { InMemoryTournamentData, InMemoryTournamentStore, NotJsonError, toJson } from '../../src/tournament/storage';
import { T0 } from './helpers';
import { AWKWARD_JSON, makeEvent, makeTournament, runStorageContract } from './storage_contract';

runStorageContract('InMemoryTournamentStore', async () => {
  const store = new InMemoryTournamentStore();
  return { store, restart: async () => store.restart() };
});

const cache = { status: 'active', phase: 'rounds', updatedAt: T0 + 1 } as const;

describe('InMemoryTournamentStore: test controls', () => {
  it('restart() gives a new store over the same data; separate data is separate', async () => {
    const data = new InMemoryTournamentData();
    const store = new InMemoryTournamentStore(data);
    await store.create(makeTournament());
    const restarted = store.restart();
    expect(restarted).not.toBe(store);
    expect(restarted.data).toBe(data);
    expect(await restarted.load('t1')).toEqual(await store.load('t1'));
    expect(await new InMemoryTournamentStore(data).load('t1')).not.toBeNull();
    expect(await new InMemoryTournamentStore().load('t1')).toBeNull();
  });

  it('failNext makes the next call of that operation reject without writing, once', async () => {
    const store = new InMemoryTournamentStore();
    await store.create(makeTournament());
    const error = store.failNext('appendEvents');
    await expect(store.appendEvents('t1', 0, [makeEvent(0)], cache)).rejects.toBe(error);
    expect((await store.load('t1'))!.events).toEqual([]);
    // Other operations were not affected, and the next append works.
    expect((await store.appendEvents('t1', 0, [makeEvent(0)], cache)).ok).toBe(true);

    const custom = new Error('disk full');
    store.failNext('load', { error: custom });
    store.failNext('load');
    await expect(store.load('t1')).rejects.toBe(custom);
    await expect(store.load('t1')).rejects.toThrow('simulated storage failure in load');
    expect((await store.load('t1'))!.events).toHaveLength(1);
  });

  it('failNext with applied: true writes and then rejects, like a lost reply', async () => {
    const store = new InMemoryTournamentStore();
    await store.create(makeTournament());
    store.failNext('appendEvents', { applied: true });
    await expect(store.appendEvents('t1', 0, [makeEvent(0)], cache)).rejects.toThrow('simulated');
    // The caller cannot know; a reload shows the write, and a blind retry is refused as a conflict.
    expect((await store.load('t1'))!.events).toHaveLength(1);
    expect(await store.appendEvents('t1', 0, [makeEvent(0)], cache)).toMatchObject({
      ok: false,
      error: { code: 'conflict', actual: 1 },
    });
    store.failNext('updateMeta', { applied: true });
    await expect(store.updateMeta('t1', 0, { v: 2 })).rejects.toThrow();
    expect((await store.load('t1'))!.record).toMatchObject({ meta: { v: 2 }, metaVersion: 1 });
  });

  it('pause holds an operation until released, so a race can be staged', async () => {
    const store = new InMemoryTournamentStore();
    await store.create(makeTournament());
    const gate = store.pause('appendEvents');
    let settled = false;
    const slow = store.appendEvents('t1', 0, [makeEvent(0, { note: 'slow' })], cache).finally(() => (settled = true));
    await gate.reached;
    // While the first writer hangs, another store object (another handler) gets in first.
    const fast = await store.restart().appendEvents('t1', 0, [makeEvent(0, { note: 'fast' })], cache);
    expect(fast.ok).toBe(true);
    expect(settled).toBe(false);
    gate.release();
    expect(await slow).toEqual({ ok: false, error: { code: 'conflict', what: 'events', expected: 0, actual: 1 } });
    expect((await store.load('t1'))!.events).toEqual([makeEvent(0, { note: 'fast' })]);
    // Released: appends run freely again.
    expect((await store.appendEvents('t1', 1, [makeEvent(1)], cache)).ok).toBe(true);
  });

  it('records the operations in the order they touched the data', async () => {
    const store = new InMemoryTournamentStore();
    await store.create(makeTournament());
    await store.load('t1');
    await store.nextWeeklyNumber('gctf', { consume: true });
    await store.listActive();
    expect(store.ops).toEqual(['create', 'load', 'nextWeeklyNumber', 'listActive']);
  });

  it('holds payloads as JSON text, so stored data cannot alias anything', async () => {
    const data = new InMemoryTournamentData();
    const store = new InMemoryTournamentStore(data);
    await store.create(makeTournament());
    await store.appendEvents('t1', 0, [makeEvent(0)], cache);
    const stored = data.tournaments.get('t1')!;
    expect(typeof stored.record).toBe('string');
    expect(stored.events.every((event) => typeof event === 'string')).toBe(true);
  });
});

describe('toJson', () => {
  it('copies JSON deeply and leaves it equal', () => {
    const copy = toJson(AWKWARD_JSON);
    expect(copy).toStrictEqual(JSON.parse(JSON.stringify(AWKWARD_JSON)));
    expect(copy).not.toBe(AWKWARD_JSON);
    expect(copy.nested).not.toBe(AWKWARD_JSON.nested);
    expect(copy.objectOfEmpties.c).not.toBe(AWKWARD_JSON.objectOfEmpties.c);
  });

  it('normalises like JSON.stringify where that is harmless', () => {
    expect(toJson({ a: undefined, b: { c: undefined }, d: -0 })).toStrictEqual({ b: {}, d: 0 });
    expect(Object.is((toJson({ d: -0 }) as { d: number }).d, 0)).toBe(true);
    expect(toJson(Object.create(null))).toStrictEqual({});
    expect(toJson(structuredClone({ a: [1] }))).toStrictEqual({ a: [1] });
  });

  it('refuses what JSON cannot hold, naming the place', () => {
    class Team {
      id = 1;
    }
    const bad: Array<[unknown, string]> = [
      [{ a: { b: [0, new Date(0)] } }, 'a.b[1]: Date'],
      [{ m: new Map() }, 'm: Map'],
      [{ s: new Set() }, 's: Set'],
      [{ t: new Team() }, 't: Team'],
      [{ n: NaN }, 'n: NaN'],
      [{ n: -Infinity }, 'n: -Infinity'],
      [{ f: () => 1 }, 'f: function'],
      [{ b: BigInt(1) }, 'b: bigint'],
      [{ s: Symbol('x') }, 's: symbol'],
      [[1, undefined], '[1]: undefined in an array'],
      // eslint-disable-next-line no-sparse-arrays
      [{ a: [1, , 3] }, 'a[1]: undefined in an array'],
      [JSON.parse('{"x":{"__proto__":{"polluted":true}}}'), 'x: the key __proto__'],
      [undefined, '(root): undefined'],
    ];
    for (const [value, message] of bad) {
      expect(() => toJson(value)).toThrow(NotJsonError);
      expect(() => toJson(value)).toThrow(message.replace(': Team', ': Object'));
    }
  });
});
