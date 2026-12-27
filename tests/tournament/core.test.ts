import {
  activeEncounters,
  addSwissRound,
  admitToStandby,
  advance,
  applyEvent,
  cancelTournament,
  changeSettings,
  createTournament,
  dropSwissRound,
  encounterOutcome,
  encountersWaitingForPlayers,
  fillPlace,
  finaliseTeams,
  forfeitEncounter,
  freezeLayout,
  getFinalRanking,
  getPhase,
  getSchedule,
  getStandings,
  isCancelled,
  isComplete,
  nextActionFor,
  overrideGame,
  pause,
  previewLayout,
  recordNoShow,
  reinstatePlayer,
  reinstateTeam,
  replay,
  reportGame,
  resume,
  revertEvent,
  Side,
  startGame,
  substitutePlayer,
  totalRounds,
  TournamentEvent,
  TournamentState,
  withdrawPlayer,
  withdrawTeam,
} from '../../src/tournament';
import {
  council,
  deepFreeze,
  errorCode,
  makeConfig,
  makeTeams,
  MINUTE,
  oldRevert,
  player,
  run,
  started,
  system,
  T0,
} from './helpers';

const adv = (state: TournamentState, now: number = T0): TournamentState => run(state, advance(state, system(now)));
const report = (state: TournamentState, encounterId: string, gameNumber: number, winner: Side, now: number = T0) =>
  run(state, reportGame(state, { encounterId, gameNumber, winner }, system(now)));
const pairs = (state: TournamentState, round: number): string[] =>
  state.rounds[round - 1].encounterIds.map((id) => {
    const encounter = state.encounters[id];
    return `${encounter.teamA}-${encounter.teamB ?? 'bye'}`;
  });
const ranks = (state: TournamentState): string[] => getStandings(state).map((row) => row.teamId);
const lastEvent = (state: TournamentState): TournamentEvent => state.events[state.events.length - 1];
/** Everything but the log itself, for "same state as before" comparisons. */
const derived = (state: TournamentState) => ({ ...state, events: undefined });
/** Reports `winners[i]` for the i-th encounter of the round that is still open (single games). */
function playRound(state: TournamentState, round: number, winners: Side[]): TournamentState {
  let next = state;
  state.rounds[round - 1].encounterIds
    .filter((id) => !encounterOutcome(state.encounters[id]).decided)
    .forEach((id, index) => {
      next = report(next, id, 1, winners[index]);
    });
  return next;
}

describe('a round robin of four teams, start to finish', () => {
  it('pairs by seed, plays three rounds and a best-of-3 final between the top two', () => {
    let state = started(4);
    expect(getPhase(state)).toBe('rounds');
    expect(state.layout!.plan).toMatchObject({ format: 'roundRobin', rounds: 3, estimatedMinutes: 91 });

    state = adv(state);
    expect(pairs(state, 1)).toEqual(['T1-T4', 'T2-T3']);
    expect(state.rounds[0].encounterIds).toEqual(['weekly:r1m1', 'weekly:r1m2']);
    // Nothing more to do until the round is played.
    expect(advance(state, system())).toEqual({ ok: true, events: [] });

    state = playRound(state, 1, ['A', 'A']);
    state = adv(state, T0 + 14 * MINUTE);
    expect(pairs(state, 2)).toEqual(['T3-T1', 'T4-T2']);
    expect(state.rounds[1].scheduledStart).toBe(T0 + 19 * MINUTE);
    state = playRound(state, 2, ['B', 'B']);
    state = adv(state);
    expect(pairs(state, 3)).toEqual(['T1-T2', 'T3-T4']);
    state = playRound(state, 3, ['A', 'A']);
    expect(ranks(state)).toEqual(['T1', 'T2', 'T3', 'T4']);
    expect(getStandings(state).map((row) => row.points)).toEqual([3, 2, 1, 0]);

    state = adv(state);
    expect(getPhase(state)).toBe('final');
    const final = state.encounters['weekly:final'];
    expect(final).toMatchObject({ teamA: 'T1', teamB: 'T2', stage: 'final', kind: 'final' });
    expect(final.settings.bestOf).toBe(3);
    expect(getFinalRanking(state)).toBeNull();

    state = report(state, 'weekly:final', 1, 'A');
    state = report(state, 'weekly:final', 2, 'B');
    expect(isComplete(state)).toBe(false);
    state = report(state, 'weekly:final', 3, 'B');
    expect(isComplete(state)).toBe(true);
    // The final decides first and second, whatever the standings say.
    expect(getFinalRanking(state)).toEqual([
      { rank: 1, teamId: 'T2', by: 'finalWinner' },
      { rank: 2, teamId: 'T1', by: 'finalLoser' },
      { rank: 3, teamId: 'T3', by: 'standings' },
      { rank: 4, teamId: 'T4', by: 'standings' },
    ]);
    expect(advance(state, system())).toEqual({ ok: true, events: [] });

    // What is stored is plain JSON, and replaying it gives the same state.
    const stored = JSON.parse(JSON.stringify({ config: state.config, events: state.events }));
    expect(replay(stored.config, stored.events)).toEqual(state);
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });

  it('gives one bye per round with five teams, lowest seed first', () => {
    let state = started(5);
    expect(state.layout!.plan).toMatchObject({ format: 'roundRobin', rounds: 5 });
    state = adv(state);
    expect(pairs(state, 1)).toEqual(['T1-T4', 'T2-T3', 'T5-bye']);
    expect(encounterOutcome(state.encounters['weekly:r1m3'])).toMatchObject({ decided: true, winner: 'A', by: 'bye' });
    expect(getStandings(state).find((row) => row.teamId === 'T5')).toMatchObject({ points: 1, byes: 1 });
    expect(nextActionFor(state, 'T5a')).toEqual({ kind: 'bye', teamId: 'T5', round: 1 });
  });
});

describe('before the start', () => {
  it('needs minTeams active teams to freeze and re-plans on every settings change until then', () => {
    let state = deepFreeze(createTournament(makeConfig()));
    expect(getPhase(state)).toBe('registration');
    expect(errorCode(freezeLayout(state, system()))).toBe('wrongPhase');

    state = run(state, finaliseTeams(state, { teams: makeTeams(3) }, system()));
    expect(getPhase(state)).toBe('seeded');
    expect(errorCode(freezeLayout(state, system()))).toBe('notEnoughTeams');

    state = run(state, finaliseTeams(state, { teams: makeTeams(6), standby: ['s1'] }, system()));
    expect(previewLayout(state).chosen).toMatchObject({ format: 'roundRobin', rounds: 5 });
    state = run(state, changeSettings(state, { patch: { mapTimeLimitMinutes: 15 } }, council()));
    expect(previewLayout(state).chosen).toMatchObject({ format: 'swiss', rounds: 4, estimatedMinutes: 145 });

    // A withdrawal before the freeze shrinks the field that is planned for.
    state = run(state, withdrawTeam(state, { teamId: 'T6' }, council()));
    state = run(state, freezeLayout(state, system()));
    expect(state.layout).toMatchObject({
      plan: { teamCount: 5, format: 'swiss' },
      teamOrder: ['T1', 'T2', 'T3', 'T4', 'T5'],
    });
    expect(errorCode(finaliseTeams(state, { teams: makeTeams(6) }, system()))).toBe('wrongPhase');
  });

  it('rejects malformed teams', () => {
    const state = deepFreeze(createTournament(makeConfig({ base: { maxTeams: 4 } })));
    const teams = makeTeams(4);
    expect(errorCode(finaliseTeams(state, { teams: makeTeams(5) }, system()))).toBe('tooManyTeams');
    expect(errorCode(finaliseTeams(state, { teams: makeTeams(4, 3) }, system()))).toBe('invalidInput');
    expect(
      errorCode(finaliseTeams(state, { teams: [teams[0], { ...teams[1], players: teams[0].players }] }, system())),
    ).toBe('invalidInput');
    expect(errorCode(finaliseTeams(state, { teams: [teams[0], { ...teams[1], seed: 5 }] }, system()))).toBe(
      'invalidInput',
    );
    expect(errorCode(finaliseTeams(state, { teams }, player('T1a')))).toBe('notAllowed');
  });
});

