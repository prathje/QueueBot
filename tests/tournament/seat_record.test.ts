/** Who has a seat in the council: which election counts, and what the council decided about it. */
import { createTournament, finaliseTeams, freezeLayout, withdrawPlayer, withdrawTeam } from '../../src/tournament';
import { emptyCycle, type CycleData } from '../../src/tournament/service/cycle_data';
import type { ServiceMeta } from '../../src/tournament/service/meta';
import {
  electionViewOf,
  type ElectionView,
  holdersOf,
  type SeatAction,
  seatActionsOf,
  seatsOf,
  takeSeatBack,
  withElection,
  withSeatAction,
  withSeats,
} from '../../src/tournament/service/seat_record';
import { council, makeConfig, makeTeams, player, run, system } from './helpers';

const election = (at: number, ranking: string[], out: string[] = [], places = 2): ElectionView => ({
  tournamentId: `t${at}`,
  at,
  ranking,
  places,
  out,
  absent: [],
});
let data: CycleData;
const elect = (view: ElectionView): void => void (data = withElection(data, view, 'c', () => true) ?? data);
/** Carried out and posted; returns the id. */
const decide = (action: Pick<SeatAction, 'type' | 'playerId' | 'tournamentId' | 'target'>): string => {
  data = withSeatAction(data, { at: 1, by: 'judge', ...action });
  data.seatActions = seatActionsOf(data).map((known) => ({ ...known, post: { id: 'post' } }));
  return seatActionsOf(data).slice(-1)[0].id;
};
const undo = (id: string): string => {
  const back = takeSeatBack(data, id);
  if ('refusal' in back) throw new Error(back.refusal);
  return decide(back.action);
};
beforeEach(() => void (data = emptyCycle()));

describe('an election that seats nobody because of the council', () => {
  it('leaves the seats of the one before, however often that is changed', () => {
    elect(election(1, ['ann']));
    elect(election(2, ['cat'], ['cat']));
    expect(holdersOf(data)).toEqual(['ann']);
    for (let i = 0; i < 3; i++) {
      elect(election(2, ['cat']));
      expect(holdersOf(data)).toEqual(['cat']);
      elect(election(2, ['cat'], ['cat']));
      expect(holdersOf(data)).toEqual(['ann']);
    }
  });

  it('goes back over several elections, and follows what is decided about each', () => {
    elect(election(1, ['ann']));
    elect(election(2, ['bob']));
    elect(election(3, ['cat']));
    elect(election(3, ['cat'], ['cat']));
    expect(holdersOf(data)).toEqual(['bob']);
    elect(election(2, ['bob'], ['bob']));
    expect(holdersOf(data)).toEqual(['ann']);
    elect(election(4, ['dan']));
    elect(election(4, ['dan'], ['dan']));
    expect(holdersOf(data)).toEqual(['ann']);
    elect(election(3, ['cat']));
    expect(holdersOf(data)).toEqual(['cat']);
  });

  it('a seat that is taken away after the votes were counted does not bring back the council before', () => {
    elect(election(1, ['ann']));
    elect(election(2, ['cat']));
    const out = decide({ type: 'out', playerId: 'cat', tournamentId: 't2' });
    expect(holdersOf(data)).toEqual([]);
    undo(out);
    expect(holdersOf(data)).toEqual(['cat']);
  });

  it('a decision about its seats can be undone also while it seats nobody', () => {
    elect(election(1, ['ann']));
    elect(election(2, ['cat', 'dan'], [], 1));
    const out = decide({ type: 'out', playerId: 'cat', tournamentId: 't2' });
    elect(election(2, ['cat', 'dan'], ['cat', 'dan'], 1));
    expect(holdersOf(data)).toEqual(['ann']);
    undo(out);
    expect(holdersOf(data)).toEqual(['ann']);
    elect(election(2, ['cat', 'dan'], [], 1));
    expect(holdersOf(data)).toEqual(['cat']);
  });

  it('what an administrator took away is not given back by going back and forth', () => {
    elect(election(1, ['ann']));
    data = withSeats(data, () => ({ given: { ann: { state: 'taken', at: 1 } } }));
    elect(election(2, ['cat']));
    expect(seatsOf(data)!.given).toEqual({});
    data = withSeats(data, () => ({ given: { cat: { state: 'taken', at: 2 } } }));
    elect(election(2, ['cat'], ['cat']));
    expect(seatsOf(data)!.given).toMatchObject({ ann: { state: 'taken' }, cat: { state: 'taken' } });
    elect(election(2, ['cat']));
    expect(seatsOf(data)!.given).toEqual({ cat: { state: 'taken', at: 2 } });
  });
});

it('the decisions about the seats that count are never forgotten, old ones are', () => {
  elect(election(1, ['ann', 'bob', 'cat']));
  const first = decide({ type: 'out', playerId: 'ann', tournamentId: 't1' });
  const back = undo(first);
  const again = undo(back);
  for (let i = 0; i < 30; i++) undo(decide({ type: 'out', playerId: 'bob', tournamentId: 't1' }));
  expect(holdersOf(data)).toEqual(['bob', 'cat']);
  // Still the whole chain: the undo of the undo of the undo.
  undo(again);
  expect(holdersOf(data)).toEqual(['ann', 'bob']);

  for (let at = 2; at <= 5; at++) elect(election(at, ['dan', 'eve']));
  for (let i = 0; i < 30; i++) undo(decide({ type: 'out', playerId: 'dan', tournamentId: 't5' }));
  expect(seatActionsOf(data).filter(({ tournamentId }) => tournamentId === 't1')).toEqual([]);
  const ids = seatActionsOf(data).map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
});

it('who left the tournament has no seat; who is in a team that is out because of somebody else has', () => {
  let state = createTournament(makeConfig());
  state = run(state, finaliseTeams(state, { teams: makeTeams(4), standby: [] }, system()));
  state = run(state, freezeLayout(state, system()));
  state = run(state, withdrawPlayer(state, { playerId: 'T1a' }, player('T1a')));
  state = run(state, withdrawTeam(state, { teamId: 'T1', shortOf: 'T1a' }, council()));
  const ranking = ['T1a', 'T1b', 'T2a'].map((playerId) => ({ playerId, votes: 2 }));
  const result = { at: 1, winners: ranking, candidates: 3, ranking, seats: 3 };
  const meta = { election: { candidates: {}, votes: {}, nextSeq: 1, result } } as unknown as ServiceMeta;
  expect(electionViewOf('t', meta, state)!.absent).toEqual(['T1a']);
});
