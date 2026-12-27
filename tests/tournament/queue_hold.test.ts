/** Locking and releasing players for the queues by hand: which decision counts, and undoing them in any order. */
import { queueBlockedOf } from '../../src/tournament/service/running';
import { applyEffect, CouncilEffect } from '../../src/tournament/service/effects';
import { newMeta, parseMeta, ServiceMeta, toStoredMeta } from '../../src/tournament/service/meta';
import { HOLD_LEAD_MS, holdOf, keptOutOf } from '../../src/tournament/service/queue_hold';
import { takeBack, withAction } from '../../src/tournament/service/undo';
import { createRng } from '../../src/tournament/rng';
import { advance } from '../../src/tournament/commands';
import { run, started, system } from './helpers';

const RULES = { teamSize: 2, minTeams: 2, maxTeams: 8 };
const running = (): ServiceMeta => ({
  ...newMeta({
    startAt: 0,
    checkinMinutes: 30,
    timezone: 'Europe/Berlin',
    createdBy: 'admin',
    channels: { weeklyChannelId: 'w', councilChannelId: 'c', lfgChannelId: null, matchCategoryId: null } as never,
  }),
  phase: 'running',
});

const decide = (meta: ServiceMeta, kind: 'queueLocked' | 'queueReleased', playerId: string): ServiceMeta => {
  const effect: CouncilEffect = { kind, playerId };
  return withAction(applyEffect(effect, meta, RULES, 1)!, { at: 1, by: 'judge', type: 'effect', effect });
};

const undo = (meta: ServiceMeta, id: string): ServiceMeta => {
  const taken = takeBack(meta, id, RULES, 1);
  if ('refusal' in taken) throw new Error(taken.refusal);
  return withAction(taken.meta, { at: 1, by: 'deputy', type: 'undo', target: id, ...taken.action });
};

const hold = (meta: ServiceMeta, playerId: string) => holdOf(meta.council?.actions ?? [], playerId);

describe('locking and releasing players for the queues', () => {
  it('the newest decision that stands counts, undone in any order; without one the rule does', () => {
    let meta = decide(decide(running(), 'queueLocked', 'a'), 'queueReleased', 'a');
    expect(hold(meta, 'a')).toBe('released');
    meta = undo(meta, 'm1');
    expect(hold(meta, 'a')).toBe('released');
    meta = undo(meta, 'm2');
    expect(hold(meta, 'a')).toBeNull();
    // The undo of the first undo: the lock stands again.
    meta = undo(meta, 'm3');
    expect(hold(meta, 'a')).toBe('locked');
    expect(hold(parseMeta(toStoredMeta(meta)), 'a')).toBe('locked');
  });

  it('is the same as if the decisions that were undone had never been made', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rng = createRng(seed);
      const pick = (count: number) => Math.floor(rng() * count);
      let meta = running();
      for (let step = 0; step < 12; step++) {
        const open = (meta.council?.actions ?? []).filter(({ undoneBy }) => !undoneBy);
        if (open.length > 0 && rng() < 0.5) meta = undo(meta, open[pick(open.length)].id);
        else meta = decide(meta, rng() < 0.5 ? 'queueLocked' : 'queueReleased', ['a', 'b'][pick(2)]);
      }
      for (const player of ['a', 'b']) {
        let fresh = running();
        for (const { type, undoneBy, effect } of meta.council!.actions!) {
          if (type === 'effect' && !undoneBy && effect && 'playerId' in effect) {
            fresh = decide(fresh, effect.kind as 'queueLocked', effect.playerId);
          }
        }
        expect({ seed, hold: hold(meta, player) }).toEqual({ seed, hold: hold(fresh, player) });
      }
    }
  });

  it('is refused when the tournament is over, also the undo', () => {
    const over: ServiceMeta = { ...decide(running(), 'queueLocked', 'a'), phase: 'completed' };
    expect(applyEffect({ kind: 'queueLocked', playerId: 'a' }, over, RULES, 1)).toBeNull();
    expect(takeBack(over, 'm1', RULES, 1)).toMatchObject({ refusal: expect.stringContaining('is over') });
  });

  it('adds to and takes from what the rule says, and only while the tournament is played', () => {
    const state = run(started(4), advance(started(4), system()));
    const [first] = queueBlockedOf(state);
    const meta = decide(decide(running(), 'queueReleased', first), 'queueLocked', 'somebody');
    const due = state.rounds[0].scheduledStart;
    const kept = keptOutOf(state, meta, due - HOLD_LEAD_MS - 1);
    expect(kept.players).not.toContain(first);
    expect(kept.byCouncil).toEqual(['somebody']);
    expect(kept.players).toHaveLength(queueBlockedOf(state).length);
    expect(keptOutOf({ ...state, cancelled: { at: 1 } as never }, meta, due).players).toEqual([]);
    // Released by hand is until their match is due; not while the tournament is paused.
    expect(keptOutOf(state, meta, due - HOLD_LEAD_MS).players).toContain(first);
    expect(keptOutOf({ ...state, paused: { at: 1 } as never }, meta, due).players).not.toContain(first);
  });
});