describe('reporting games', () => {
  const bestOf3 = { base: { bestOf: 3 } };

  it('is idempotent, in order, and only for encounters that are open', () => {
    let state = adv(started(4, bestOf3));
    const id = 'weekly:r1m1';
    expect(errorCode(reportGame(state, { encounterId: 'nope', gameNumber: 1, winner: 'A' }, system()))).toBe(
      'unknownEncounter',
    );
    expect(errorCode(reportGame(state, { encounterId: id, gameNumber: 2, winner: 'A' }, system()))).toBe(
      'gameOutOfOrder',
    );
    expect(errorCode(reportGame(state, { encounterId: id, gameNumber: 4, winner: 'A' }, system()))).toBe(
      'invalidGameNumber',
    );
    expect(errorCode(reportGame(state, { encounterId: id, gameNumber: 1 }, system()))).toBe('winnerRequired');
    expect(errorCode(reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, player('T1a')))).toBe(
      'notAllowed',
    );

    state = run(
      state,
      reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A', score: { a: 10, b: 7 } }, system()),
    );
    // The same result again changes nothing, with or without the score.
    expect(
      reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A', score: { a: 10, b: 7 } }, system()),
    ).toEqual({ ok: true, events: [] });
    expect(reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, system())).toEqual({
      ok: true,
      events: [],
    });
    expect(errorCode(reportGame(state, { encounterId: id, gameNumber: 1, winner: 'B' }, system()))).toBe(
      'conflictingResult',
    );
    expect(
      errorCode(reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A', score: { a: 10, b: 8 } }, system())),
    ).toBe('conflictingResult');

    state = report(state, id, 2, 'A');
    expect(encounterOutcome(state.encounters[id])).toMatchObject({
      decided: true,
      winner: 'A',
      gamesA: 2,
      gamesB: 0,
      scoreA: 10,
      scoreB: 7,
    });
    expect(errorCode(reportGame(state, { encounterId: id, gameNumber: 3, winner: 'B' }, system()))).toBe(
      'encounterDecided',
    );
    expect(reportGame(state, { encounterId: id, gameNumber: 2, winner: 'A' }, system())).toEqual({
      ok: true,
      events: [],
    });
  });

  it('checks scores against the winner', () => {
    const state = adv(started(4));
    const base = { encounterId: 'weekly:r1m1', gameNumber: 1 };
    expect(errorCode(reportGame(state, { ...base, winner: 'A', score: { a: 3, b: 5 } }, system()))).toBe(
      'scoreContradictsWinner',
    );
    expect(errorCode(reportGame(state, { ...base, winner: 'A', score: { a: 5, b: 5 } }, system()))).toBe(
      'scoreContradictsWinner',
    );
    expect(errorCode(reportGame(state, { ...base, winner: 'A', score: { a: -1, b: 5 } }, system()))).toBe(
      'invalidInput',
    );
    // Level at the time limit, T4 won the overtime that was played outside.
    const after = run(
      state,
      reportGame(state, { ...base, winner: 'B', score: { a: 5, b: 5 }, drawAtTimeLimit: true }, system()),
    );
    expect(after.encounters['weekly:r1m1'].games[0].result).toMatchObject({ winner: 'B', drawAtTimeLimit: true });
  });

  it("resolves a draw at the time limit by seed under the 'higherSeed' rule", () => {
    let state = adv(started(4, { base: { drawRule: 'higherSeed' } }));
    // r1m2 is T2 v T3.
    state = run(
      state,
      reportGame(
        state,
        { encounterId: 'weekly:r1m2', gameNumber: 1, drawAtTimeLimit: true, score: { a: 4, b: 4 } },
        system(),
      ),
    );
    expect(state.encounters['weekly:r1m2'].games[0].result!.winner).toBe('A');
    expect(errorCode(reportGame(state, { encounterId: 'weekly:r1m1', gameNumber: 1 }, system()))).toBe(
      'winnerRequired',
    );
  });

  it('records a started game with the settings it runs with; a report starts the game if nobody did', () => {
    let state = adv(started(4, bestOf3));
    const id = 'weekly:r1m1';
    state = run(state, startGame(state, { encounterId: id, matchId: 'match-1' }, system(T0 + 1)));
    expect(state.encounters[id].games).toEqual([
      {
        number: 1,
        startedAt: T0 + 1,
        matchId: 'match-1',
        settings: expect.objectContaining({ mapTimeLimitMinutes: 10 }),
      },
    ]);
    expect(startGame(state, { encounterId: id }, system())).toEqual({ ok: true, events: [] });
    expect(errorCode(startGame(state, { encounterId: id, gameNumber: 2 }, system()))).toBe('gameOutOfOrder');
    state = report(state, id, 1, 'A');
    expect(state.events.slice(-1).map((event) => event.type)).toEqual(['gameReported']);
    state = report(state, id, 2, 'B');
    expect(state.events.slice(-2).map((event) => event.type)).toEqual(['gameStarted', 'gameReported']);
  });
});

describe('settings during the tournament', () => {
  it('applies a change from the next round and the next game, never to what has started', () => {
    let state = adv(started(4, { base: { bestOf: 3 } }));
    const roundsBefore = totalRounds(state);
    const first = 'weekly:r1m1';
    state = report(state, first, 1, 'A');
    state = run(state, changeSettings(state, { patch: { bestOf: 1, mapTimeLimitMinutes: 20 } }, council()));

    // The running best-of-3 stays one; its next game gets the new map time limit.
    state = report(state, first, 2, 'B');
    expect(encounterOutcome(state.encounters[first]).decided).toBe(false);
    state = report(state, first, 3, 'A');
    const games = state.encounters[first].games;
    expect(games.map((game) => game.settings!.mapTimeLimitMinutes)).toEqual([10, 20, 20]);
    expect(games.map((game) => game.settings!.bestOf)).toEqual([3, 3, 3]);
    expect(state.encounters[first].settings).toMatchObject({ bestOf: 3, mapTimeLimitMinutes: 10 });

    state = report(state, 'weekly:r1m2', 1, 'A');
    state = report(state, 'weekly:r1m2', 2, 'A');
    state = adv(state);
    expect(state.encounters['weekly:r2m1'].settings).toMatchObject({ bestOf: 1, mapTimeLimitMinutes: 20 });
    // The layout stays as frozen.
    expect(totalRounds(state)).toBe(roundsBefore);
  });

  it('can target the final only', () => {
    let state = started(4);
    state = run(
      state,
      changeSettings(state, { target: { level: 'kind', kind: 'final' }, patch: { bestOf: 5 } }, council()),
    );
    for (let round = 1; round <= 3; round++) state = playRound(adv(state), round, ['A', 'A']);
    state = adv(state);
    expect(state.encounters['weekly:r3m1'].settings.bestOf).toBe(1);
    expect(state.encounters['weekly:final'].settings.bestOf).toBe(5);
  });

  it('validates changes and locks the team size', () => {
    const state = started(4);
    expect(errorCode(changeSettings(state, { patch: { bestOf: 2 } }, council()))).toBe('invalidSettings');
    expect(errorCode(changeSettings(state, { patch: { teamSize: 3 } }, council()))).toBe('settingLocked');
    expect(errorCode(changeSettings(state, { patch: {} }, council()))).toBe('invalidInput');
    expect(errorCode(changeSettings(state, { patch: { bestOf: 3 } }, system()))).toBe('notAllowed');
    expect(changeSettings(state, { patch: { bestOf: 3 } }, council()).ok).toBe(true);
    const changed = run(state, changeSettings(state, { patch: { bestOf: 3 } }, council()));
    expect(changeSettings(changed, { patch: { bestOf: 3 } }, council())).toEqual({ ok: true, events: [] });
  });
});

