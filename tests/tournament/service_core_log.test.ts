/** Reading and extending the event log through the store (src/tournament/service/core_log.ts). */
import {
  advance,
  createTournament,
  finaliseTeams,
  freezeLayout,
  getPhase,
  pause,
  replay,
  TournamentEvent,
  TournamentState,
} from '../../src/tournament';
import { appendToLog, EventBatch, loadLog, TournamentLogGoneError } from '../../src/tournament/service/core_log';
import { AppendCache, TournamentRecord } from '../../src/tournament/storage';
import { InMemoryTournamentStore } from '../../src/tournament/storage/memory';
import { council, makeConfig, makeTeams, system, T0 } from './helpers';

const ID = 'weekly';
const finalise = (state: TournamentState) => finaliseTeams(state, { teams: makeTeams(4), standby: ['sub'] }, system());
const freeze = (state: TournamentState) => freezeLayout(state, system());
const pairNext = (state: TournamentState) => advance(state, system());

/** Idempotent like every real change: decides from the state whether it is still needed. */
const seedTeams = (state: TournamentState): TournamentEvent[] => {
  if (state.teams.length > 0) return [];
  const batch = new EventBatch(state);
  batch.run(finalise);
  return batch.events;
};
const pauseOnce = (state: TournamentState): TournamentEvent[] => {
  if (state.paused) return [];
  const batch = new EventBatch(state);
  batch.run((before) => pause(before, {}, council()));
  return batch.events;
};
const cache = (_record: TournamentRecord, state: TournamentState): AppendCache => ({
  status: 'active',
  phase: getPhase(state),
  updatedAt: T0 + 5,
});

async function storeWithTournament(): Promise<InMemoryTournamentStore> {
  const store = new InMemoryTournamentStore();
  await store.create({
    id: ID,
    gamemodeId: 'ctf',
    name: 'Weekly',
    slug: 'weekly-1',
    kind: 'manual',
    config: makeConfig(),
    meta: {},
    createdAt: T0,
  });
  return store;
}

const typesIn = async (store: InMemoryTournamentStore) => (await store.load(ID))!.events.map((event) => event.type);
const appendsOf = (store: InMemoryTournamentStore) => store.ops.filter((op) => op === 'appendEvents').length;

describe('EventBatch', () => {
  it('shows every command what the ones before it did, and collects their events in order', () => {
    const start = createTournament(makeConfig());
    const batch = new EventBatch(start);

    for (const command of [finalise, freeze, pairNext]) expect(batch.run(command).ok).toBe(true);

    expect(batch.events.map((event) => event.type)).toEqual(['teamsFinalised', 'layoutFrozen', 'roundPaired']);
    expect(batch.events.map((event) => event.id)).toEqual(['e1', 'e2', 'e3']);
    expect(batch.state).toEqual(replay(makeConfig(), batch.events));
    expect(batch.refused).toEqual([]);
    expect(start.events).toEqual([]);
  });

  it('records a refused command, adds nothing for it and goes on with the next', () => {
    const batch = new EventBatch(createTournament(makeConfig()));
    const before = batch.state;

    const refused = batch.run(freeze);

    expect(refused).toMatchObject({ ok: false, error: { code: 'wrongPhase' } });
    expect(batch.refused.map((error) => error.code)).toEqual(['wrongPhase']);
    expect(batch.events).toEqual([]);
    expect(batch.state).toBe(before);

    expect(batch.run(finalise).ok).toBe(true);
    expect(batch.events).toHaveLength(1);
  });

  it('takes a command that has nothing to do as done, not as refused', () => {
    const batch = new EventBatch(createTournament(makeConfig()));
    const before = batch.state;

    expect(batch.run(pairNext)).toEqual({ ok: true, events: [] });

    expect(batch).toMatchObject({ events: [], refused: [] });
    expect(batch.state).toBe(before);
  });

  it('refuses a command whose events do not apply', () => {
    const batch = new EventBatch(createTournament(makeConfig()));
    const { events } = batch.run(finalise) as { events: TournamentEvent[] };

    expect(batch.run(() => ({ ok: true, events }))).toMatchObject({ ok: false, error: { code: 'duplicateEventId' } });

    expect(batch.refused.map((error) => error.code)).toEqual(['duplicateEventId']);
    expect(batch.events).toHaveLength(1);
  });
});

describe('loadLog', () => {
  it('gives the record, the events and the state they replay to', async () => {
    const store = await storeWithTournament();
    await appendToLog(store, ID, seedTeams, cache);

    const loaded = (await loadLog(store, ID))!;

    expect(loaded.record).toMatchObject({ id: ID, eventCount: 1 });
    expect(loaded.events.map((event) => event.type)).toEqual(['teamsFinalised']);
    expect(loaded.state).toEqual(replay(makeConfig(), loaded.events));
    expect(loaded.state.teams).toHaveLength(4);
  });

  it('is null for a tournament that does not exist', async () => {
    await expect(loadLog(new InMemoryTournamentStore(), ID)).resolves.toBeNull();
  });
});

