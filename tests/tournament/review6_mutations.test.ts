/** Rules that nothing pinned before the sixth review: each of these fails when its line is taken out. */
import {
  advance,
  enterScore,
  fillPlace,
  overrideGame,
  recordNoShow,
  reportGame,
  revertEvent,
  setScore,
  startFinal,
  TournamentState,
  withdrawPlayer,
} from '../../src/tournament';
import { replay } from '../../src/tournament/reducer';
import type { TournamentEvent } from '../../src/tournament/types';
import { emptyCycle, type CycleData } from '../../src/tournament/service/cycle_data';
import { cycleDecisions } from '../../src/tournament/service/cycle_decisions';
import {
  Eligibility,
  minimumFor,
  minimumOf,
  ruleActionsOf,
  withoutRule,
  withRule,
} from '../../src/tournament/service/eligibility';
import { scoreEntry, ScorableGame, SCORE_TEXT } from '../../src/tournament/service/scores';
import { holdersOf, withElection, withSeats } from '../../src/tournament/service/seat_record';
import { missedReadyUps, PLACE_OPEN, waitingEncounters } from '../../src/tournament/service/short_teams';
import { council, errorCode, MINUTE, player, run, started, system, T0 } from './helpers';

const paired = (settings = {}): TournamentState => {
  const state = started(4, settings);
  return run(state, advance(state, system()));
};
const firstOf = (state: TournamentState) => state.encounters[state.rounds[0].encounterIds[0]];

describe('short teams', () => {
  const leave = (state: TournamentState, playerId: string, at: number) =>
    run(state, withdrawPlayer(state, { playerId }, player(playerId, at)));
  const forfeit = (state: TournamentState, teamId: string, encounterId: string, at: number) =>
    run(state, recordNoShow(state, { kind: 'missedReadyUp', teamId, encounterId, note: PLACE_OPEN }, system(at)));

  it('a forfeit for a place that was filled since does not count against the place that is open now', () => {
    let state = paired();
    const { id, teamA } = firstOf(state);
    const [one] = state.teams.find((team) => team.id === teamA)!.players;
    state = forfeit(leave(state, one, T0 + MINUTE), teamA, id, T0 + 6 * MINUTE);
    expect(missedReadyUps(state, teamA)).toBe(1);
    state = run(state, fillPlace(state, { teamId: teamA, playerId: 'sub1' }, council(T0 + 7 * MINUTE)));
    state = leave(state, 'sub1', T0 + 8 * MINUTE);
    expect(missedReadyUps(state, teamA)).toBe(0);
    expect(missedReadyUps(forfeit(state, teamA, id, T0 + 9 * MINUTE), teamA)).toBe(1);
  });

  it('who leaves in a game leaves the whole wait after its end', () => {
    let state = paired({ base: { bestOf: 3 } });
    const { id, teamA } = firstOf(state);
    state = leave(state, state.teams.find((team) => team.id === teamA)!.players[0], T0 + MINUTE);
    const end = T0 + 12 * MINUTE;
    state = run(state, reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, system(end)));
    const [waiting] = waitingEncounters(state, end + 1).filter(({ encounter }) => encounter.id === id);
    expect(waiting.teams).toEqual([{ team: expect.objectContaining({ id: teamA }), deadline: end + 5 * MINUTE }]);
  });
});

describe('who may vote', () => {
  const GAMEMODE = { tournament: { minRatedMatches: 1 } } as any;

  it('a failure from an earlier count does not use up the patience of this one', async () => {
    const failing = new Eligibility({ ratedQueueMatches: () => Promise.reject(new Error('away')) });
    const count = (failedAt: number | undefined, now: number) =>
      failing.count(['ann'], 1, { failedAt, dueAt: 1000, patienceMs: 500, now: () => now });
    expect(await count(100, 1000)).toMatchObject({ kind: 'wait', since: 1000, first: true });
    expect(await count(1000, 1400)).toMatchObject({ kind: 'wait', since: 1000, first: false });
    expect(await count(1000, 1500)).toMatchObject({ kind: 'everybody' });
  });

  /** Decided and posted. */
  const posted = (data: CycleData): CycleData => ({
    ...data,
    ruleActions: ruleActionsOf(data).map((action) => ({ ...action, post: { id: 'post' } })),
  });
  const change = (data: CycleData, after: number, at: number): CycleData =>
    posted(withRule(data, { at, by: 'judge', before: 0, after, on: 't' }));
  const undo = (data: CycleData, id: string, at = 1): CycleData =>
    posted(withoutRule(data, id, 'judge', at, GAMEMODE)!);

  it('the decision that stands is kept, however many newer ones were undone', () => {
    let data = change(emptyCycle(), 7, 1);
    for (let i = 0; i < 60; i++) {
      data = change(data, 9, 2);
      data = undo(data, ruleActionsOf(data).slice(-1)[0].id);
      expect(minimumOf(data, GAMEMODE)).toBe(7);
    }
    expect(ruleActionsOf(data).length).toBeLessThan(45);
    expect(new Set(ruleActionsOf(data).map(({ id }) => id)).size).toBe(ruleActionsOf(data).length);
  });

  it('a vote that is open keeps the rule it opened with; without one the config of today holds', () => {
    const data = change(emptyCycle(), 7, 100);
    expect(minimumFor(data, GAMEMODE, { at: 200, rule: null })).toBe(1);
    expect(minimumFor(data, GAMEMODE, { at: 50, rule: 3 })).toBe(3);
    // From before that was noted: by the times.
    expect(minimumFor(data, GAMEMODE, { at: 50 })).toBe(1);
    expect(minimumFor(data, GAMEMODE, { at: 200 })).toBe(7);
  });

  it('data from before an undo was an action loads as it was, with the same posts', () => {
    const action = { id: 'q1', at: 10, by: 'judge', before: 1, after: 7, on: 't', post: { id: 'a', undone: true } };
    const old: CycleData = {
      ...emptyCycle(),
      ruleActions: [{ ...action, undoneBy: { by: 'deputy', at: 20 }, undoPost: { id: 'b' } }],
    };
    expect(minimumOf(old, GAMEMODE)).toBe(1);
    expect(minimumFor(old, GAMEMODE, { at: 15 })).toBe(7);
    expect(minimumFor(old, GAMEMODE, { at: 25 })).toBe(1);
    expect(cycleDecisions(old).map(({ key, post, decision }) => [key, post?.id, decision.undoable])).toEqual([
      ['rule:q1', 'a', true],
      ['rule:q1-undo', 'b', false],
    ]);
    expect(withoutRule(old, 'q1', 'judge', 30, GAMEMODE)).toBeNull();
    expect(minimumOf(change(old, 5, 40), GAMEMODE)).toBe(5);
  });
});