describe('withdrawals', () => {
  it('forfeits the running encounter and gives later opponents a bye (round robin)', () => {
    let state = adv(started(4));
    expect(errorCode(withdrawTeam(state, { teamId: 'T4' }, player('T1a')))).toBe('notAllowed');
    expect(errorCode(withdrawTeam(state, { teamId: 'T9' }, council()))).toBe('unknownTeam');
    state = run(state, withdrawTeam(state, { teamId: 'T4', reason: 'had to leave' }, player('T4b')));
    expect(errorCode(withdrawTeam(state, { teamId: 'T4' }, council()))).toBe('alreadyWithdrawn');

    const first = state.encounters['weekly:r1m1'];
    expect(first.forfeit).toMatchObject({ by: 'B', cause: 'withdrawal', reason: 'had to leave' });
    expect(encounterOutcome(first)).toMatchObject({ decided: true, winner: 'A', by: 'forfeit' });
    expect(nextActionFor(state, 'T4a')).toEqual({ kind: 'withdrawn', teamId: 'T4' });

    state = playRound(state, 1, ['A']); // only T2 v T3 is left to play
    state = adv(state);
    expect(pairs(state, 2)).toEqual(['T3-T1', 'T2-bye']);
    state = playRound(state, 2, ['B']);
    state = adv(state);
    expect(pairs(state, 3)).toEqual(['T1-T2', 'T3-bye']);
    state = playRound(state, 3, ['A']);
    // T1: forfeit win, T3, T2. T2: T3, bye. T3: bye. T4 last.
    expect(getStandings(state).map((row) => [row.teamId, row.points])).toEqual([
      ['T1', 3],
      ['T2', 2],
      ['T3', 1],
      ['T4', 0],
    ]);
    state = adv(state);
    expect(state.encounters['weekly:final']).toMatchObject({ teamA: 'T1', teamB: 'T2' });
  });

  it('are not paired in later Swiss rounds, and a reinstated team is paired again', () => {
    let state = adv(started(8));
    expect(state.layout!.plan).toMatchObject({ format: 'swiss', rounds: 4 });
    expect(pairs(state, 1).map((p) => p.split('-').sort().join('-'))).toEqual(['T1-T5', 'T2-T6', 'T3-T7', 'T4-T8']);
    state = run(state, withdrawTeam(state, { teamId: 'T8' }, council()));
    state = playRound(state, 1, ['A', 'A', 'A']);
    state = adv(state);
    const second = pairs(state, 2);
    expect(second.join()).not.toContain('T8');
    expect(second.filter((p) => p.endsWith('-bye'))).toHaveLength(1);

    expect(errorCode(reinstateTeam(state, { teamId: 'T7' }, council()))).toBe('notWithdrawn');
    expect(errorCode(reinstateTeam(state, { teamId: 'T8' }, system()))).toBe('notAllowed');
    state = run(state, reinstateTeam(state, { teamId: 'T8' }, council()));
    // What was forfeited stays forfeited.
    expect(encounterOutcome(state.encounters['weekly:r1m4']).by).toBe('forfeit');
    state = playRound(state, 2, ['A', 'A', 'A']);
    state = adv(state);
    expect(pairs(state, 3).join()).toContain('T8');
  });

  it('end the tournament without a final when fewer than two teams are left', () => {
    let state = adv(started(4));
    for (const teamId of ['T1', 'T2', 'T3']) state = run(state, withdrawTeam(state, { teamId }, council()));
    expect(isComplete(state)).toBe(true);
    expect(state.final).toBeNull();
    expect(getFinalRanking(state)!.map((entry) => entry.teamId)).toEqual(['T4', 'T3', 'T1', 'T2']);
  });

  it('forfeit the final when a finalist leaves', () => {
    let state = started(4);
    for (let round = 1; round <= 3; round++) state = playRound(adv(state), round, ['A', 'A']);
    state = adv(state);
    // T1 and T3 have two wins each and T3 won their encounter: the final is T3 v T1.
    expect(state.encounters['weekly:final']).toMatchObject({ teamA: 'T3', teamB: 'T1' });
    state = report(state, 'weekly:final', 1, 'B');
    state = run(state, withdrawTeam(state, { teamId: 'T1' }, player('T1a')));
    expect(isComplete(state)).toBe(true);
    expect(
      getFinalRanking(state)!
        .slice(0, 2)
        .map((entry) => entry.teamId),
    ).toEqual(['T3', 'T1']);
  });
});