describe('appendToLog', () => {
  let store: InMemoryTournamentStore;

  beforeEach(async () => {
    store = await storeWithTournament();
  });

  it('appends behind the log it read, together with the cached status and phase', async () => {
    await appendToLog(store, ID, seedTeams, cache);
    const append = jest.spyOn(store, 'appendEvents');
    const written: AppendCache = { status: 'completed', phase: 'over', updatedAt: T0 + 9 };
    const cacheOf = jest.fn(() => written);

    const outcome = await appendToLog(store, ID, pauseOnce, cacheOf);

    expect(append).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(ID, 1, outcome.appended, written);
    // The cache is worked out from the state after the append.
    expect(cacheOf).toHaveBeenCalledWith(expect.objectContaining({ id: ID, eventCount: 1 }), outcome.state);
    expect(outcome.state.paused).not.toBeNull();
    expect(outcome.appended.map((event) => event.type)).toEqual(['paused']);

    // What is returned is what a fresh load says.
    const loaded = (await loadLog(store, ID))!;
    expect(loaded.record).toMatchObject({ eventCount: 2, ...written });
    expect(outcome.record).toEqual(loaded.record);
    expect(outcome.state).toEqual(loaded.state);
  });

  it('writes nothing when the change has nothing to add', async () => {
    const cacheOf = jest.fn(cache);

    const outcome = await appendToLog(store, ID, () => [], cacheOf);

    expect(outcome.appended).toEqual([]);
    expect(outcome.record).toEqual((await store.load(ID))!.record);
    expect(outcome.state).toEqual(createTournament(makeConfig()));
    expect(cacheOf).not.toHaveBeenCalled();
    expect(appendsOf(store)).toBe(0);
  });

  it('runs the change again on the fresh state when somebody else appended in between', async () => {
    const gate = store.pause('appendEvents');
    const seen: number[] = [];
    const pending = appendToLog(
      store,
      ID,
      (state) => {
        seen.push(state.events.length);
        return pauseOnce(state);
      },
      cache,
    );
    await gate.reached;
    // A second process over the same data is faster.
    await appendToLog(store.restart(), ID, seedTeams, cache);
    gate.release();

    const outcome = await pending;

    expect(seen).toEqual([0, 1]);
    expect(await typesIn(store)).toEqual(['teamsFinalised', 'paused']);
    expect(outcome.record.eventCount).toBe(2);
    expect(outcome.state.teams).toHaveLength(4);
    expect(outcome.appended).toHaveLength(1);
  });

  it('adds nothing on the retry when the other one already made the same change', async () => {
    const gate = store.pause('appendEvents');
    const pending = appendToLog(store, ID, seedTeams, cache);
    await gate.reached;
    await appendToLog(store.restart(), ID, seedTeams, cache);
    gate.release();

    await expect(pending).resolves.toMatchObject({ appended: [], record: { eventCount: 1 } });
    expect(await typesIn(store)).toEqual(['teamsFinalised']);
  });

  it.each(['load', 'appendEvents'] as const)('rejects when %s fails, and nothing is written', async (op) => {
    const error = store.failNext(op);

    await expect(appendToLog(store, ID, seedTeams, cache)).rejects.toBe(error);

    expect(await typesIn(store)).toEqual([]);
  });

  it('can simply be repeated after a write whose reply was lost', async () => {
    const error = store.failNext('appendEvents', { applied: true });
    await expect(appendToLog(store, ID, seedTeams, cache)).rejects.toBe(error);

    const outcome = await appendToLog(store, ID, seedTeams, cache);

    expect(outcome.appended).toEqual([]);
    expect(outcome.state.teams).toHaveLength(4);
    expect(await typesIn(store)).toEqual(['teamsFinalised']);
  });

  it('rejects, without writing, events that do not apply to the state', async () => {
    const batch = new EventBatch(createTournament(makeConfig()));
    batch.run(finalise);
    const twice = [...batch.events, ...batch.events];

    await expect(appendToLog(store, ID, () => twice, cache)).rejects.toThrow('duplicateEventId');

    expect(appendsOf(store)).toBe(0);
  });

  it('says so when the tournament does not exist, or is gone by the time of the append', async () => {
    await expect(appendToLog(store, 'nobody', seedTeams, cache)).rejects.toBeInstanceOf(TournamentLogGoneError);

    const gate = store.pause('appendEvents');
    const pending = appendToLog(store, ID, seedTeams, cache);
    await gate.reached;
    store.data.tournaments.delete(ID);
    gate.release();
    await expect(pending).rejects.toBeInstanceOf(TournamentLogGoneError);
  });

  it('gives up after six attempts when the log changes every single time', async () => {
    const append = jest
      .spyOn(store, 'appendEvents')
      .mockResolvedValue({ ok: false, error: { code: 'conflict', what: 'events', expected: 0, actual: 1 } });
    const change = jest.fn(seedTeams);

    await expect(appendToLog(store, ID, change, cache)).rejects.toThrow('gave up after 6 attempts');

    expect(change).toHaveBeenCalledTimes(6);
    expect(append).toHaveBeenCalledTimes(6);
  });

  it('does not retry an error that is not a conflict', async () => {
    const append = jest
      .spyOn(store, 'appendEvents')
      .mockResolvedValue({ ok: false, error: { code: 'duplicate', field: 'slug', value: 'weekly-1' } });

    await expect(appendToLog(store, ID, seedTeams, cache)).rejects.toThrow('duplicate');

    expect(append).toHaveBeenCalledTimes(1);
  });
});