it('a score is refused when the game was started again with another match since', () => {
  let state = paired();
  const { id, teamA, teamB } = firstOf(state);
  const report = { encounterId: id, gameNumber: 1, winner: 'A' as const, matchId: 'new' };
  state = run(state, reportGame(state, report, system()));
  const teams = [teamA, teamB!].map((teamId) => state.teams.find((team) => team.id === teamId)!);
  const game = (matchId: string): ScorableGame =>
    ({ tournamentId: 't', encounterId: id, gameNumber: 1, matchId, shownIn: matchId, title: 'x', teams }) as any;
  const enter = (matchId: string) => scoreEntry(state, game(matchId), teams[0].players[0], { a: 3, b: 1 }, T0);
  expect(enter('old')).toBe(SCORE_TEXT.changed);
  expect(enter('new')).toMatchObject({ ok: true });
});

it('who left the server has no seat when an election before counts again', () => {
  const view = (at: number, ranking: string[], out: string[] = []) => ({
    ...{ tournamentId: `t${at}`, at, ranking, places: 2, out, absent: [] },
  });
  let data = withElection(emptyCycle(), view(1, ['ann', 'bob']), 'c', () => true)!;
  data = withElection(data, view(2, ['cat']), 'c', () => true)!;
  // Noted with the newest election, whatever the seat was from.
  data = withSeats(data, ({ left }) => ({ left: [...left, 'ann'] }));
  data = withElection(data, view(2, ['cat'], ['cat']), 'c', () => true)!;
  expect(holdersOf(data)).toEqual(['bob']);
});

describe('scores and the final in the log', () => {
  const won = (): { state: TournamentState; id: string } => {
    const state = paired();
    const { id } = firstOf(state);
    return { id, state: run(state, reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, system())) };
  };
  const lastId = (state: TournamentState): string => state.events[state.events.length - 1].id;
  const undoEvent = (state: TournamentState, eventId: string): TournamentState =>
    run(state, revertEvent(state, { eventId }, council()));

  it('a score of the council never sets the winner, and is gone when the winner it was set for is', () => {
    let { state, id } = won();
    const at = { encounterId: id, gameNumber: 1 };
    state = run(state, setScore(state, { ...at, score: { a: 9, b: 2 } }, council()));
    expect(errorCode(setScore(state, { ...at, score: { a: 2, b: 9 } }, council()))).toBe('scoreContradictsWinner');
    expect(errorCode(setScore(state, { ...at, score: { a: 3, b: 2 } }, player('T1a')))).not.toBeNull();
    state = run(state, overrideGame(state, { ...at, winner: 'B' }, council()));
    const change = lastId(state);
    expect(state.encounters[id].games[0].result).toMatchObject({ winner: 'B' });
    expect(state.encounters[id].games[0].result!.score).toBeUndefined();
    state = run(state, setScore(state, { ...at, score: { a: 1, b: 4 } }, council()));
    state = undoEvent(state, change);
    expect(state.encounters[id].games[0].result).toMatchObject({ winner: 'A', score: { a: 9, b: 2 } });
    // The players had their say.
    const entry = { ...at, side: 'A' as const, score: { a: 9, b: 1 } };
    expect(errorCode(enterScore(state, entry, player('T1a')))).toBe('scoreSettled');
    expect(replay(state.config, JSON.parse(JSON.stringify(state.events)))).toEqual(state);
  });

  it('a log in which the council stored a score as a result with the same winner replays as before', () => {
    const { state, id } = won();
    const old = {
      ...{ id: 'e99', at: T0 + 5, actor: 'judge', role: 'council', type: 'gameOverridden' },
      ...{ encounterId: id, gameNumber: 1, winner: 'A', score: { a: 5, b: 4 } },
    } as TournamentEvent;
    const after = replay(state.config, [...state.events, old]);
    expect(after.encounters[id].games[0].result).toMatchObject({
      winner: 'A',
      score: { a: 5, b: 4 },
      overriddenBy: 'e99',
    });
  });

  it('the start of the final is noted once, and only while there is one', () => {
    const { state } = won();
    expect(startFinal(state, system())).toEqual({ ok: true, events: [] });
    expect(errorCode(startFinal(state, player('T1a')))).not.toBeNull();
  });
});