describe('council actions and reverts', () => {
  it('lets only the council act', () => {
    const state = adv(started(4));
    const id = 'weekly:r1m1';
    for (const ctx of [system(), player('T1a')]) {
      expect(errorCode(forfeitEncounter(state, { encounterId: id, by: 'A' }, ctx))).toBe('notAllowed');
      expect(errorCode(overrideGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, ctx))).toBe('notAllowed');
      expect(errorCode(substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'sub1' }, ctx))).toBe('notAllowed');
      expect(errorCode(pause(state, {}, ctx))).toBe('notAllowed');
      expect(errorCode(addSwissRound(state, {}, ctx))).toBe('notAllowed');
      expect(errorCode(revertEvent(state, { eventId: 'e1' }, ctx))).toBe('notAllowed');
    }
  });

  it('reverts a withdrawal: the forfeited encounter is open again; reverting the revert restores it exactly', () => {
    let state = adv(started(4));
    const before = state;
    state = run(state, withdrawTeam(state, { teamId: 'T4' }, player('T4a')));
    const withdrawn = state;
    const withdrawal = lastEvent(state);

    state = run(state, revertEvent(state, { eventId: withdrawal.id, reason: 'misclick' }, council(T0, 'council-2')));
    const revert = lastEvent(state);
    expect(derived(state)).toEqual({ ...derived(before), reverted: [withdrawal.id] });
    expect(encounterOutcome(state.encounters['weekly:r1m1']).decided).toBe(false);
    expect(errorCode(revertEvent(state, { eventId: withdrawal.id }, council()))).toBe('alreadyReverted');

    state = run(state, revertEvent(state, { eventId: revert.id }, council(T0, 'council-3')));
    expect(derived(state)).toEqual({ ...derived(withdrawn), reverted: [revert.id] });
    expect(state.teams.find((team) => team.id === 'T4')!.withdrawn).toBe(true);

    // And once more: reverting the revert of the revert.
    state = run(state, revertEvent(state, { eventId: lastEvent(state).id }, council()));
    expect(state.teams.find((team) => team.id === 'T4')!.withdrawn).toBe(false);
    expect(state.reverted).toEqual([withdrawal.id, state.events[state.events.length - 2].id]);
  });

  it('cannot revert what was played or paired', () => {
    let state = adv(started(4));
    state = report(state, 'weekly:r1m1', 1, 'A');
    const byType = (type: string) => state.events.find((event) => event.type === type)!.id;
    for (const type of ['teamsFinalised', 'layoutFrozen', 'roundPaired', 'gameStarted', 'gameReported']) {
      expect(errorCode(revertEvent(state, { eventId: byType(type) }, council()))).toBe('notRevertible');
    }
    expect(errorCode(revertEvent(state, { eventId: 'e999' }, council()))).toBe('unknownEvent');
  });

  it('overrides an old result: standings follow, pairings of started rounds stay, later pairings follow', () => {
    let state = adv(started(4));
    state = playRound(state, 1, ['A', 'A']);
    state = adv(state);
    const round2 = pairs(state, 2);
    expect(ranks(state)).toEqual(['T1', 'T2', 'T3', 'T4']);

    expect(errorCode(overrideGame(state, { encounterId: 'weekly:r2m1', gameNumber: 1, winner: 'A' }, council()))).toBe(
      'gameNotReported',
    );
    expect(overrideGame(state, { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'A' }, council())).toEqual({
      ok: true,
      events: [],
    });
    state = run(
      state,
      overrideGame(state, { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'B', reason: 'wrong vote' }, council()),
    );
    expect(state.encounters['weekly:r1m1'].games[0].result).toMatchObject({
      winner: 'B',
      overriddenBy: lastEvent(state).id,
    });
    expect(ranks(state)).toEqual(['T2', 'T4', 'T1', 'T3']);
    expect(pairs(state, 2)).toEqual(round2);

    // Reverting the override brings the original result back.
    state = run(state, revertEvent(state, { eventId: lastEvent(state).id }, council()));
    expect(state.encounters['weekly:r1m1'].games[0].result).toEqual({ winner: 'A', reportedAt: T0 });
    expect(ranks(state)).toEqual(['T1', 'T2', 'T3', 'T4']);
  });

  it('reopens a best-of-3 when an override takes away the deciding win, and ignores a game that became surplus', () => {
    let state = adv(started(4, { base: { bestOf: 3 } }));
    const id = 'weekly:r1m1';
    state = report(state, id, 1, 'A');
    state = report(state, id, 2, 'A');
    state = run(state, overrideGame(state, { encounterId: id, gameNumber: 1, winner: 'B' }, council()));
    const override = lastEvent(state);
    expect(encounterOutcome(state.encounters[id]).decided).toBe(false);
    state = report(state, id, 3, 'B');
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ winner: 'B', gamesA: 1, gamesB: 2 });

    // Without the override team A had won after two games; game 3 was played and stays on record.
    state = run(state, revertEvent(state, { eventId: override.id }, council()));
    expect(encounterOutcome(state.encounters[id])).toMatchObject({
      winner: 'A',
      gamesA: 2,
      gamesB: 0,
      reportedGames: 3,
    });
    expect(state.skipped).toEqual([]);
  });

  it('forfeits an encounter, and a revert reopens it without losing reported games', () => {
    let state = adv(started(4, { base: { bestOf: 3 } }));
    const id = 'weekly:r1m1';
    state = report(state, id, 1, 'B');
    state = run(state, forfeitEncounter(state, { encounterId: id, by: 'B', reason: 'no-show' }, council()));
    const forfeit = lastEvent(state);
    expect(errorCode(forfeitEncounter(state, { encounterId: id, by: 'A' }, council()))).toBe('alreadyForfeited');
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ winner: 'A', by: 'forfeit', gamesB: 1 });
    expect(errorCode(reportGame(state, { encounterId: id, gameNumber: 2, winner: 'B' }, system()))).toBe(
      'encounterDecided',
    );

    state = run(state, revertEvent(state, { eventId: forfeit.id }, council()));
    const revert = lastEvent(state);
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ decided: false, gamesB: 1 });
    state = report(state, id, 2, 'B');
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ winner: 'B', by: 'games' });

    // The forfeit comes back: it wins over the games, which stay on record.
    state = run(state, revertEvent(state, { eventId: revert.id }, council()));
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ winner: 'A', by: 'forfeit', gamesB: 2 });
    expect(state.skipped).toEqual([]);
  });

  it('keeps the pairings of a round that was paired while a team was out, after the withdrawal is reverted', () => {
    let state = adv(started(8));
    state = run(state, withdrawTeam(state, { teamId: 'T8' }, council()));
    const withdrawal = lastEvent(state);
    state = playRound(state, 1, ['A', 'A', 'A']);
    state = adv(state);
    const round2 = pairs(state, 2);

    state = run(state, revertEvent(state, { eventId: withdrawal.id }, council()));
    expect(pairs(state, 2)).toEqual(round2);
    // Round 1 has an open encounter again, so the next round waits for it.
    expect(activeEncounters(state).map((entry) => entry.encounter.id)).toContain('weekly:r1m4');
    state = playRound(state, 2, ['A', 'A', 'A']);
    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    state = report(state, 'weekly:r1m4', 1, 'A');
    state = adv(state);
    expect(pairs(state, 3).join()).toContain('T8');
  });

  it('skips events whose basis is reverted and applies them again when it is back', () => {
    let state = adv(started(4));
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'sub1' }, council()));
    const first = lastEvent(state);
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'sub1', in: 'sub2' }, council()));
    const second = lastEvent(state);
    expect(state.teams[0]).toMatchObject({ players: ['sub2', 'T1b'], formerPlayers: ['T1a', 'sub1'] });
    expect(state.standby).toEqual([]);

    state = run(state, revertEvent(state, { eventId: first.id }, council()));
    expect(state.teams[0].players).toEqual(['T1a', 'T1b']);
    // Who was to go is out all the same, not back on standby; who was to come waits on.
    expect(state.standby).toEqual(['sub2']);
    expect(state.skipped).toEqual([]);
    state = run(state, revertEvent(state, { eventId: lastEvent(state).id }, council()));
    expect(state.teams[0].players).toEqual(['sub2', 'T1b']);
    expect(state.standby).toEqual([]);

    // Swapped back by hand, and then the first swap is taken back: nobody is left to swap, but sub1 was taken out.
    state = run(state, revertEvent(state, { eventId: second.id }, council()));
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'sub1', in: 'T1a' }, council()));
    expect(state.teams[0]).toMatchObject({ players: ['T1a', 'T1b'], formerPlayers: ['sub1'] });
    state = run(state, revertEvent(state, { eventId: first.id }, council()));
    expect(state.teams[0].players).toEqual(['T1a', 'T1b']);
    expect(state.skipped).toEqual([]);
    expect(state.standby).toEqual(['sub2']);
  });

  it('a team that was withdrawn for being short of a player stays when that player was never in it', () => {
    let state = adv(started(4));
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'sub1' }, council()));
    const swap = lastEvent(state);
    state = run(state, withdrawPlayer(state, { playerId: 'sub1' }, council()));
    state = run(state, withdrawTeam(state, { teamId: 'T1', shortOf: 'sub1' }, council()));
    expect(state.teams[0].withdrawn).toBe(true);
    state = run(state, revertEvent(state, { eventId: swap.id }, council()));
    expect(state.teams[0]).toMatchObject({ players: ['T1a', 'T1b'], withdrawn: false });
    expect(state.standby).toEqual(['sub2']);
  });

  it('puts somebody on standby who is not part of it, while that is of use', () => {
    let state = adv(started(4));
    expect(errorCode(admitToStandby(state, { playerId: 'T1a' }, council()))).toBe('playerAlreadyInTeam');
    expect(errorCode(admitToStandby(state, { playerId: 'sub1' }, council()))).toBe('playerAlreadyInTeam');
    expect(errorCode(admitToStandby(state, { playerId: 'late' }, player('late')))).toBe('notAllowed');
    state = run(state, admitToStandby(state, { playerId: 'late' }, council()));
    const admitted = lastEvent(state);
    expect(state.standby).toEqual(['sub1', 'sub2', 'late']);
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'late' }, council()));
    const swapped = state;
    // In a log from before the council decided about every place.
    state = run(state, oldRevert(state, admitted.id));
    // The place they got by it goes to the next one: who was replaced stays out.
    expect(state.teams[0]).toMatchObject({ players: ['sub1', 'T1b'], formerPlayers: ['T1a'], withdrawn: false });
    expect(state.standby).toEqual(['sub2']);
    expect(state.skipped).toEqual([]);
    expect(errorCode(substitutePlayer(state, { teamId: 'T1', out: 'sub1', in: 'late' }, council()))).toBe(
      'unknownPlayer',
    );
    // The undo of the undo.
    state = run(state, revertEvent(state, { eventId: lastEvent(state).id }, council()));
    expect(state.teams[0].players).toEqual(['late', 'T1b']);
    expect(state.standby).toEqual(['sub1', 'sub2']);

    // Now: the place is open, and nobody gets it by themselves.
    state = run(swapped, revertEvent(swapped, { eventId: admitted.id }, council(T0 + 9)));
    expect(state.teams[0]).toMatchObject({ players: ['T1b'], formerPlayers: ['T1a'], withdrawn: false });
    expect(state.teams[0].shortSince).toEqual({ eventId: lastEvent(state).id, at: T0 + 9 });
    expect(state.standby).toEqual(['sub1', 'sub2']);
    expect(activeEncounters(state).map(({ encounter }) => encounter.id)).toEqual(['weekly:r1m2']);
    state = run(state, fillPlace(state, { teamId: 'T1', playerId: 'sub2' }, council()));
    expect(state.teams[0].players).toEqual(['T1b', 'sub2']);
    expect(state.teams[0].shortSince).toBeUndefined();
    expect(state.standby).toEqual(['sub1']);
    expect(replay(state.config, state.events)).toEqual(state);
  });

  it('a place that is open is filled by the council alone, and everything about it can be undone in any order', () => {
    let state = adv(started(4));
    expect(errorCode(fillPlace(state, { teamId: 'T1', playerId: 'sub1' }, council()))).toBe('teamFull');
    state = run(state, withdrawPlayer(state, { playerId: 'T1a' }, player('T1a', T0 + 5)));
    const left = lastEvent(state);
    expect(state.teams[0]).toMatchObject({ players: ['T1b'], withdrawn: false });
    expect(state.teams[0].shortSince).toEqual({ eventId: left.id, at: T0 + 5 });
    expect(encountersWaitingForPlayers(state).map(({ id }) => id)).toEqual(['weekly:r1m1']);
    expect(nextActionFor(state, 'T1b')).toMatchObject({ kind: 'waitForPlayer', shortTeamId: 'T1' });
    expect(nextActionFor(state, 'T4a')).toMatchObject({ kind: 'waitForPlayer', shortTeamId: 'T1' });
    for (const ctx of [player('sub1'), system()]) {
      expect(errorCode(fillPlace(state, { teamId: 'T1', playerId: 'sub1' }, ctx))).toBe('notAllowed');
    }
    expect(errorCode(fillPlace(state, { teamId: 'T9', playerId: 'sub1' }, council()))).toBe('unknownTeam');
    expect(errorCode(fillPlace(state, { teamId: 'T1', playerId: 'T2a' }, council()))).toBe('playerAlreadyInTeam');
    expect(errorCode(fillPlace(state, { teamId: 'T1', playerId: 'T1a' }, council()))).toBe('unknownPlayer');

    state = run(state, fillPlace(state, { teamId: 'T1', playerId: 'sub1' }, council()));
    const filled = lastEvent(state);
    expect(state.teams[0].players).toEqual(['T1b', 'sub1']);
    // The withdrawal is undone: the player has the place, who got it waits again.
    let back = run(state, revertEvent(state, { eventId: left.id }, council()));
    expect(back.teams[0].players).toEqual(['T1a', 'T1b']);
    expect(back.standby).toEqual(['sub1', 'sub2']);
    back = run(back, revertEvent(back, { eventId: lastEvent(back).id }, council()));
    expect(back.teams[0].players).toEqual(['T1b', 'sub1']);
    // Only the filling is undone: open since the player left, as before.
    state = run(state, revertEvent(state, { eventId: filled.id }, council()));
    expect(state.teams[0].shortSince?.eventId).toBe(left.id);
    expect(state.standby).toEqual(['sub1', 'sub2']);
  });

  it('who filled a place and is taken back leaves it open from then on, not from the beginning', () => {
    let state = adv(started(4));
    state = run(state, admitToStandby(state, { playerId: 'late' }, council()));
    const admitted = lastEvent(state);
    state = run(state, withdrawPlayer(state, { playerId: 'T1a' }, council(T0 + 1)));
    state = run(state, fillPlace(state, { teamId: 'T1', playerId: 'late' }, council(T0 + 2)));
    state = playRound(state, 1, ['A', 'A']);
    state = run(state, revertEvent(state, { eventId: admitted.id }, council(T0 + 9)));
    expect(encounterOutcome(state.encounters['weekly:r1m1'])).toMatchObject({ winner: 'A', by: 'games' });
    expect(state.teams[0]).toMatchObject({ players: ['T1b'], withdrawn: false });
    expect(state.teams[0].shortSince).toEqual({ eventId: lastEvent(state).id, at: T0 + 9 });
    expect(state.standby).toEqual(['sub1', 'sub2']);
    state = run(state, revertEvent(state, { eventId: lastEvent(state).id }, council()));
    expect(state.teams[0].players).toEqual(['T1b', 'late']);
    expect(state.teams[0].shortSince).toBeUndefined();
  });

  it('in an old log: without a standby player the team is out when the one who came for a removed player is taken back', () => {
    let state = adv(started(4));
    for (const playerId of ['sub1', 'sub2']) state = run(state, withdrawPlayer(state, { playerId }, council()));
    state = run(state, admitToStandby(state, { playerId: 'late' }, council()));
    const admitted = lastEvent(state);
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'late' }, council()));
    const swap = lastEvent(state);
    const inFavour = state;
    state = playRound(state, 1, ['A', 'A']);
    state = run(state, oldRevert(state, admitted.id));
    expect(state.teams[0]).toMatchObject({ players: ['T1b'], withdrawn: true });
    // What was played stays played; only what is still open is forfeited, and that by the undo.
    expect(encounterOutcome(state.encounters['weekly:r1m1'])).toMatchObject({ winner: 'A', by: 'games' });
    let open = run(inFavour, oldRevert(inFavour, admitted.id));
    expect(state.encounters['weekly:r1m1'].forfeit).toBeNull();
    expect(open.encounters['weekly:r1m1'].forfeit).toMatchObject({ by: 'A', eventId: lastEvent(open).id });
    // Taking back the removal as well brings the player back, and the team with them.
    open = run(open, revertEvent(open, { eventId: swap.id }, council()));
    expect(open.teams[0]).toMatchObject({ players: ['T1a', 'T1b'], withdrawn: false });
    expect(open.encounters['weekly:r1m1'].forfeit).toBeNull();
  });

  it('in an old log: a removed player who was brought in again is out when that is taken back', () => {
    let state = adv(started(4));
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'sub1' }, council()));
    state = run(state, withdrawPlayer(state, { playerId: 'sub2' }, council()));
    state = run(state, admitToStandby(state, { playerId: 'T1a' }, council()));
    const admitted = lastEvent(state);
    state = run(state, substitutePlayer(state, { teamId: 'T2', out: 'T2a', in: 'T1a' }, council()));
    state = run(state, oldRevert(state, admitted.id));
    expect(state.teams[1]).toMatchObject({ players: ['T2b'], withdrawn: true });
  });

  it('substitutes and removes players', () => {
    let state = adv(started(4));
    expect(errorCode(substitutePlayer(state, { teamId: 'T1', out: 'T2a', in: 'sub1' }, council()))).toBe(
      'playerNotInTeam',
    );
    expect(errorCode(substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'T2a' }, council()))).toBe(
      'playerAlreadyInTeam',
    );
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'sub1' }, council()));
    expect(nextActionFor(state, 'sub1')).toMatchObject({ kind: 'play', teamId: 'T1' });
    expect(nextActionFor(state, 'T1a')).toEqual({ kind: 'notEnrolled' });
    expect(nextActionFor(state, 'sub2')).toEqual({ kind: 'standby' });

    expect(errorCode(withdrawPlayer(state, { playerId: 'T2a' }, player('T2b')))).toBe('notAllowed');
    expect(errorCode(withdrawPlayer(state, { playerId: 'ghost' }, council()))).toBe('unknownPlayer');
    state = run(state, withdrawPlayer(state, { playerId: 'T2a' }, player('T2a')));
    state = run(state, withdrawPlayer(state, { playerId: 'sub2' }, council()));
    expect(state.teams[1]).toMatchObject({ players: ['T2b'], formerPlayers: ['T2a'], withdrawn: false });
    expect(state.standby).toEqual([]);
  });

  it('adds and drops Swiss rounds within the limits', () => {
    let state = adv(started(8));
    expect(totalRounds(state)).toBe(4);
    for (let i = 0; i < 3; i++) state = run(state, addSwissRound(state, {}, council()));
    expect(totalRounds(state)).toBe(7);
    expect(errorCode(addSwissRound(state, {}, council()))).toBe('roundLimit');
    for (let i = 0; i < 6; i++) state = run(state, dropSwissRound(state, {}, council()));
    expect(totalRounds(state)).toBe(1);
    // Round 1 is paired: it cannot be dropped.
    expect(errorCode(dropSwissRound(state, {}, council()))).toBe('roundLimit');
    state = playRound(state, 1, ['A', 'A', 'A', 'A']);
    state = adv(state);
    expect(getPhase(state)).toBe('final');
    expect(errorCode(addSwissRound(state, {}, council()))).toBe('wrongPhase');

    expect(errorCode(addSwissRound(adv(started(4)), {}, council()))).toBe('notSwiss');
  });

  it('pauses: nothing new starts, running games can still be reported', () => {
    let state = adv(started(4));
    state = run(state, pause(state, { reason: 'server down' }, council()));
    expect(errorCode(pause(state, {}, council()))).toBe('paused');
    expect(activeEncounters(state)).toEqual([]);
    expect(nextActionFor(state, 'T1a')).toEqual({ kind: 'paused', teamId: 'T1' });
    expect(errorCode(startGame(state, { encounterId: 'weekly:r1m1' }, system()))).toBe('paused');
    state = playRound(state, 1, ['A', 'A']);
    expect(errorCode(advance(state, system()))).toBe('paused');
    state = run(state, resume(state, {}, council()));
    expect(errorCode(resume(state, {}, council()))).toBe('notPaused');
    expect(advance(state, system()).ok).toBe(true);
  });

  it('records no-shows without any effect on the tournament', () => {
    let state = adv(started(4));
    expect(errorCode(recordNoShow(state, { kind: 'missedReadyUp' }, system()))).toBe('invalidInput');
    expect(errorCode(recordNoShow(state, { kind: 'missedReadyUp', teamId: 'T9' }, system()))).toBe('unknownTeam');
    const before = getStandings(state);
    state = run(
      state,
      recordNoShow(
        state,
        { kind: 'missedReadyUp', teamId: 'T3', playerId: 'T3a', encounterId: 'weekly:r1m2', note: 'afk' },
        system(T0 + 5),
      ),
    );
    expect(state.noShows).toEqual([
      {
        eventId: lastEvent(state).id,
        at: T0 + 5,
        kind: 'missedReadyUp',
        teamId: 'T3',
        playerId: 'T3a',
        encounterId: 'weekly:r1m2',
        note: 'afk',
      },
    ]);
    expect(getStandings(state)).toEqual(before);
    state = run(state, revertEvent(state, { eventId: lastEvent(state).id }, council()));
    expect(state.noShows).toEqual([]);
  });
});

