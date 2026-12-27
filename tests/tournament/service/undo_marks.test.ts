/**
 * A decision is undone when an undo that stands targets it. All four records of decisions agree on that: those of a
 * tournament (undo.ts), the seats, the access to the council channel, and who may vote.
 */
import { accessActionsOf, withAccess, withoutAccess } from '../../../src/tournament/service/access_record';
import type { CycleData } from '../../../src/tournament/service/cycle_data';
import { ruleActionsOf, withoutRule, withRule } from '../../../src/tournament/service/eligibility';
import type { ServiceMeta } from '../../../src/tournament/service/meta';
import { seatActionsOf, withSeatAction } from '../../../src/tournament/service/seat_record';
import { withAction } from '../../../src/tournament/service/undo';
import { createRng } from '../../../src/tournament/rng';

interface Known {
  id: string;
  type?: string;
  target?: string;
  undoneBy?: unknown;
}
interface Record {
  decide(): void;
  undo(id: string): void;
  actions(): readonly Known[];
}

const now = () => ({ view: null, byRole: false });
const RECORDS: { [name: string]: () => Record } = {
  'the decisions of a tournament': () => {
    let meta = {} as ServiceMeta;
    return {
      decide: () => (meta = withAction(meta, { at: 1, by: 'x', type: 'removed', playerId: 'p' })),
      undo: (target) => (meta = withAction(meta, { at: 1, by: 'x', type: 'undo', target })),
      actions: () => meta.council?.actions ?? [],
    };
  },
  seats: () => {
    let data = {} as CycleData;
    const about = { at: 1, by: 'x', tournamentId: 't', playerId: 'p' };
    return {
      decide: () => (data = withSeatAction(data, { ...about, type: 'out' })),
      undo: (target) => (data = withSeatAction(data, { ...about, type: 'undo', target })),
      actions: () => seatActionsOf(data),
    };
  },
  'access to the council channel': () => {
    let data = {} as CycleData;
    return {
      decide: () => (data = withAccess(data, { type: 'remove', playerId: 'p', by: 'x', at: 1, on: 'o' }, now())),
      undo: (id) => (data = withoutAccess(data, id, { by: 'x', at: 1 }, now) as CycleData),
      actions: () => accessActionsOf(data),
    };
  },
  'who may vote': () => {
    let data = {} as CycleData;
    return {
      decide: () => (data = withRule(data, { at: 1, by: 'x', before: 0, after: 5, on: 'o' })),
      undo: (id) => (data = withoutRule(data, id, 'x', 1, {}) as CycleData),
      actions: () => ruleActionsOf(data),
    };
  },
};

describe.each(Object.keys(RECORDS))('%s', (name) => {
  const isUndone = (record: Record, index: number): boolean => Boolean(record.actions()[index].undoneBy);

  it('a decision with two undos stays undone while one of them stands', () => {
    const record = RECORDS[name]();
    const id = (n: number): string => record.actions()[n - 1].id;
    record.decide();
    record.undo(id(1));
    record.undo(id(2));
    expect(isUndone(record, 0)).toBe(false);
    record.undo(id(1));
    record.undo(id(3));
    // The second and the fourth stand now, and both take the first back.
    expect([0, 1, 2, 3, 4].map((n) => isUndone(record, n))).toEqual([true, false, true, false, false]);
    record.undo(id(2));
    expect(isUndone(record, 0)).toBe(true);
    // And the last one that stands: now the decision applies again.
    record.undo(id(4));
    expect(isUndone(record, 0)).toBe(false);
  });

  it('random undos: undone is what an undo that stands targets, and nothing else', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const rng = createRng(seed);
      const record = RECORDS[name]();
      record.decide();
      for (let step = 0; step < 25; step++) {
        const open = record.actions().filter((action) => !action.undoneBy);
        if (rng() < 0.15) record.decide();
        else record.undo(open[Math.floor(rng() * open.length)].id);
        const actions = record.actions();
        const undone = (id: string): boolean =>
          actions.some((action) => action.type === 'undo' && action.target === id && !undone(action.id));
        expect(actions.map((action) => [action.id, Boolean(action.undoneBy)])).toEqual(
          actions.map((action) => [action.id, undone(action.id)]),
        );
      }
    }
  });
});