describe('wins without play in the standings', () => {
  const row = (state: TournamentState, teamId: string) => getStandings(state).find((entry) => entry.teamId === teamId)!;

  it('counts a forfeit as the narrowest win of the best-of, keeping what the loser had won', () => {
    // Best-of-3: T4 leads T1 1-0 and then forfeits.
    let state = adv(started(4, { base: { bestOf: 3, maxDurationMinutes: 240 } }));
    expect(pairs(state, 1)).toEqual(['T1-T4', 'T2-T3']);
    state = run(
      state,
      reportGame(state, { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'B', score: { a: 3, b: 10 } }, system()),
    );
    state = run(state, forfeitEncounter(state, { encounterId: 'weekly:r1m1', by: 'B' }, council()));
    expect(row(state, 'T1')).toMatchObject({ points: 1, gamesWon: 2, gamesLost: 1, gameDiff: 1, scoreDiff: -7 });
    expect(row(state, 'T4')).toMatchObject({ points: 0, gamesWon: 1, gamesLost: 2, gameDiff: -1, scoreDiff: 7 });
    // T2 wins 2-0 and then is disqualified: T3 wins 2-1, T2 keeps one game at most.
    state = report(report(state, 'weekly:r1m2', 1, 'A'), 'weekly:r1m2', 2, 'A');
    expect(row(state, 'T2')).toMatchObject({ points: 1, gameDiff: 2 });
    state = run(state, forfeitEncounter(state, { encounterId: 'weekly:r1m2', by: 'A' }, council()));
    expect(row(state, 'T3')).toMatchObject({ points: 1, gamesWon: 2, gamesLost: 1 });
    expect(row(state, 'T2')).toMatchObject({ points: 0, gamesWon: 1, gamesLost: 2 });
    // A forfeit without any game is 2-0; a double forfeit counts nothing for anybody.
    state = adv(state);
    const [first, second] = state.rounds[1].encounterIds;
    const before = { a: row(state, state.encounters[first].teamA), b: row(state, state.encounters[first].teamB!) };
    state = run(state, forfeitEncounter(state, { encounterId: first, by: 'A' }, council()));
    expect(row(state, state.encounters[first].teamB!).gameDiff).toBe(before.b.gameDiff + 2);
    expect(row(state, state.encounters[first].teamA).gameDiff).toBe(before.a.gameDiff - 2);
    const untouched = row(state, state.encounters[second].teamA);
    state = report(state, second, 1, 'A');
    state = run(state, forfeitEncounter(state, { encounterId: second, by: 'both' }, council()));
    expect(row(state, state.encounters[second].teamA)).toMatchObject({
      losses: untouched.losses + 1,
      gamesWon: untouched.gamesWon,
      gamesLost: untouched.gamesLost,
    });
  });

  it('does not let the bye decide a tie on game difference', () => {
    // Five teams, best-of-1: after round 1 T5 has the bye, T1 and T2 a 1-0 each.
    let state = adv(started(5));
    state = playRound(state, 1, ['A', 'A']);
    const rows = getStandings(state);
    expect(rows.slice(0, 3).map((entry) => [entry.teamId, entry.points, entry.gameDiff])).toEqual([
      ['T1', 1, 1],
      ['T2', 1, 1],
      ['T5', 1, 1],
    ]);
    expect(rows[2].decidedBy).toBe('seed');
    // In a round of best-of-3 encounters the bye is a 2-0.
    const bestOf3 = adv(started(5, { base: { bestOf: 3 } }));
    expect(row(bestOf3, 'T5')).toMatchObject({ byes: 1, gamesWon: 2, gamesLost: 0 });
  });
});

describe('cancelling the tournament', () => {
  it('ends it without a ranking, refuses everything but a revert, and a revert continues where it was', () => {
    let state = adv(started(4));
    state = report(state, 'weekly:r1m1', 1, 'A');
    const before = state;
    expect(errorCode(cancelTournament(state, {}, system()))).toBe('notAllowed');
    expect(errorCode(cancelTournament(state, {}, player('T1a')))).toBe('notAllowed');
    state = run(state, cancelTournament(state, { reason: 'server outage' }, council(T0 + MINUTE)));
    const cancellation = lastEvent(state).id;
    expect(state.cancelled).toEqual({ at: T0 + MINUTE, eventId: cancellation, reason: 'server outage' });
    expect(getPhase(state)).toBe('cancelled');
    expect(isCancelled(state)).toBe(true);
    expect(isComplete(state)).toBe(false);
    expect(getFinalRanking(state)).toBeNull();
    expect(activeEncounters(state)).toEqual([]);
    expect(nextActionFor(state, 'T2a')).toEqual({ kind: 'cancelled', teamId: 'T2' });
    expect(getSchedule(state, T0)!.entries.map((entry) => entry.kind)).toEqual(['round']);
    // What was played is still there.
    expect(getStandings(state)[0]).toMatchObject({ teamId: 'T1', points: 1 });

    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    const refused = [
      reportGame(state, { encounterId: 'weekly:r1m2', gameNumber: 1, winner: 'A' }, system()),
      startGame(state, { encounterId: 'weekly:r1m2' }, system()),
      withdrawTeam(state, { teamId: 'T1' }, player('T1a')),
      withdrawPlayer(state, { playerId: 'T1a' }, player('T1a')),
      forfeitEncounter(state, { encounterId: 'weekly:r1m2', by: 'A' }, council()),
      overrideGame(state, { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'B' }, council()),
      changeSettings(state, { patch: { bestOf: 3 } }, council()),
      pause(state, {}, council()),
      recordNoShow(state, { kind: 'other', teamId: 'T1' }, system()),
      cancelTournament(state, {}, council()),
    ];
    expect(refused.map(errorCode)).toEqual(refused.map(() => 'cancelled'));

    state = run(state, revertEvent(state, { eventId: cancellation }, council()));
    expect(derived({ ...state, reverted: [] })).toEqual(derived(before));
    expect(getPhase(state)).toBe('rounds');
    // The revert of the revert cancels it again.
    const again = run(state, revertEvent(state, { eventId: lastEvent(state).id }, council()));
    expect(getPhase(again)).toBe('cancelled');
    // Played on, and then the old revert is taken back after all: cancelled, with everything that was played.
    state = report(state, 'weekly:r1m2', 1, 'A');
    state = adv(state);
    const late = run(state, revertEvent(state, { eventId: state.events[state.events.length - 4].id }, council()));
    expect(getPhase(late)).toBe('cancelled');
    expect(late.rounds).toHaveLength(2);
    expect(late.skipped).toEqual([]);
  });

  it('is possible before the start and after the end', () => {
    const fresh = createTournament(makeConfig());
    const early = run(fresh, cancelTournament(fresh, {}, council()));
    expect(getPhase(early)).toBe('cancelled');
    expect(errorCode(finaliseTeams(early, { teams: makeTeams(4) }, system()))).toBe('cancelled');

    let state = started(4);
    for (let round = 1; round <= 3; round++) state = playRound(adv(state), round, ['A', 'A']);
    state = adv(state);
    state = report(state, 'weekly:final', 1, 'A');
    state = report(state, 'weekly:final', 2, 'A');
    const ranking = getFinalRanking(state);
    expect(ranking).not.toBeNull();
    state = run(state, cancelTournament(state, { reason: 'cheating all over' }, council()));
    expect(getFinalRanking(state)).toBeNull();
    state = run(state, revertEvent(state, { eventId: lastEvent(state).id }, council()));
    expect(getFinalRanking(state)).toEqual(ranking);
  });
});

describe('reinstating a player', () => {
  it('brings a player who left back into the team, if there is room', () => {
    let state = adv(started(4));
    state = run(state, withdrawPlayer(state, { playerId: 'T1a' }, player('T1a')));
    expect(state.teams[0]).toMatchObject({ players: ['T1b'], formerPlayers: ['T1a'] });
    expect(errorCode(reinstatePlayer(state, { playerId: 'T1a' }, player('T1a')))).toBe('notAllowed');
    expect(errorCode(reinstatePlayer(state, { playerId: 'T1a' }, system()))).toBe('notAllowed');
    expect(errorCode(reinstatePlayer(state, { playerId: 'T1b' }, council()))).toBe('playerAlreadyInTeam');
    expect(errorCode(reinstatePlayer(state, { playerId: 'nobody' }, council()))).toBe('unknownPlayer');
    expect(errorCode(reinstatePlayer(state, { playerId: 'T1a', teamId: 'T2' }, council()))).toBe('playerNotInTeam');
    expect(errorCode(reinstatePlayer(state, { playerId: 'T1a', teamId: 'T9' }, council()))).toBe('unknownTeam');
    state = run(state, reinstatePlayer(state, { playerId: 'T1a', reason: 'misclick' }, council()));
    expect(state.teams[0]).toMatchObject({ players: ['T1b', 'T1a'], formerPlayers: [] });
    expect(lastEvent(state)).toMatchObject({ type: 'playerReinstated', teamId: 'T1', playerId: 'T1a' });
    const reverted = run(state, revertEvent(state, { eventId: lastEvent(state).id }, council()));
    expect(reverted.teams[0]).toMatchObject({ players: ['T1b'], formerPlayers: ['T1a'] });

    // Substituted out: the place is taken.
    state = run(state, substitutePlayer(state, { teamId: 'T2', out: 'T2a', in: 'sub1' }, council()));
    expect(errorCode(reinstatePlayer(state, { playerId: 'T2a' }, council()))).toBe('teamFull');
    state = run(state, withdrawPlayer(state, { playerId: 'sub1' }, council()));
    state = run(state, reinstatePlayer(state, { playerId: 'T2a' }, council()));
    expect(state.teams[1]).toMatchObject({ players: ['T2b', 'T2a'], formerPlayers: ['sub1'] });
    // A substitute who left standby was never in a team: revert the withdrawal instead.
    state = run(state, withdrawPlayer(state, { playerId: 'sub2' }, player('sub2')));
    expect(errorCode(reinstatePlayer(state, { playerId: 'sub2' }, council()))).toBe('unknownPlayer');
  });

  it('asks which team when the player was in several, and never overfills a team through reverts', () => {
    let state = adv(started(4));
    const c = council();
    state = run(state, withdrawPlayer(state, { playerId: 'T1a' }, c));
    state = run(state, substitutePlayer(state, { teamId: 'T2', out: 'T2a', in: 'T1a' }, c));
    state = run(state, withdrawPlayer(state, { playerId: 'T1a' }, c));
    expect(errorCode(reinstatePlayer(state, { playerId: 'T1a' }, c))).toBe('invalidInput');
    state = run(state, reinstatePlayer(state, { playerId: 'T1a', teamId: 'T1' }, c));
    expect(state.teams[0].players).toEqual(['T1b', 'T1a']);
    expect(state.teams[1].players).toEqual(['T2b']);

    // T3: a leaves, b is replaced by c; b comes back, that is reverted, a comes back, the revert is reverted.
    state = run(state, withdrawPlayer(state, { playerId: 'T3a' }, c));
    state = run(state, substitutePlayer(state, { teamId: 'T3', out: 'T3b', in: 'sub1' }, c));
    state = run(state, reinstatePlayer(state, { playerId: 'T3b' }, c));
    state = run(state, revertEvent(state, { eventId: lastEvent(state).id }, c));
    const revert = lastEvent(state).id;
    state = run(state, reinstatePlayer(state, { playerId: 'T3a' }, c));
    state = run(state, revertEvent(state, { eventId: revert }, c));
    expect(state.teams[2].players).toEqual(['sub1', 'T3b']);
    expect(state.skipped).toEqual([{ eventId: state.events[state.events.length - 2].id, code: 'teamFull' }]);
  });
});

describe('applyEvent and replay', () => {
  it('rejects events that do not apply, with a typed error and without touching the state', () => {
    const state = adv(started(4));
    const base = { at: T0, actor: 'system', role: 'system' as const };
    const cases: Array<[TournamentEvent, string]> = [
      [{ ...base, id: 'e1', type: 'paused' }, 'duplicateEventId'],
      [
        { ...base, id: 'x1', type: 'gameReported', encounterId: 'nope', gameNumber: 1, winner: 'A' },
        'unknownEncounter',
      ],
      [
        { ...base, id: 'x2', type: 'gameReported', encounterId: 'weekly:r1m1', gameNumber: 2, winner: 'A' },
        'invalidGameNumber',
      ],
      [{ ...base, id: 'x3', type: 'roundPaired', round: 3, encounters: [], scheduledStart: T0 }, 'outOfSequence'],
      [{ ...base, id: 'x4', type: 'teamWithdrawn', teamId: 'T9' }, 'unknownTeam'],
      [{ ...base, id: 'x5', type: 'resumed' }, 'notPaused'],
      [{ ...base, id: 'x6', type: 'eventReverted', targetId: 'e3' }, 'notRevertible'],
      [{ ...base, id: 'x7', type: 'eventReverted', targetId: 'zzz' }, 'unknownEvent'],
      [{ ...base, id: 'x8', type: 'swissRoundAdded' }, 'notSwiss'],
    ];
    for (const [event, code] of cases) {
      const result = applyEvent(state, event);
      expect(result.ok ? 'ok' : result.error.code).toBe(code);
    }
  });

  it('never throws on a log with nonsense in it: what does not apply is listed as skipped', () => {
    const state = report(adv(started(4)), 'weekly:r1m1', 1, 'A');
    const base = { at: T0, actor: 'x', role: 'council' as const };
    const junk: TournamentEvent[] = [
      { ...base, id: 'j1', type: 'eventReverted', targetId: 'missing' },
      { ...base, id: 'j2', type: 'teamReinstated', teamId: 'T1' },
      { ...base, id: 'e1', type: 'paused' },
      { ...base, id: 'j3', type: 'gameOverridden', encounterId: 'weekly:r1m2', gameNumber: 1, winner: 'A' },
    ];
    const replayed = replay(state.config, [...state.events, ...junk]);
    expect(replayed.skipped).toEqual([
      { eventId: 'j1', code: 'unknownEvent' },
      { eventId: 'j2', code: 'notWithdrawn' },
      { eventId: 'e1', code: 'duplicateEventId' },
      { eventId: 'j3', code: 'gameNotReported' },
    ]);
    expect({ ...replayed, events: undefined, skipped: undefined }).toEqual({
      ...state,
      events: undefined,
      skipped: undefined,
    });
  });
});

describe('who plays now', () => {
  it('respects the server limit, keeps running encounters and tells every player what to do', () => {
    let state = adv(started(6, { base: { maxParallelEncounters: 2 } }), T0);
    expect(activeEncounters(state, T0).map((entry) => entry.encounter.id)).toEqual(['weekly:r1m1', 'weekly:r1m2']);
    // Two servers for three encounters: rounds take twice as long, so it is Swiss. Round 1: T1 v T4, T2 v T5, T3 v T6.
    expect(state.layout!.plan).toMatchObject({ format: 'swiss', rounds: 3 });
    const sideOfT1 = state.encounters['weekly:r1m1'].teamA === 'T1' ? 'A' : 'B';
    expect(nextActionFor(state, 'T1a', T0)).toEqual({
      kind: 'play',
      teamId: 'T1',
      encounterId: 'weekly:r1m1',
      opponentId: 'T4',
      side: sideOfT1,
      gameNumber: 1,
    });
    expect(nextActionFor(state, 'T4b', T0)).toMatchObject({
      kind: 'play',
      side: sideOfT1 === 'A' ? 'B' : 'A',
      opponentId: 'T1',
    });
    expect(nextActionFor(state, 'T3a', T0)).toEqual({
      kind: 'waitForServer',
      teamId: 'T3',
      encounterId: 'weekly:r1m3',
      opponentId: 'T6',
    });
    expect(nextActionFor(state, 'nobody', T0)).toEqual({ kind: 'notEnrolled' });

    state = run(state, startGame(state, { encounterId: 'weekly:r1m2' }, system()));
    state = report(state, 'weekly:r1m1', 1, 'A');
    // The freed server goes to the waiting encounter; the running one stays first.
    expect(activeEncounters(state, T0).map((entry) => [entry.encounter.id, entry.gameInProgress])).toEqual([
      ['weekly:r1m2', true],
      ['weekly:r1m3', false],
    ]);
    expect(nextActionFor(state, 'T1a', T0)).toEqual({ kind: 'waitForNextRound', teamId: 'T1' });

    state = report(state, 'weekly:r1m2', 1, 'A');
    state = report(state, 'weekly:r1m3', 1, 'A');
    state = adv(state, T0 + 20 * MINUTE);
    // The next round is paired but starts after the break.
    expect(activeEncounters(state, T0 + 21 * MINUTE)).toEqual([]);
    expect(nextActionFor(state, 'T1a', T0 + 21 * MINUTE)).toMatchObject({
      kind: 'waitForRoundStart',
      startsAt: T0 + 25 * MINUTE,
    });
    expect(activeEncounters(state, T0 + 25 * MINUTE)).toHaveLength(2);
  });

  it('tells the teams that are not in the final that they are done', () => {
    let state = started(4);
    expect(nextActionFor(state, 'T1a')).toEqual({ kind: 'waitForNextRound', teamId: 'T1' });
    for (let round = 1; round <= 3; round++) state = playRound(adv(state), round, ['A', 'A']);
    state = adv(state);
    // Final: T3 v T1. T4 and T2 have one win each, T4 beat T2.
    expect(nextActionFor(state, 'T4a')).toEqual({ kind: 'finished', teamId: 'T4', rank: 3 });
    expect(nextActionFor(state, 'T1a')).toMatchObject({ kind: 'play', encounterId: 'weekly:final', gameNumber: 1 });
    state = report(state, 'weekly:final', 1, 'B');
    state = report(state, 'weekly:final', 2, 'B');
    expect(nextActionFor(state, 'T1a')).toEqual({ kind: 'finished', teamId: 'T1', rank: 1 });
    expect(nextActionFor(state, 'T3b')).toEqual({ kind: 'finished', teamId: 'T3', rank: 2 });
  });

  it('says waitForStart before the layout is frozen', () => {
    let state = deepFreeze(createTournament(makeConfig()));
    state = run(state, finaliseTeams(state, { teams: makeTeams(4), standby: ['s1'] }, system()));
    expect(nextActionFor(state, 'T1a')).toEqual({ kind: 'waitForStart', teamId: 'T1' });
    expect(nextActionFor(state, 's1')).toEqual({ kind: 'standby' });
  });
});

describe('getSchedule', () => {
  it('estimates rounds, final and end before the start', () => {
    const state = started(4);
    const schedule = getSchedule(state, T0)!;
    expect(
      schedule.entries.map((entry) => [
        entry.kind,
        entry.round,
        entry.status,
        (entry.start - T0) / MINUTE,
        (entry.end - T0) / MINUTE,
      ]),
    ).toEqual([
      ['round', 1, 'upcoming', 0, 14],
      ['round', 2, 'upcoming', 19, 33],
      ['round', 3, 'upcoming', 38, 52],
      ['final', null, 'upcoming', 57, 91],
    ]);
    expect(schedule.estimatedEnd).toBe(T0 + 91 * MINUTE);
  });

  it('uses real times for what was played and moves the rest', () => {
    let state = adv(started(4), T0);
    state = report(state, 'weekly:r1m1', 1, 'A', T0 + 8 * MINUTE);
    // Round 1 is still running at minute 9: it is expected to take its 14 minutes.
    expect(getSchedule(state, T0 + 9 * MINUTE)!.entries[0]).toEqual({
      kind: 'round',
      round: 1,
      status: 'running',
      start: T0,
      end: T0 + 14 * MINUTE,
    });
    state = report(state, 'weekly:r1m2', 1, 'A', T0 + 9 * MINUTE);
    // Done after 9 minutes: everything moves 5 minutes forward.
    const early = getSchedule(state, T0 + 9 * MINUTE)!;
    expect(early.entries[0]).toMatchObject({ status: 'done', end: T0 + 9 * MINUTE });
    expect((early.estimatedEnd - T0) / MINUTE).toBe(86);

    state = adv(state, T0 + 9 * MINUTE);
    const paired = getSchedule(state, T0 + 10 * MINUTE)!;
    expect(paired.entries[1]).toEqual({
      kind: 'round',
      round: 2,
      status: 'running',
      start: T0 + 14 * MINUTE,
      end: T0 + 28 * MINUTE,
    });
    expect((paired.estimatedEnd - T0) / MINUTE).toBe(86);
  });

  it('previews the layout before the freeze and has nothing without enough teams', () => {
    let state = deepFreeze(createTournament(makeConfig()));
    expect(getSchedule(state, T0)).toBeNull();
    state = run(state, finaliseTeams(state, { teams: makeTeams(8) }, system()));
    const schedule = getSchedule(state, T0)!;
    expect(schedule).toMatchObject({ format: 'swiss', rounds: 4, estimatedEnd: T0 + 110 * MINUTE });
  });
});

describe('drawn games (allowDraws)', () => {
  const draws = { base: { allowDraws: true } };
  const reportDraw = (state: TournamentState, encounterId: string, gameNumber: number) =>
    run(state, reportGame(state, { encounterId, gameNumber, winner: 'draw' }, system()));

  it('are refused unless the setting is on, and always in the final', () => {
    const off = adv(started(4));
    expect(errorCode(reportGame(off, { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'draw' }, system()))).toBe(
      'drawNotAllowed',
    );

    let state = started(4, draws);
    for (let round = 1; round <= 3; round++) state = playRound(adv(state), round, ['A', 'A']);
    state = adv(state);
    expect(errorCode(reportGame(state, { encounterId: 'weekly:final', gameNumber: 1, winner: 'draw' }, system()))).toBe(
      'drawNotAllowed',
    );
    state = report(state, 'weekly:final', 1, 'A');
    expect(
      errorCode(overrideGame(state, { encounterId: 'weekly:final', gameNumber: 1, winner: 'draw' }, council())),
    ).toBe('drawNotAllowed');
  });

  it('make a drawn best-of-1 half a win for both teams', () => {
    let state = adv(started(4, draws));
    expect(
      errorCode(
        reportGame(
          state,
          { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'draw', score: { a: 3, b: 2 } },
          system(),
        ),
      ),
    ).toBe('scoreContradictsWinner');
    state = run(
      state,
      reportGame(state, { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'draw', score: { a: 3, b: 3 } }, system()),
    );
    expect(encounterOutcome(state.encounters['weekly:r1m1'])).toMatchObject({
      decided: true,
      drawn: true,
      winner: null,
      by: 'games',
      gamesDrawn: 1,
    });
    // The same draw again is a no-op, a winner now is a conflict.
    expect(reportGame(state, { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'draw' }, system())).toEqual({
      ok: true,
      events: [],
    });
    expect(errorCode(reportGame(state, { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'A' }, system()))).toBe(
      'conflictingResult',
    );

    state = report(state, 'weekly:r1m2', 1, 'A');
    // T2 won, T1 and T4 drew (T1 ahead on seed, they are level head-to-head), T3 lost.
    expect(getStandings(state).map((row) => [row.teamId, row.points, row.wins, row.draws, row.losses])).toEqual([
      ['T2', 1, 1, 0, 0],
      ['T1', 0.5, 0, 1, 0],
      ['T4', 0.5, 0, 1, 0],
      ['T3', 0, 0, 0, 1],
    ]);
    // The round is complete: the tournament moves on.
    state = adv(state);
    expect(state.rounds).toHaveLength(2);
  });

  it('count half a game each in a best-of-3, which can end drawn', () => {
    const start = adv(started(4, { base: { allowDraws: true, bestOf: 3, maxDurationMinutes: 300 } }));
    const id = 'weekly:r1m1';

    // Win + draw is 1.5 of 3: not decided yet. Another draw makes it 2:1.
    let state = reportDraw(report(start, id, 1, 'A'), id, 2);
    expect(encounterOutcome(state.encounters[id]).decided).toBe(false);
    state = reportDraw(state, id, 3);
    expect(encounterOutcome(state.encounters[id])).toMatchObject({
      decided: true,
      winner: 'A',
      gamesA: 1,
      gamesDrawn: 2,
    });

    // One win each and a draw: level after all three games.
    state = reportDraw(report(report(start, id, 1, 'A'), id, 2, 'B'), id, 3);
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ decided: true, drawn: true, winner: null });
    expect(errorCode(reportGame(state, { encounterId: id, gameNumber: 4, winner: 'A' }, system()))).toBe(
      'invalidGameNumber',
    );

    // Two wins decide it after two games, as always.
    state = report(report(start, id, 1, 'B'), id, 2, 'B');
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ decided: true, winner: 'B' });

    // The council can correct a game to a draw: 2:0 becomes 1.5:0.5 with one game to play.
    state = run(state, overrideGame(state, { encounterId: id, gameNumber: 2, winner: 'draw' }, council()));
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ decided: false, gamesB: 1, gamesDrawn: 1 });
  });
});
