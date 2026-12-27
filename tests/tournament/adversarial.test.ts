import {
  acknowledgeWarning,
  activeEncounters,
  activeTeams,
  addSwissRound,
  admitToStandby,
  advance,
  allEncounters,
  applyEvent,
  applyEvents,
  cancelTournament,
  changeSettings,
  chunkLines,
  CommandResult,
  computeStandings,
  createRng,
  createTournament,
  dropSwissRound,
  encounterOutcome,
  EncounterState,
  explainRanking,
  finaliseTeams,
  forfeitEncounter,
  formatCurrentEncounters,
  formatFinal,
  formatRankingReason,
  formatRounds,
  formatSchedule,
  formatStandings,
  freezeLayout,
  GameScore,
  getFinalRanking,
  getPhase,
  getSchedule,
  getStandings,
  getWarnings,
  inlineName,
  isComplete,
  MAX_REASON_LENGTH,
  MAX_TEAM_NAME_LENGTH,
  nextActionFor,
  nextGameNumber,
  openEncounters,
  overrideGame,
  pairKey,
  pairSwissRound,
  pause,
  plainName,
  recordNoShow,
  reinstatePlayer,
  reinstateTeam,
  replay,
  reportGame,
  ReportGameInput,
  resume,
  REVERTIBLE_EVENT_TYPES,
  revertEvent,
  Rng,
  SettingsOverrides,
  SettingsTarget,
  Side,
  sideOf,
  startGame,
  substitutePlayer,
  SwissEntry,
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
  player,
  run,
  settleShort,
  started,
  system,
  T0,
} from './helpers';

/*
 * Red team: a malicious or careless participant, a buggy caller (duplicated, reordered, stale and concurrent
 * submissions) and council mistakes that must stay recoverable.
 *
 * A plain `it` is a defence that holds. An attack that succeeded is written as the DESIRED behaviour; it was an
 * `it.failing` until the fix landed, and is marked "(was an attack)".
 */

const json = (value: unknown): string => JSON.stringify(value);
/** The state without the log and the list of reverted events: what a revert of a revert must restore. */
const derived = (state: TournamentState): string => json({ ...state, events: undefined, reverted: undefined });
const last = (state: TournamentState): TournamentEvent => state.events[state.events.length - 1];
const seedOf = (teamId: string): number => Number(teamId.slice(1));
const pick = <T>(rng: Rng, items: readonly T[]): T =>
  items[Math.min(items.length - 1, Math.floor(rng() * items.length))];

type Picker = (encounter: EncounterState) => Side;
const betterSeed: Picker = (encounter) => (seedOf(encounter.teamA) < seedOf(encounter.teamB as string) ? 'A' : 'B');
/** `beats.T1 = ['T2']`: T1 wins against T2; everything not listed goes to the better seed. */
const byTable =
  (beats: Record<string, string[]>): Picker =>
  (encounter) => {
    const a = encounter.teamA;
    const b = encounter.teamB as string;
    if (beats[a]?.includes(b)) return 'A';
    if (beats[b]?.includes(a)) return 'B';
    return betterSeed(encounter);
  };

const adv = (state: TournamentState, now: number = T0): TournamentState => run(state, advance(state, system(now)));

/** Calls advance until it has nothing more to do. */
function settle(state: TournamentState, now: number = T0): TournamentState {
  for (let i = 0; i < 10; i++) {
    const next = advance(state, system(now));
    if (!next.ok || next.events.length === 0) return state;
    state = run(state, next);
  }
  throw new Error('advance does not come to rest');
}

/** Plays every open encounter to its end. */
function playOpen(
  state: TournamentState,
  winner: Picker = betterSeed,
  score?: (winner: Side) => GameScore,
): TournamentState {
  for (const open of openEncounters(state)) {
    for (let guard = 0; guard < 20 && !encounterOutcome(state.encounters[open.id]).decided; guard++) {
      const encounter = state.encounters[open.id];
      const side = winner(encounter);
      const input: ReportGameInput = { encounterId: open.id, gameNumber: nextGameNumber(encounter), winner: side };
      if (score) input.score = score(side);
      state = run(state, reportGame(state, input, system()));
    }
  }
  return state;
}

/** Plays all rounds of the main stage; the final is paired but not started. */
function playMainStage(state: TournamentState, winner: Picker = betterSeed): TournamentState {
  for (let guard = 0; guard < 200; guard++) {
    state = settle(state);
    if (state.final || isComplete(state)) return state;
    state = playOpen(state, winner);
  }
  throw new Error('the main stage does not end');
}

function playToEnd(state: TournamentState, winner: Picker = betterSeed): TournamentState {
  for (let guard = 0; guard < 200; guard++) {
    state = settle(state);
    if (isComplete(state)) return state;
    state = playOpen(state, winner);
  }
  throw new Error('the tournament does not end');
}

const finalists = (state: TournamentState): string[] => {
  const final = state.encounters[state.final!.encounterId];
  return [final.teamA, final.teamB as string].sort();
};

/** Applies the events of a command on a state as the layer above would: all or nothing, typed error. */
const append = (state: TournamentState, result: CommandResult) => {
  if (!result.ok) throw new Error(`rejected: ${result.error.code}`);
  return applyEvents(state, result.events);
};

/** A tournament played to its end with random results and council actions at bad moments mixed in. */
function hostileRun(teams: number, seed: number, settings: SettingsOverrides = {}, budget: number = 25) {
  const rng = createRng(seed * 7919 + teams);
  let state = started(teams, settings, seed);
  let now = T0;
  let lateBudget = Math.floor(budget / 4);
  const attempt = (result: CommandResult): boolean => {
    if (!result.ok || result.events.length === 0) return false;
    state = run(state, result);
    return true;
  };
  for (let step = 0; !isComplete(state); step++) {
    if (step > 3000) throw new Error(`no end in sight in phase ${getPhase(state)}`);
    now += MINUTE;
    const c = council(now);
    // Most of the actions come during the rounds, some once the final is paired.
    const late = lateBudget > 0 && state.final !== null && rng() < 0.6;
    if (late) lateBudget--;
    if (late || (budget > 0 && rng() < 0.3)) {
      if (!late) budget--;
      const team = pick(rng, state.teams);
      const ids = Object.keys(state.encounters);
      const encounterId = ids.length > 0 ? pick(rng, ids) : 'none';
      const revertible = state.events.filter((event) => REVERTIBLE_EVENT_TYPES.includes(event.type));
      const actions: Array<() => CommandResult> = [
        () =>
          withdrawTeam(
            state,
            { teamId: team.id },
            team.players.length > 0 && rng() < 0.5 ? player(team.players[0], now) : c,
          ),
        () => reinstateTeam(state, { teamId: team.id }, c),
        () => forfeitEncounter(state, { encounterId, by: pick(rng, ['A', 'B', 'both'] as const) }, c),
        () => overrideGame(state, { encounterId, gameNumber: 1, winner: pick(rng, ['A', 'B'] as const) }, c),
        () => changeSettings(state, { patch: { bestOf: pick(rng, [1, 3]) } }, c),
        () => (rng() < 0.5 ? addSwissRound(state, {}, c) : dropSwissRound(state, {}, c)),
        () => (state.paused ? resume(state, {}, c) : pause(state, {}, c)),
        () => admitToStandby(state, { playerId: `sub-${step}` }, c),
        () =>
          substitutePlayer(
            state,
            { teamId: team.id, out: team.players[0] ?? 'nobody', in: state.standby[0] ?? 'nobody' },
            c,
          ),
        () => revertEvent(state, { eventId: revertible.length > 0 ? pick(rng, revertible).id : 'none' }, c),
        () => revertEvent(state, { eventId: revertible.length > 0 ? pick(rng, revertible).id : 'none' }, c),
        () => withdrawPlayer(state, { playerId: team.players[0] ?? 'nobody' }, c),
        () => reinstatePlayer(state, { playerId: team.formerPlayers[0] ?? 'nobody', teamId: team.id }, c),
        () => cancelTournament(state, {}, c),
        () => acknowledgeWarning(state, {}, c),
      ];
      attempt(pick(rng, actions)());
      continue;
    }
    if (state.cancelled) {
      // Cancelled by mistake (or by a revert of a revert): the council takes it back.
      if (rng() < 0.5) attempt(revertEvent(state, { eventId: state.cancelled.eventId }, c));
      continue;
    }
    const next = advance(state, system(now));
    if (!next.ok) {
      attempt(resume(state, {}, c));
      continue;
    }
    if (attempt(next)) continue;
    const active = activeEncounters(state);
    if (active.length === 0) {
      if (isComplete(state)) break;
      if (!attempt(resume(state, {}, c))) attempt(settleShort(state, `filler-${state.events.length}`, rng() < 0.6));
      continue;
    }
    const { encounter, gameNumber } = pick(rng, active);
    attempt(reportGame(state, { encounterId: encounter.id, gameNumber, winner: rng() < 0.5 ? 'A' : 'B' }, system(now)));
  }
  return state;
}

/** Fewest rematches of any complete pairing of `teams`, by dynamic programming over subsets. */
function fewestRematches(teams: string[], played: Set<string>): number {
  const memo = new Map<number, number>();
  const go = (mask: number): number => {
    if (mask === 0) return 0;
    const known = memo.get(mask);
    if (known !== undefined) return known;
    let i = 0;
    while (!(mask & (1 << i))) i++;
    let best = Infinity;
    for (let j = i + 1; j < teams.length; j++) {
      if (!(mask & (1 << j))) continue;
      const cost = played.has(pairKey(teams[i], teams[j])) ? 1 : 0;
      best = Math.min(best, cost + go(mask & ~(1 << i) & ~(1 << j)));
    }
    memo.set(mask, best);
    return best;
  };
  return go((1 << teams.length) - 1);
}

// ---------------------------------------------------------------------------------------------------------------

describe('duplicated, stale and concurrent submissions', () => {
  const bo3 = (): TournamentState => adv(started(4, { base: { bestOf: 3 } }));

  it('counts a report that is retried after a timeout once', () => {
    let state = bo3();
    const id = state.rounds[0].encounterIds[0];
    const input: ReportGameInput = { encounterId: id, gameNumber: 1, winner: 'A', score: { a: 10, b: 3 } };
    state = run(state, reportGame(state, input, system()));
    expect(reportGame(state, input, system(T0 + MINUTE))).toEqual({ ok: true, events: [] });
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ decided: false, gamesA: 1, gamesB: 0 });
  });

  it('refuses the second of two commands that were computed against the same state, whatever they are', () => {
    const state = bo3();
    const [first, second] = state.rounds[0].encounterIds;
    const commands: CommandResult[] = [
      reportGame(state, { encounterId: first, gameNumber: 1, winner: 'A' }, system()),
      reportGame(state, { encounterId: first, gameNumber: 1, winner: 'B' }, system()),
      reportGame(state, { encounterId: second, gameNumber: 1, winner: 'A' }, system()),
      startGame(state, { encounterId: first }, system()),
      withdrawTeam(state, { teamId: 'T1' }, player('T1a')),
      forfeitEncounter(state, { encounterId: first, by: 'A' }, council()),
      pause(state, {}, council()),
    ];
    for (const a of commands) {
      for (const b of commands) {
        const afterA = append(state, a);
        if (!afterA.ok) throw new Error('the first command must apply');
        const afterB = append(afterA.state, b);
        expect(afterB).toMatchObject({ ok: false, error: { code: 'duplicateEventId' } });
        // Nothing of the second command got in: the log is exactly the first command's.
        expect(afterA.state.events).toHaveLength(state.events.length + (a.ok ? a.events.length : 0));
      }
    }
  });

  it('refuses a command that was computed against a stale state', () => {
    const stale = bo3();
    const id = stale.rounds[0].encounterIds[0];
    const report = reportGame(stale, { encounterId: id, gameNumber: 1, winner: 'A' }, system());
    let state = run(stale, pause(stale, {}, council()));
    state = run(state, resume(state, {}, council()));
    state = run(state, recordNoShow(state, { kind: 'other', teamId: 'T1' }, system()));
    expect(append(state, report)).toMatchObject({ ok: false, error: { code: 'duplicateEventId' } });
    // Computed again against the current state it goes through.
    expect(append(state, reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, system())).ok).toBe(true);
  });

  it('pairs a round once: advance submitted twice, concurrently or again later', () => {
    const state = started(6);
    const once = advance(state, system());
    const paired = append(state, once);
    if (!paired.ok) throw new Error('advance must apply');
    expect(append(paired.state, advance(state, system()))).toMatchObject({ ok: false });
    expect(advance(paired.state, system())).toEqual({ ok: true, events: [] });
    expect(paired.state.rounds).toHaveLength(1);
    // A hand-made second pairing of the same round, or one that skips a round, does not apply either.
    const event = once.ok ? once.events[0] : null;
    expect(applyEvent(paired.state, { ...event!, id: 'x1' })).toMatchObject({
      ok: false,
      error: { code: 'outOfSequence' },
    });
    expect(applyEvent(paired.state, { ...event!, id: 'x2', round: 3 } as TournamentEvent)).toMatchObject({
      ok: false,
      error: { code: 'outOfSequence' },
    });
  });

  it('skips the second of two events with the same id when a log is replayed', () => {
    const state = bo3();
    const id = state.rounds[0].encounterIds[0];
    const a = reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, system());
    const b = reportGame(state, { encounterId: id, gameNumber: 1, winner: 'B' }, system());
    if (!a.ok || !b.ok) throw new Error('both are fine on their own');
    const replayed = replay(state.config, [...state.events, ...a.events, ...b.events]);
    expect(replayed.skipped.map((entry) => entry.code)).toEqual(['duplicateEventId', 'duplicateEventId']);
    expect(encounterOutcome(replayed.encounters[id])).toMatchObject({ gamesA: 1, gamesB: 0 });
  });

  // Was an attack: the retry of a finished match under the next game number decided a best-of-3 after one game.
  it('does not count the result of one match as two games (was an attack)', () => {
    let state = bo3();
    const [id, other] = state.rounds[0].encounterIds;
    state = run(state, startGame(state, { encounterId: id, matchId: 'match-1' }, system()));
    const report: ReportGameInput = { encounterId: id, gameNumber: 1, winner: 'A', matchId: 'match-1' };
    state = run(state, reportGame(state, report, system()));
    // The layer retries and works out the game number from the state it sees now.
    const retry = reportGame(state, { ...report, gameNumber: nextGameNumber(state.encounters[id]) }, system());
    expect(retry).toEqual({ ok: true, events: [] });
    expect(errorCode(reportGame(state, { ...report, gameNumber: 2, winner: 'B' }, system()))).toBe('conflictingResult');
    // The result of that match for another encounter is refused as well.
    expect(errorCode(reportGame(state, { ...report, encounterId: other }, system()))).toBe('wrongMatch');
    // A report that starts the game itself records the match, and the same protection applies.
    state = run(
      state,
      reportGame(state, { encounterId: id, gameNumber: 2, winner: 'B', matchId: 'match-2' }, system()),
    );
    expect(state.encounters[id].games[1]).toMatchObject({ matchId: 'match-2', result: { winner: 'B' } });
    expect(reportGame(state, { encounterId: id, gameNumber: 3, winner: 'B', matchId: 'match-2' }, system())).toEqual({
      ok: true,
      events: [],
    });
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ decided: false, gamesA: 1, gamesB: 1 });
    // Game 3 is started for match-3: the result of some other match cannot be booked on it.
    state = run(state, startGame(state, { encounterId: id, matchId: 'match-3' }, system()));
    const stray = { encounterId: id, gameNumber: 3, winner: 'A', matchId: 'match-9' } as const;
    expect(errorCode(reportGame(state, stray, system()))).toBe('wrongMatch');
    // The right match is booked on its game even if the caller got the number wrong; without an id it is as before.
    const mislabelled = run(state, reportGame(state, { ...stray, gameNumber: 1, matchId: 'match-3' }, system()));
    expect(encounterOutcome(mislabelled.encounters[id])).toMatchObject({ decided: true, winner: 'A', gamesA: 2 });
    expect(reportGame(state, { encounterId: id, gameNumber: 3, winner: 'A' }, system()).ok).toBe(true);
  });
});

describe('reports for the wrong game or encounter', () => {
  it('refuses reports for encounters that are finished, are byes, do not exist or are not paired yet', () => {
    let state = adv(started(5));
    const [first, second, bye] = state.rounds[0].encounterIds;
    state = run(state, reportGame(state, { encounterId: first, gameNumber: 1, winner: 'A' }, system()));
    state = run(state, forfeitEncounter(state, { encounterId: second, by: 'B' }, council()));
    const code = (input: ReportGameInput) => errorCode(reportGame(state, input, system()));
    expect(code({ encounterId: first, gameNumber: 1, winner: 'B' })).toBe('conflictingResult');
    expect(code({ encounterId: first, gameNumber: 1, winner: 'A', score: { a: 1, b: 0 } })).toBe('conflictingResult');
    expect(code({ encounterId: first, gameNumber: 2, winner: 'A' })).toBe('invalidGameNumber');
    expect(code({ encounterId: second, gameNumber: 1, winner: 'A' })).toBe('encounterDecided');
    expect(code({ encounterId: bye, gameNumber: 1, winner: 'A' })).toBe('encounterIsBye');
    expect(code({ encounterId: 'weekly:r2m1', gameNumber: 1, winner: 'A' })).toBe('unknownEncounter');
    expect(code({ encounterId: 'weekly:final', gameNumber: 1, winner: 'A' })).toBe('unknownEncounter');
    for (const gameNumber of [0, -1, 1.5, NaN, Infinity]) {
      expect(code({ encounterId: second, gameNumber, winner: 'A' })).toBe('invalidGameNumber');
    }
    expect(errorCode(startGame(state, { encounterId: first }, system()))).toBe('encounterDecided');
  });

  it('decides a best-of-3 neither early nor late', () => {
    let state = adv(started(4, { base: { bestOf: 3 } }));
    const id = state.rounds[0].encounterIds[0];
    const report = (gameNumber: number, winner: Side) =>
      reportGame(state, { encounterId: id, gameNumber, winner }, system());
    expect(errorCode(report(2, 'A'))).toBe('gameOutOfOrder');
    expect(errorCode(report(3, 'A'))).toBe('gameOutOfOrder');
    state = run(state, report(1, 'A'));
    expect(encounterOutcome(state.encounters[id]).decided).toBe(false);
    expect(errorCode(report(3, 'A'))).toBe('gameOutOfOrder');
    state = run(state, report(2, 'A'));
    expect(encounterOutcome(state.encounters[id])).toMatchObject({ decided: true, winner: 'A' });
    expect(errorCode(report(3, 'B'))).toBe('encounterDecided');
    expect(errorCode(report(4, 'B'))).toBe('invalidGameNumber');
    // Events that slip past the commands do not apply either.
    const game4 = { id: 'x', at: T0, actor: 'system', role: 'system', type: 'gameReported', encounterId: id };
    expect(applyEvent(state, { ...game4, gameNumber: 4, winner: 'B' } as TournamentEvent)).toMatchObject({
      ok: false,
      error: { code: 'invalidGameNumber' },
    });
  });

  // Was an attack: caps of 1.7e308 add up to Infinity, Infinity - Infinity is NaN, and the table breaks.
  it('keeps the standings finite whatever scores are reported (was an attack)', () => {
    let state = started(6);
    for (let round = 0; round < 5; round++) {
      state = adv(state);
      for (const open of openEncounters(state)) {
        const winner = betterSeed(open);
        const score = winner === 'A' ? { a: 1.7e308, b: 0 } : { a: 0, b: 1.7e308 };
        const result = reportGame(state, { encounterId: open.id, gameNumber: 1, winner, score }, system());
        state = result.ok
          ? run(state, result)
          : run(state, reportGame(state, { encounterId: open.id, gameNumber: 1, winner }, system()));
      }
    }
    const rows = getStandings(state);
    expect(rows).toHaveLength(6);
    for (const row of rows) expect(Number.isFinite(row.scoreDiff)).toBe(true);
    const absurd = { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'A', score: { a: 1e300, b: 0 } } as const;
    expect(errorCode(overrideGame(state, absurd, council()))).toBe('invalidInput');
  });
});

describe('what a player can submit', () => {
  it('is nothing but the own withdrawal', () => {
    let state = adv(started(4));
    const id = state.rounds[0].encounterIds[0];
    const p = player('T1a');
    const refused: CommandResult[] = [
      finaliseTeams(state, { teams: makeTeams(4) }, p),
      freezeLayout(state, p),
      advance(state, p),
      startGame(state, { encounterId: id }, p),
      reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, p),
      recordNoShow(state, { kind: 'other', teamId: 'T2' }, p),
      reinstateTeam(state, { teamId: 'T2' }, p),
      substitutePlayer(state, { teamId: 'T1', out: 'T1b', in: 'sub1' }, p),
      forfeitEncounter(state, { encounterId: id, by: 'B' }, p),
      overrideGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, p),
      changeSettings(state, { patch: { bestOf: 3 } }, p),
      addSwissRound(state, {}, p),
      dropSwissRound(state, {}, p),
      pause(state, {}, p),
      resume(state, {}, p),
      revertEvent(state, { eventId: 'e1' }, p),
      cancelTournament(state, {}, p),
      reinstatePlayer(state, { playerId: 'T1a' }, p),
      acknowledgeWarning(state, {}, p),
      withdrawTeam(state, { teamId: 'T2' }, p),
      withdrawPlayer(state, { playerId: 'T1b' }, p),
      withdrawPlayer(state, { playerId: 'sub1' }, p),
      withdrawTeam(state, { teamId: 'T1' }, player('sub1')),
    ];
    expect(refused.map(errorCode)).toEqual(refused.map(() => 'notAllowed'));
    // Once substituted out, a player has no say over the old team.
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'sub1' }, council()));
    expect(errorCode(withdrawTeam(state, { teamId: 'T1' }, p))).toBe('notAllowed');
    expect(errorCode(withdrawPlayer(state, { playerId: 'T1a' }, p))).toBe('unknownPlayer');
    expect(withdrawTeam(state, { teamId: 'T1' }, player('sub1')).ok).toBe(true);
  });

  it('cannot put one player into two teams, not even through reverts', () => {
    let state = adv(started(4));
    const c = council();
    state = run(state, substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'sub1' }, c));
    const first = last(state).id;
    expect(errorCode(substitutePlayer(state, { teamId: 'T2', out: 'T2a', in: 'sub1' }, c))).toBe('playerAlreadyInTeam');
    expect(errorCode(substitutePlayer(state, { teamId: 'T2', out: 'T2a', in: 'T1b' }, c))).toBe('playerAlreadyInTeam');
    expect(errorCode(substitutePlayer(state, { teamId: 'T2', out: 'T2a', in: 'T2b' }, c))).toBe('playerAlreadyInTeam');
    // Take the substitution back, put the player into another team, bring the first substitution back.
    state = run(state, revertEvent(state, { eventId: first }, c));
    const revert = last(state).id;
    state = run(state, substitutePlayer(state, { teamId: 'T2', out: 'T2a', in: 'sub1' }, c));
    state = run(state, revertEvent(state, { eventId: revert }, c));
    // A player who left, joined another team, and whose leaving is then taken back.
    state = run(state, withdrawPlayer(state, { playerId: 'T3a' }, player('T3a')));
    const left = last(state).id;
    state = run(state, substitutePlayer(state, { teamId: 'T4', out: 'T4a', in: 'T3a' }, c));
    state = run(state, revertEvent(state, { eventId: left }, c));
    const players = state.teams.flatMap((team) => team.players);
    expect(new Set(players).size).toBe(players.length);
    // Whoever was replaced stays out, also when the one who was to replace them plays elsewhere.
    expect(['T1a', 'T2a', 'T4a'].filter((playerId) => players.includes(playerId))).toEqual([]);
    expect(state.skipped).toEqual([]);
  });
});

describe('withdrawing for an advantage', () => {
  // T2 and T3 are the top two; T1 lost to T5.
  const table = { T1: ['T2', 'T4'], T2: ['T3', 'T4', 'T5'], T3: ['T1', 'T4', 'T5'], T4: ['T5'], T5: ['T1'] };
  const allRoundsPlayed = (): TournamentState => {
    let state = started(5);
    for (let round = 0; round < 5; round++) state = playOpen(adv(state), byTable(table));
    return state;
  };

  // Was an attack: T5 beat T1, left after its last game, the loss of T1 became a win and T1 took the place of T3.
  it('cannot change the finalists by leaving after the last game (was an attack)', () => {
    const state = allRoundsPlayed();
    expect(state.layout!.plan.format).toBe('roundRobin');
    const honest = finalists(adv(state));
    expect(honest).toEqual(['T2', 'T3']);
    const withdrawn = run(state, withdrawTeam(state, { teamId: 'T5' }, player('T5a')));
    expect(finalists(adv(withdrawn))).toEqual(honest);
    expect(getStandings(withdrawn).map((row) => row.teamId)).toEqual([
      ...getStandings(state)
        .map((row) => row.teamId)
        .filter((id) => id !== 'T5'),
      'T5',
    ]);
  });

  // Was an attack: a player could still withdraw the team after the end, which reshuffled the final ranking.
  it('refuses a withdrawal by a player once the tournament is over (was an attack)', () => {
    const state = playToEnd(allRoundsPlayed(), byTable(table));
    expect(isComplete(state)).toBe(true);
    const ranking = getFinalRanking(state);
    for (const team of state.teams) {
      const attempt = withdrawTeam(state, { teamId: team.id }, player(team.players[0]));
      expect(errorCode(attempt)).toBe('wrongPhase');
      expect(errorCode(withdrawPlayer(state, { playerId: team.players[0] }, player(team.players[0])))).toBe(
        'wrongPhase',
      );
    }
    expect(getFinalRanking(state)).toEqual(ranking);
    // The council still can (and can take it back).
    expect(withdrawTeam(state, { teamId: 'T4' }, council()).ok).toBe(true);
  });

  it('still replaces the results of a team that leaves a round robin before it has played everybody', () => {
    // After four of five rounds T5 leaves: its win over T1 is gone for good, like every other result against it.
    let state = started(5);
    for (let round = 0; round < 4; round++) state = playOpen(adv(state), byTable(table));
    const before = getStandings(state).find((row) => row.teamId === 'T1')!;
    state = run(state, withdrawTeam(state, { teamId: 'T5' }, player('T5a')));
    state = playOpen(adv(state), byTable(table));
    const rows = getStandings(state);
    const against = allEncounters(state).filter((encounter) => encounter.teamB !== null && sideOf(encounter, 'T5'));
    expect(against).toHaveLength(3);
    // T1 lost to T5 and now has a win for it (and one more from round 5). Whoever was still to meet T5 got a
    // bye instead, so every active team has five results.
    expect(rows.find((row) => row.teamId === 'T1')!.points).toBe(before.points + 1 + 1);
    expect(rows.slice(0, 4).map((row) => row.played)).toEqual([5, 5, 5, 5]);
    expect(rows[4]).toMatchObject({ teamId: 'T5', withdrawn: true, wins: 1 });
    // A withdrawal during the last round, before the team's own encounter is decided, is early as well.
    let late = started(4);
    for (let round = 0; round < 2; round++) late = playOpen(adv(late));
    late = adv(late);
    late = run(late, withdrawTeam(late, { teamId: 'T1' }, player('T1a')));
    late = playOpen(late);
    expect(getStandings(late).map((row) => [row.teamId, row.points])).toEqual([
      ['T2', 3],
      ['T3', 2],
      ['T4', 1],
      ['T1', 0],
    ]);
    // The council reverts it: the forfeited encounter is open again, and T1's results count again.
    late = playOpen(
      run(late, revertEvent(late, { eventId: late.events.find((e) => e.type === 'teamWithdrawn')!.id }, council())),
    );
    expect(getStandings(late)[0]).toMatchObject({ teamId: 'T1', points: 3 });
  });

  it('gives the final to the opponent when a finalist leaves during it, and reopens it when that is reverted', () => {
    let state = playMainStage(started(4));
    const final = state.encounters[state.final!.encounterId];
    state = run(state, reportGame(state, { encounterId: final.id, gameNumber: 1, winner: 'A' }, system()));
    state = run(state, withdrawTeam(state, { teamId: final.teamA }, player(`${final.teamA}a`)));
    expect(getPhase(state)).toBe('completed');
    expect(getFinalRanking(state)![0]).toMatchObject({ teamId: final.teamB, by: 'finalWinner' });
    state = run(state, revertEvent(state, { eventId: last(state).id }, council()));
    expect(getPhase(state)).toBe('final');
    expect(encounterOutcome(state.encounters[final.id])).toMatchObject({ decided: false, gamesA: 1 });
  });

  it('pairs the final between the best two that are left when finalists leave before it is paired', () => {
    let state = started(5);
    for (let round = 0; round < 5; round++) state = playOpen(adv(state));
    state = run(state, withdrawTeam(state, { teamId: 'T1' }, player('T1a')));
    state = run(state, withdrawTeam(state, { teamId: 'T2' }, player('T2b')));
    const paired = adv(state);
    expect(finalists(paired)).toEqual(['T3', 'T4']);
    // With one team left there is nobody to play: the tournament ends without a final.
    for (const id of ['T3', 'T4']) state = run(state, withdrawTeam(state, { teamId: id }, council()));
    expect(getPhase(state)).toBe('completed');
    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    expect(getFinalRanking(state)![0]).toMatchObject({ teamId: 'T5', by: 'standings' });
  });

  it('gains nothing from sitting out a Swiss pairing and being reinstated', () => {
    let state = started(9, { base: { maxDurationMinutes: 90 } });
    expect(state.layout!.plan.format).toBe('swiss');
    state = playOpen(adv(state));
    // T1 leaves right before round 2 is paired and is let back in right after.
    state = run(state, withdrawTeam(state, { teamId: 'T1' }, player('T1a')));
    state = adv(state);
    expect(allEncounters(state).filter((encounter) => encounter.round === 2 && sideOf(encounter, 'T1'))).toEqual([]);
    state = run(state, reinstateTeam(state, { teamId: 'T1' }, council()));
    state = playOpen(state);
    const afterTwo = getStandings(state).find((row) => row.teamId === 'T1')!;
    expect(afterTwo).toMatchObject({ played: 1, points: 1 });
    while (state.rounds.length < totalRounds(state)) state = playOpen(adv(state));
    // It simply has one result less; nobody had two byes while somebody else had none.
    const rows = getStandings(state);
    expect(rows.find((row) => row.teamId === 'T1')!.played).toBe(state.rounds.length - 1);
    const byes = rows.map((row) => row.byes);
    expect(Math.max(...byes) - Math.min(...byes)).toBeLessThanOrEqual(1);
  });

  // Was an attack: both players left one by one; the team stayed in, was paired on and nobody could play it.
  it('takes a team out when its last player leaves (was an attack)', () => {
    let state = adv(started(4));
    state = run(state, withdrawPlayer(state, { playerId: 'T1a' }, player('T1a')));
    expect(state.teams[0].withdrawn).toBe(false);
    state = run(state, withdrawPlayer(state, { playerId: 'T1b' }, player('T1b')));
    expect(state.teams[0]).toMatchObject({ players: [], withdrawn: true });
    expect(openEncounters(state).filter((encounter) => sideOf(encounter, 'T1'))).toEqual([]);
    const forfeited = state.encounters[state.rounds[0].encounterIds[0]];
    expect(forfeited.forfeit).toMatchObject({ by: sideOf(forfeited, 'T1'), cause: 'withdrawal' });
    const left = last(state).id;
    state = playOpen(adv(playOpen(state)));
    expect(allEncounters(state).filter((encounter) => encounter.round === 2 && sideOf(encounter, 'T1'))).toEqual([]);
    // An empty team cannot be reinstated; with a player back it can.
    expect(errorCode(reinstateTeam(state, { teamId: 'T1' }, council()))).toBe('teamEmpty');
    const back = run(state, reinstatePlayer(state, { playerId: 'T1b' }, council()));
    expect(back.teams[0]).toMatchObject({ players: ['T1b'], withdrawn: true });
    expect(reinstateTeam(back, { teamId: 'T1' }, council()).ok).toBe(true);
    // Reverting the last withdrawal brings the team back as if the player had never left.
    const reverted = run(state, revertEvent(state, { eventId: left }, council()));
    expect(reverted.teams[0]).toMatchObject({ players: ['T1b'], withdrawn: false });
    expect(openEncounters(reverted).map((encounter) => encounter.id)).toEqual([forfeited.id]);
    expect(json(replay(reverted.config, reverted.events))).toBe(json(reverted));
    // A team that is already out stays out when its players leave, and the council removing the last player
    // counts the same.
    let other = adv(started(4));
    other = run(other, withdrawPlayer(other, { playerId: 'T2a' }, council()));
    other = run(other, withdrawPlayer(other, { playerId: 'T2b' }, council()));
    expect(other.teams[1].withdrawn).toBe(true);
    expect(errorCode(withdrawTeam(other, { teamId: 'T2' }, council()))).toBe('alreadyWithdrawn');
  });
});

describe('advance', () => {
  it('never pairs while an encounter is open, never skips a round, and always comes to an end', () => {
    for (const teams of [4, 5, 8, 9]) {
      let state = started(teams);
      const plan = state.layout!.plan;
      for (let guard = 0; guard < 100 && !isComplete(state); guard++) {
        const before = state;
        state = adv(state);
        expect(state.rounds.length + (state.final ? 1 : 0)).toBe(before.rounds.length + (before.final ? 1 : 0) + 1);
        expect(advance(state, system())).toEqual({ ok: true, events: [] });
        state = playOpen(state);
      }
      expect(isComplete(state)).toBe(true);
      expect(state.rounds.map((round) => round.number)).toEqual(
        Array.from({ length: plan.rounds }, (_, index) => index + 1),
      );
      expect(openEncounters(state)).toEqual([]);
    }
  });

  it('does not pair the next round while one encounter of the round is open', () => {
    let state = adv(started(6));
    const [first, ...rest] = state.rounds[0].encounterIds;
    for (const id of rest)
      state = run(state, reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, system()));
    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    state = run(state, reportGame(state, { encounterId: first, gameNumber: 1, winner: 'A' }, system()));
    expect(advance(state, system())).toMatchObject({ ok: true, events: [{ type: 'roundPaired', round: 2 }] });
  });

  it('ends when teams leave until two, one or none are left', () => {
    for (const leave of [6, 7, 8]) {
      let state = playOpen(adv(started(8)));
      for (let i = 1; i <= leave; i++) {
        // The last team standing has won; from then on only the council can take a team out.
        const ctx = isComplete(state) ? council() : player(`T${i}a`);
        state = run(state, withdrawTeam(state, { teamId: `T${i}` }, ctx));
      }
      state = playToEnd(state);
      expect(isComplete(state)).toBe(true);
      expect(getFinalRanking(state)).toHaveLength(8);
      expect(state.final !== null).toBe(leave === 6);
    }
  });

  it('never lets a team play itself, twice in a round, or two encounters at once', () => {
    let state = adv(started(6));
    const id = state.rounds[0].encounterIds[0];
    const { teamA, teamB } = state.encounters[id];
    state = run(state, forfeitEncounter(state, { encounterId: id, by: 'A' }, council()));
    const forfeit = last(state).id;
    state = adv(playOpen(state));
    // The forfeit is taken back while round 2 runs: two teams now have an encounter open in both rounds.
    state = run(state, revertEvent(state, { eventId: forfeit }, council()));
    const open = openEncounters(state).filter((encounter) => sideOf(encounter, teamA));
    expect(open.map((encounter) => encounter.round)).toEqual([1, 2]);
    const busy = activeEncounters(state).flatMap((entry) => [entry.encounter.teamA, entry.encounter.teamB]);
    expect(new Set(busy).size).toBe(busy.length);
    // The older encounter comes first, for both of its teams.
    expect(nextActionFor(state, `${teamA}a`)).toMatchObject({ kind: 'play', encounterId: id });
    expect(nextActionFor(state, `${teamB}a`)).toMatchObject({ kind: 'play', encounterId: id });
    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    // Hand-made pairings with a team against itself or in two encounters do not apply.
    const settings = state.encounters[id].settings;
    const pairing = (encounters: Array<[string, string]>): TournamentEvent => ({
      id: 'x',
      at: T0,
      actor: 'system',
      role: 'system',
      type: 'roundPaired',
      round: 3,
      scheduledStart: T0,
      encounters: encounters.map(([a, b], index) => ({ id: `x${index}`, teamA: a, teamB: b, settings })),
    });
    const done = playOpen(state);
    expect(applyEvent(done, pairing([['T1', 'T1']]))).toMatchObject({ ok: false, error: { code: 'invalidInput' } });
    expect(
      applyEvent(
        done,
        pairing([
          ['T1', 'T2'],
          ['T3', 'T1'],
        ]),
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalidInput' } });
  });

  it('pairs Swiss rounds without a rematch that could be avoided and spreads the byes, up to the last round', () => {
    for (const teams of [7, 8, 9, 10]) {
      let state = started(teams, { base: { maxDurationMinutes: 60 } }, teams);
      expect(state.layout!.plan.format).toBe('swiss');
      const rng = createRng(teams);
      const limit = teams % 2 === 0 ? teams - 1 : teams;
      while (totalRounds(state) < limit) state = run(state, addSwissRound(state, {}, council()));
      for (let round = 1; round <= limit; round++) {
        const played = new Set(
          allEncounters(state)
            .filter((encounter) => encounter.teamB !== null)
            .map((encounter) => pairKey(encounter.teamA, encounter.teamB as string)),
        );
        const byes = new Map<string, number>();
        for (const encounter of allEncounters(state)) {
          if (encounter.teamB === null) byes.set(encounter.teamA, (byes.get(encounter.teamA) ?? 0) + 1);
        }
        state = adv(state);
        const paired = state.rounds[round - 1].encounterIds.map((id) => state.encounters[id]);
        const rematches = paired.filter(
          (encounter) => encounter.teamB !== null && played.has(pairKey(encounter.teamA, encounter.teamB)),
        ).length;
        const ids = state.teams.map((team) => team.id);
        const fewestByes = Math.min(...ids.map((id) => byes.get(id) ?? 0));
        const mayHaveBye = ids.filter((id) => (byes.get(id) ?? 0) === fewestByes);
        const bye = paired.find((encounter) => encounter.teamB === null);
        if (bye) expect(mayHaveBye).toContain(bye.teamA);
        const optimum = bye
          ? Math.min(
              ...mayHaveBye.map((candidate) =>
                fewestRematches(
                  ids.filter((id) => id !== candidate),
                  played,
                ),
              ),
            )
          : fewestRematches(ids, played);
        expect(rematches).toBe(optimum);
        state = playOpen(state, () => (rng() < 0.5 ? 'A' : 'B'));
      }
      const counts = getStandings(state).map((row) => row.byes);
      expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(teams % 2);
    }
  });
});

describe('standings', () => {
  it('are a total order that every replay reproduces, with a reason for every place', () => {
    for (const [teams, seed] of [
      [5, 1],
      [8, 2],
      [11, 3],
      [16, 4],
    ]) {
      const state = hostileRun(teams, seed, { base: { allowDraws: true } });
      const rows = getStandings(state);
      expect(rows.map((row) => row.rank)).toEqual(rows.map((_, index) => index + 1));
      expect(new Set(rows.map((row) => row.teamId)).size).toBe(teams);
      for (const row of rows) {
        for (const value of [row.points, row.buchholz, row.gameDiff, row.scoreDiff]) {
          expect(Number.isFinite(value)).toBe(true);
        }
      }
      // Every pair has a reason, and the reason is antisymmetric.
      for (let i = 0; i < rows.length; i++) {
        expect(rows[i].decidedBy === undefined).toBe(i === 0);
        for (let j = i + 1; j < rows.length; j++) {
          const reason = explainRanking(rows, rows[j].teamId, rows[i].teamId);
          expect(reason).toMatchObject({ higher: rows[i].teamId, lower: rows[j].teamId });
          expect(reason!.criterion === 'seed' ? reason!.higherValue < reason!.lowerValue : true).toBe(true);
          if (reason!.criterion !== 'seed') expect(reason!.higherValue).toBeGreaterThan(reason!.lowerValue);
        }
      }
      const stored = JSON.parse(json({ config: state.config, events: state.events }));
      expect(getStandings(replay(stored.config, stored.events))).toEqual(rows);
    }
  });

  it('do not depend on the order in which teams and results are listed', () => {
    const state = hostileRun(9, 5);
    const rng = createRng(11);
    const shuffle = <T>(items: T[]): T[] =>
      items
        .map((item) => ({ item, key: rng() }))
        .sort((a, b) => a.key - b.key)
        .map((entry) => entry.item);
    const teams = state.teams.map((team) => ({ id: team.id, seed: team.seed, withdrawn: team.withdrawn }));
    const results = allEncounters(state)
      .filter((encounter) => encounter.stage === 'main' && encounterOutcome(encounter).decided)
      .map((encounter) => {
        const outcome = encounterOutcome(encounter);
        const { gamesA, gamesB, scoreA, scoreB, winner, drawn } = outcome;
        return { teamA: encounter.teamA, teamB: encounter.teamB, winner, drawn, gamesA, gamesB, scoreA, scoreB };
      });
    const format = state.layout!.plan.format;
    const expected = computeStandings({ format, teams, results }).map((row) => row.teamId);
    for (let i = 0; i < 20; i++) {
      const rows = computeStandings({ format, teams: shuffle(teams), results: shuffle(results) });
      expect(rows.map((row) => row.teamId)).toEqual(expected);
    }
  });
});

describe('replay', () => {
  it('gives the incrementally applied state after every event of a hostile run', () => {
    const state = hostileRun(9, 10, { base: { bestOf: 3 } }, 40);
    expect(state.events.length).toBeGreaterThan(100);
    let current = createTournament(state.config);
    for (const [index, event] of state.events.entries()) {
      const applied = applyEvent(current, event);
      if (!applied.ok) throw new Error(`event ${event.id} does not apply: ${applied.error.code}`);
      current = applied.state;
      if (index % 7 === 0 || event.type === 'eventReverted') {
        expect(json(replay(state.config, state.events.slice(0, index + 1)))).toBe(json(current));
      }
    }
    expect(json(current)).toBe(json(state));
  });

  it('never throws on a log with events dropped, doubled or out of order, and neither do the queries', () => {
    const base = hostileRun(6, 9, {}, 30);
    const rng = createRng(99);
    for (let run = 0; run < 150; run++) {
      const events = [...base.events];
      for (let change = 0; change < 1 + Math.floor(rng() * 4); change++) {
        const i = Math.floor(rng() * events.length);
        const j = Math.floor(rng() * events.length);
        const kind = rng();
        if (kind < 0.35) events.splice(i, 1);
        else if (kind < 0.6) events.splice(j, 0, events[i]);
        else if (kind < 0.9) [events[i], events[j]] = [events[j], events[i]];
        else events.length = Math.max(1, i);
      }
      const state = replay(base.config, events);
      expect(json(replay(base.config, JSON.parse(json(events))))).toBe(json(state));
      getStandings(state);
      getPhase(state);
      getFinalRanking(state);
      getSchedule(state, T0);
      activeEncounters(state, T0);
      for (const team of state.teams) nextActionFor(state, team.players[0] ?? 'nobody', T0);
      formatStandings(state);
      formatRounds(state);
      formatFinal(state);
      formatCurrentEncounters(state, T0);
      formatSchedule(state, T0);
      const next = advance(state, system());
      if (!next.ok) continue;
      // Event ids are positions in the log, so on a log with holes a new event can only clash by its id.
      const applied = applyEvents(state, next.events);
      if (!applied.ok) expect(applied.error.code).toBe('duplicateEventId');
    }
  });
});

describe('council mistakes stay recoverable', () => {
  it('reverts every council action after the end, in any order, and reverting the reverts restores the state', () => {
    for (const [teams, seed] of [
      [5, 21],
      [8, 22],
      [9, 23],
    ]) {
      const end = hostileRun(teams, seed, { base: { bestOf: 3 } }, 40);
      const rng = createRng(seed);
      const targets = end.events
        .filter((event) => REVERTIBLE_EVENT_TYPES.includes(event.type) && !end.reverted.includes(event.id))
        .map((event) => ({ id: event.id, key: rng() }))
        .sort((a, b) => a.key - b.key)
        .map((entry) => entry.id);
      expect(targets.length).toBeGreaterThan(5);
      let state = end;
      const reverts: string[] = [];
      for (const eventId of targets) {
        const result = revertEvent(state, { eventId }, council());
        if (!result.ok) {
          expect(result.error.code).toBe('alreadyReverted');
          continue;
        }
        state = run(state, result);
        reverts.push(last(state).id);
        expect(json(replay(state.config, state.events))).toBe(json(state));
        getStandings(state);
        getPhase(state);
      }
      for (const eventId of reverts.reverse()) state = run(state, revertEvent(state, { eventId }, council()));
      expect(derived(state)).toBe(derived(end));
    }
  });

  // Was an attack: the phase stayed 'completed', with a ranking, while a group encounter was open again.
  it('is not complete while an encounter of the main stage is open again (was an attack)', () => {
    let state = adv(started(4));
    const id = state.rounds[0].encounterIds[1];
    state = run(state, forfeitEncounter(state, { encounterId: id, by: 'A' }, council()));
    const forfeit = last(state).id;
    state = playToEnd(state);
    expect(getPhase(state)).toBe('completed');
    state = run(state, revertEvent(state, { eventId: forfeit }, council()));
    expect(openEncounters(state).map((encounter) => encounter.id)).toEqual([id]);
    expect(getPhase(state)).toBe('rounds');
    expect(isComplete(state)).toBe(false);
    expect(getFinalRanking(state)).toBeNull();
    expect(nextActionFor(state, `${state.encounters[id].teamA}a`)).toMatchObject({ kind: 'play', encounterId: id });
    // Playing it completes the tournament again; the final that was played stands.
    state = settle(playOpen(settle(state)));
    expect(getPhase(state)).toBe('completed');
    expect(openEncounters(state)).toEqual([]);
  });

  // Was an attack: the final stayed T1 v T3 although the corrected result made T2 second.
  it('pairs the final again when it has not started and the top two changed (was an attack)', () => {
    let state = adv(started(4));
    const id = state.rounds[0].encounterIds[1];
    expect(state.encounters[id]).toMatchObject({ teamA: 'T2', teamB: 'T3' });
    state = run(state, forfeitEncounter(state, { encounterId: id, by: 'A' }, council()));
    const forfeit = last(state).id;
    state = playMainStage(state);
    expect(finalists(state)).toEqual(['T1', 'T3']);
    state = run(state, revertEvent(state, { eventId: forfeit }, council()));
    state = settle(state);
    state = playOpen(state, (encounter) => (encounter.id === id ? 'A' : betterSeed(encounter)));
    state = playMainStage(state);
    expect(finalists(state)).toEqual(['T1', 'T2']);
    expect(getPhase(state)).toBe('final');
    state = playToEnd(state);
    expect(getFinalRanking(state)!.map((entry) => entry.teamId)).toEqual(['T1', 'T2', 'T3', 'T4']);
  });

  // Was an attack: a dropped round came back after the final was paired; it was never played.
  it('plays a Swiss round that comes back after the final was paired (was an attack)', () => {
    let state = adv(started(8));
    expect(state.layout!.plan.format).toBe('swiss');
    const planned = totalRounds(state);
    state = run(state, dropSwissRound(state, {}, council()));
    const drop = last(state).id;
    state = playMainStage(state);
    expect(state.rounds).toHaveLength(planned - 1);
    state = run(state, revertEvent(state, { eventId: drop }, council()));
    state = playToEnd(state);
    expect(state.rounds).toHaveLength(totalRounds(state));
    expect(state.rounds).toHaveLength(planned);
  });

  /** Four teams; T2 forfeits against T3 in round 1, so the final is T1 v T3. Returns the id of the forfeit. */
  const wrongFinal = (): { state: TournamentState; forfeit: string; id: string } => {
    let state = adv(started(4));
    const id = state.rounds[0].encounterIds[1];
    state = run(state, forfeitEncounter(state, { encounterId: id, by: 'A' }, council()));
    const forfeit = last(state).id;
    state = playMainStage(state);
    expect(finalists(state)).toEqual(['T1', 'T3']);
    return { state, forfeit, id };
  };
  const t2Wins: Picker = (encounter) =>
    encounter.teamA === 'T2' && encounter.teamB === 'T3' ? 'A' : betterSeed(encounter);

  it('lets a final that was played stand and warns the council until it acknowledges', () => {
    const start = wrongFinal();
    let state = playToEnd(start.state);
    expect(getWarnings(state)).toEqual([]);
    expect(errorCode(acknowledgeWarning(state, {}, council()))).toBe('noWarning');
    state = run(state, revertEvent(state, { eventId: start.forfeit }, council()));
    // The main stage is open again: no ranking, and no warning yet because the standings are not settled.
    expect(getPhase(state)).toBe('rounds');
    expect(getWarnings(state)).toEqual([]);
    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    state = playOpen(state, t2Wins);
    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    expect(getPhase(state)).toBe('completed');
    // T2 is second now, but the final T1 v T3 was played: it stands, and so does the ranking that follows.
    expect(finalists(state)).toEqual(['T1', 'T3']);
    expect(getFinalRanking(state)!.map((entry) => entry.teamId)).toEqual(['T1', 'T3', 'T2', 'T4']);
    const warning = { kind: 'finalNotTopTwo', finalists: ['T1', 'T3'], topTwo: ['T1', 'T2'] };
    expect(getWarnings(state)).toEqual([{ ...warning, acknowledged: false }]);
    expect(formatFinal(state).join('\n')).toContain('the council has to acknowledge');

    expect(errorCode(acknowledgeWarning(state, {}, system()))).toBe('notAllowed');
    expect(errorCode(acknowledgeWarning(state, {}, player('T2a')))).toBe('notAllowed');
    state = run(state, acknowledgeWarning(state, { reason: 'the final was played in good faith' }, council()));
    const acknowledgement = last(state).id;
    expect(getWarnings(state)).toEqual([{ ...warning, acknowledged: true }]);
    expect(formatFinal(state).join('\n')).toContain('acknowledged by the council');
    expect(errorCode(acknowledgeWarning(state, {}, council()))).toBe('noWarning');
    expect(json(replay(state.config, state.events))).toBe(json(state));
    // The acknowledgement can be taken back, and it only covers the situation it was given for.
    const taken = run(state, revertEvent(state, { eventId: acknowledgement }, council()));
    expect(getWarnings(taken)).toEqual([{ ...warning, acknowledged: false }]);
    const again = run(state, overrideGame(state, { encounterId: start.id, gameNumber: 1, winner: 'B' }, council()));
    expect(getWarnings(again)).toEqual([]);
  });

  it('lets a final that has started stand as well, and plays the reopened encounter first', () => {
    const start = wrongFinal();
    const final = start.state.final!.encounterId;
    let state = run(start.state, startGame(start.state, { encounterId: final }, system()));
    state = run(state, revertEvent(state, { eventId: start.forfeit }, council()));
    expect(getPhase(state)).toBe('rounds');
    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    // T3 is in the reopened encounter and in the final: the game that is running is not interrupted.
    expect(activeEncounters(state).map((entry) => entry.encounter.id)).toEqual([final]);
    state = playOpen(state, t2Wins);
    expect(getPhase(state)).toBe('completed');
    expect(state.final!.encounterId).toBe(final);
    expect(getWarnings(state)).toMatchObject([{ kind: 'finalNotTopTwo', acknowledged: false }]);
  });

  it('holds a final that has not started while the main stage is open, and pairs it under a new id', () => {
    const start = wrongFinal();
    let state = run(start.state, revertEvent(start.state, { eventId: start.forfeit }, council()));
    const revert = last(state).id;
    // Before advance has run, nobody is sent into the final.
    expect(activeEncounters(state).map((entry) => entry.encounter.id)).toEqual([start.id]);
    expect(nextActionFor(state, 'T1a').kind).not.toBe('play');
    // While paused nothing is paired, not even again.
    const paused = run(state, pause(state, {}, council()));
    expect(errorCode(advance(paused, system()))).toBe('paused');
    state = adv(state);
    expect(last(state)).toMatchObject({ type: 'finalUnpaired', encounterId: 'weekly:final' });
    expect(state.final).toBeNull();
    expect(state.encounters['weekly:final']).toBeUndefined();
    expect(errorCode(startGame(state, { encounterId: 'weekly:final' }, system()))).toBe('unknownEncounter');
    state = playMainStage(playOpen(state, t2Wins));
    expect(state.final!.encounterId).toBe('weekly:final-2');
    expect(finalists(state)).toEqual(['T1', 'T2']);
    // The council changes its mind: the forfeit is back, T3 is second again, and the final follows once more.
    state = run(state, revertEvent(state, { eventId: revert }, council()));
    expect(getPhase(state)).toBe('final');
    expect(finalists(state)).toEqual(['T1', 'T2']);
    state = adv(state);
    expect(state.final!.encounterId).toBe('weekly:final-3');
    expect(finalists(state)).toEqual(['T1', 'T3']);
    expect(state.events.slice(-2).map((event) => event.type)).toEqual(['finalUnpaired', 'finalPaired']);
    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    expect(json(replay(state.config, state.events))).toBe(json(state));
    // A final that has started cannot be taken back, whatever is in the log.
    const begun = run(state, startGame(state, { encounterId: 'weekly:final-3' }, system()));
    const unpair = { id: 'x', at: T0, actor: 'system', role: 'system', type: 'finalUnpaired' } as const;
    expect(applyEvent(begun, { ...unpair, encounterId: 'weekly:final-3' })).toMatchObject({
      ok: false,
      error: { code: 'encounterDecided' },
    });
    expect(applyEvent(state, { ...unpair, encounterId: 'weekly:final' })).toMatchObject({
      ok: false,
      error: { code: 'unknownEncounter' },
    });
  });

  it('pairs the final again when an override, without reopening anything, changes the top two', () => {
    const start = wrongFinal();
    // T2 did not forfeit after all, and a game is on record: the council overrides the forfeit away.
    let state = run(start.state, revertEvent(start.state, { eventId: start.forfeit }, council()));
    state = playOpen(adv(state), t2Wins);
    state = playMainStage(state);
    expect(finalists(state)).toEqual(['T1', 'T2']);
    state = run(state, overrideGame(state, { encounterId: start.id, gameNumber: 1, winner: 'B' }, council()));
    expect(getPhase(state)).toBe('final');
    state = adv(state);
    expect(finalists(state)).toEqual(['T1', 'T3']);
    // Once the final has started, an override no longer moves it.
    state = run(state, startGame(state, { encounterId: state.final!.encounterId }, system()));
    state = run(state, overrideGame(state, { encounterId: start.id, gameNumber: 1, winner: 'A' }, council()));
    expect(advance(state, system())).toEqual({ ok: true, events: [] });
    expect(finalists(state)).toEqual(['T1', 'T3']);
    expect(getWarnings(state)).toMatchObject([{ topTwo: ['T1', 'T2'], acknowledged: false }]);
  });

  // Was an attack: the team came back as a ghost: active, in the standings, never paired, waiting forever.
  it('keeps a team out of a round robin it was not scheduled in (was an attack)', () => {
    let state = deepFreeze(createTournament(makeConfig()));
    state = run(state, finaliseTeams(state, { teams: makeTeams(5) }, system()));
    state = run(state, withdrawTeam(state, { teamId: 'T5' }, player('T5a')));
    const withdrawal = last(state).id;
    state = run(state, freezeLayout(state, system()));
    expect(state.layout).toMatchObject({ plan: { format: 'roundRobin' }, teamOrder: ['T1', 'T2', 'T3', 'T4'] });
    expect(errorCode(reinstateTeam(state, { teamId: 'T5' }, council()))).toBe('notInSchedule');
    expect(errorCode(revertEvent(state, { eventId: withdrawal }, council()))).toBe('notInSchedule');
    // Even if such a revert gets into the log, the team stays out.
    const revert = { id: 'x', at: T0, actor: 'c', role: 'council', type: 'eventReverted', targetId: withdrawal };
    const forced = replay(state.config, [...state.events, revert as TournamentEvent]);
    expect(activeTeams(forced).map((team) => team.id)).toEqual(['T1', 'T2', 'T3', 'T4']);
    expect(json(replay(forced.config, forced.events))).toBe(json(forced));
    const reinstated = { id: 'y', at: T0, actor: 'c', role: 'council', type: 'teamReinstated', teamId: 'T5' };
    expect(applyEvent(state, reinstated as TournamentEvent)).toMatchObject({
      ok: false,
      error: { code: 'notInSchedule' },
    });
    // The tournament runs as a round robin of four; T5 is listed last and told that it is out.
    const end = playToEnd(forced);
    expect(end.rounds).toHaveLength(3);
    expect(getFinalRanking(end)![4]).toMatchObject({ teamId: 'T5' });
    expect(nextActionFor(forced, 'T5a')).toEqual({ kind: 'withdrawn', teamId: 'T5' });
  });

  it('judges a chain of reverts by the withdrawal at its end', () => {
    let state = deepFreeze(createTournament(makeConfig()));
    state = run(state, finaliseTeams(state, { teams: makeTeams(6) }, system()));
    // T5: withdrawn, taken back, taken back again: out. T6: withdrawn and taken back: in.
    state = run(state, withdrawTeam(state, { teamId: 'T5' }, council()));
    state = run(state, revertEvent(state, { eventId: last(state).id }, council()));
    state = run(state, revertEvent(state, { eventId: last(state).id }, council()));
    const out = last(state).id;
    state = run(state, withdrawTeam(state, { teamId: 'T6' }, player('T6a')));
    state = run(state, revertEvent(state, { eventId: last(state).id }, council()));
    const back = last(state).id;
    state = run(state, freezeLayout(state, system()));
    expect(state.layout!.teamOrder).toEqual(['T1', 'T2', 'T3', 'T4', 'T6']);
    expect(errorCode(revertEvent(state, { eventId: out }, council()))).toBe('notInSchedule');
    // T6 is part of the schedule: taking the revert back withdraws it again, and that can be undone as well.
    state = adv(state);
    state = run(state, revertEvent(state, { eventId: back }, council()));
    expect(state.teams.find((team) => team.id === 'T6')!.withdrawn).toBe(true);
    expect(openEncounters(state).filter((encounter) => sideOf(encounter, 'T6'))).toEqual([]);
    state = run(state, revertEvent(state, { eventId: last(state).id }, council()));
    expect(activeTeams(state).map((team) => team.id)).toEqual(['T1', 'T2', 'T3', 'T4', 'T6']);
  });

  it('restores a team that is reinstated before the layout is frozen, and Swiss takes a team back at any time', () => {
    let state = deepFreeze(createTournament(makeConfig()));
    state = run(state, finaliseTeams(state, { teams: makeTeams(5) }, system()));
    state = run(state, withdrawTeam(state, { teamId: 'T5' }, player('T5a')));
    state = run(state, reinstateTeam(state, { teamId: 'T5' }, council()));
    state = run(state, freezeLayout(state, system()));
    expect(state.layout!.teamOrder).toEqual(['T1', 'T2', 'T3', 'T4', 'T5']);

    let swiss = deepFreeze(createTournament(makeConfig({ base: { maxDurationMinutes: 90 } })));
    swiss = run(swiss, finaliseTeams(swiss, { teams: makeTeams(9) }, system()));
    swiss = run(swiss, withdrawTeam(swiss, { teamId: 'T9' }, player('T9a')));
    swiss = playOpen(adv(run(swiss, freezeLayout(swiss, system()))));
    expect(swiss.layout!.plan.format).toBe('swiss');
    swiss = adv(run(swiss, reinstateTeam(swiss, { teamId: 'T9' }, council())));
    expect(allEncounters(swiss).filter((encounter) => encounter.round === 2 && sideOf(encounter, 'T9'))).toHaveLength(
      1,
    );
  });
});

describe('settings changed at a bad moment', () => {
  it('never alter an encounter that is paired or a game that has started', () => {
    let state = adv(started(4, { base: { allowDraws: true } }));
    const [first, second] = state.rounds[0].encounterIds;
    state = run(state, startGame(state, { encounterId: first }, system()));
    const c = council();
    state = run(state, changeSettings(state, { patch: { bestOf: 5, allowDraws: false, mapTimeLimitMinutes: 1 } }, c));
    const change = last(state).id;
    expect(state.encounters[first].settings.bestOf).toBe(1);
    expect(state.encounters[first].games[0].settings).toMatchObject({ allowDraws: true, mapTimeLimitMinutes: 10 });
    // The running game can still end in a draw; a game that starts now cannot, but stays a best-of-1.
    expect(reportGame(state, { encounterId: first, gameNumber: 1, winner: 'draw' }, system()).ok).toBe(true);
    expect(errorCode(reportGame(state, { encounterId: second, gameNumber: 1, winner: 'draw' }, system()))).toBe(
      'drawNotAllowed',
    );
    state = run(state, reportGame(state, { encounterId: second, gameNumber: 1, winner: 'A' }, system()));
    expect(encounterOutcome(state.encounters[second]).decided).toBe(true);
    expect(errorCode(changeSettings(state, { patch: { teamSize: 1 } }, c))).toBe('settingLocked');
    // Reverting the change does not touch them either.
    const reverted = run(state, revertEvent(state, { eventId: change }, c));
    expect(reverted.encounters).toEqual(state.encounters);
    for (const patch of [{ bestOf: 2 }, { bestOf: 0 }, { bestOf: NaN }, { mapTimeLimitMinutes: -1 }, { nope: 1 }]) {
      expect(errorCode(changeSettings(state, { patch: patch as never }, c))).toBe('invalidSettings');
    }
  });

  // Was an attack: an unknown target was stored as a junk scope ("kind.undefined") in the settings.
  it('refuses a change for a scope that does not exist (was an attack)', () => {
    const state = started(4);
    for (const target of [{ level: 'nope' }, { level: 'stage', stage: 'semi' }, { level: 'kind' }]) {
      const result = changeSettings(state, { target: target as SettingsTarget, patch: { bestOf: 3 } }, council());
      expect(errorCode(result)).toBe('invalidInput');
    }
  });
});

describe('hostile input', () => {
  // Was an attack: a 10,000 character reason, or a megabyte of team name, went straight into the stored log.
  it('refuses reasons, notes and names that are far too long (was an attack)', () => {
    let state = adv(started(8));
    expect(state.layout!.plan.format).toBe('swiss');
    state = run(state, pause(state, { reason: 'x'.repeat(MAX_REASON_LENGTH) }, council()));
    const paused = last(state).id;
    const reason = 'x'.repeat(10_000);
    const id = state.rounds[0].encounterIds[0];
    const c = council();
    const results: CommandResult[] = [
      resume(state, { reason }, c),
      withdrawTeam(state, { teamId: 'T1', reason }, player('T1a')),
      withdrawPlayer(state, { playerId: 'T1a', reason }, player('T1a')),
      reinstatePlayer(run(state, withdrawPlayer(state, { playerId: 'T1a' }, c)), { playerId: 'T1a', reason }, c),
      reinstateTeam(run(state, withdrawTeam(state, { teamId: 'T1' }, c)), { teamId: 'T1', reason }, c),
      forfeitEncounter(state, { encounterId: id, by: 'A', reason }, c),
      overrideGame(
        run(state, reportGame(state, { encounterId: id, gameNumber: 1, winner: 'A' }, system())),
        { encounterId: id, gameNumber: 1, winner: 'B', reason },
        c,
      ),
      changeSettings(state, { patch: { bestOf: 3 }, reason }, c),
      addSwissRound(state, { reason }, c),
      dropSwissRound(state, { reason }, c),
      substitutePlayer(state, { teamId: 'T1', out: 'T1a', in: 'sub1', reason }, c),
      recordNoShow(state, { kind: 'other', teamId: 'T1', note: reason }, system()),
      cancelTournament(state, { reason }, c),
      revertEvent(state, { eventId: paused, reason }, c),
    ];
    expect(results.map(errorCode)).toEqual(results.map(() => 'invalidInput'));
    const fresh = createTournament(makeConfig());
    const named = (name: string) => makeTeams(4).map((team, index) => (index === 0 ? { ...team, name } : team));
    expect(errorCode(finaliseTeams(fresh, { teams: named('n'.repeat(100_000)) }, system()))).toBe('invalidInput');
    expect(errorCode(finaliseTeams(fresh, { teams: named(42 as never) }, system()))).toBe('invalidInput');
    expect(finaliseTeams(fresh, { teams: named('n'.repeat(MAX_TEAM_NAME_LENGTH)) }, system()).ok).toBe(true);
  });

  // Was an attack: a command with `now: NaN` was accepted and poisoned the schedule.
  it('refuses a time that is not a number (was an attack)', () => {
    const state = started(4);
    for (const now of [NaN, Infinity, -Infinity]) {
      expect(errorCode(advance(state, { now, actor: 'system', role: 'system' }))).toBe('invalidInput');
      expect(errorCode(pause(state, {}, { now, actor: 'c', role: 'council' }))).toBe('invalidInput');
    }
  });
});

describe('the formatter', () => {
  const NAMES = [
    '```',
    '`````` @everyone',
    '<@123456789012345678>',
    '<@&42> **bold** __u__ ~~s~~ ||spoiler||',
    '# heading\n> quote',
    '[link](https://example.com)',
    'a\u200bb\u200d\u2060c',
    '\u202eevil',
    'x'.repeat(5000),
    '😀'.repeat(300),
    '',
    '   ',
    'ˋˋˋ｀｀｀',
    'line\r\nbreak\ttab',
  ];
  const hostileNames = (count: number): TournamentState => {
    let state = deepFreeze(createTournament(makeConfig({ base: { maxDurationMinutes: 100 } })));
    const teams = makeTeams(count).map((team, index) => ({ ...team, name: NAMES[index % NAMES.length] }));
    // finaliseTeams refuses names this long; the formatter has to cope with whatever is in a stored log.
    const finalised: TournamentEvent = {
      id: 'e1',
      at: T0,
      actor: 'system',
      role: 'system',
      type: 'teamsFinalised',
      teams,
      standby: [],
    };
    const applied = applyEvent(state, finalised);
    if (!applied.ok) throw new Error(applied.error.code);
    state = deepFreeze(applied.state);
    state = run(state, freezeLayout(state, system()));
    state = playOpen(adv(state));
    state = adv(state);
    const id = state.rounds[1].encounterIds[0];
    state = run(state, forfeitEncounter(state, { encounterId: id, by: 'A', reason: '```' }, council()));
    return state;
  };
  const allTables = (state: TournamentState, maxLength?: number): string[] => {
    const options = maxLength === undefined ? {} : { maxLength };
    return [
      ...formatStandings(state, options),
      ...formatRounds(state, options),
      ...formatCurrentEncounters(state, T0, options),
      ...formatFinal(state, options),
      ...formatSchedule(state, T0, options),
    ];
  };
  const expectIntactBlock = (chunk: string, maxLength: number): void => {
    expect(chunk.length).toBeLessThanOrEqual(maxLength);
    expect(chunk.startsWith('```\n')).toBe(true);
    expect(chunk.endsWith('\n```')).toBe(true);
    // No backtick anywhere between the fences, so nothing can close the block early.
    expect(chunk.slice(3, -3)).not.toContain('`');
    expect(chunk.slice(4, -4).length).toBeGreaterThan(0);
  };

  it('keeps 64 teams with hostile names inside intact code blocks of at most the maximum length', () => {
    const state = hostileNames(64);
    for (const maxLength of [undefined, 1024, 500, 200]) {
      const chunks = allTables(state, maxLength);
      expect(chunks.length).toBeGreaterThan(4);
      for (const chunk of chunks) {
        expectIntactBlock(chunk, maxLength ?? 1900);
        expect(chunk).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2060\r\t]/);
      }
    }
    // Every team is in the standings exactly once, whatever the chunking.
    const rows = formatStandings(state, { maxLength: 300 })
      .flatMap((chunk) => chunk.split('\n').slice(2, -1))
      .map((line) => line.trim().split(/\s+/)[0]);
    expect(rows).toEqual(Array.from({ length: 64 }, (_, index) => String(index + 1)));
  });

  it('neutralises markdown and mentions in normal text', () => {
    const state = hostileNames(14);
    for (const a of state.teams) {
      const text = formatRankingReason(state, a.id, state.teams[0].id === a.id ? 'T2' : 'T1');
      expect(text.length).toBeLessThan(400);
      // Nothing that pings, links a channel or formats: '@' is always followed by a zero-width space.
      expect(text).not.toMatch(/@(?!\u200b)|```|\n/);
      expect(text).not.toMatch(/(^|[^\\])[*_~|`[\]<>#]/);
    }
  });

  // Was an attack: bidi isolates, soft hyphens and blank look-alikes (U+3164, U+2800) survived in names.
  it('strips invisible and direction-changing characters from names (was an attack)', () => {
    expect(plainName('\u2067abc\u2066 \u2068d\u2069')).toBe('abc d');
    expect(plainName('a\u00adb\u034fc\u061cd\u180ee\ufe0ff')).toBe('abcdef');
    for (const blank of ['\u3164\u3164', '\u2800', '\u115f\u1160', '\uffa0', '\u{e0020}\u{e007f}']) {
      expect(plainName(blank)).toBe('?');
    }
    // A stack of combining marks does not tower over the rows above.
    expect(Array.from(plainName(`Z${'\u0301'.repeat(15)}algo`)).length).toBeLessThanOrEqual(7);
  });

  // Was an attack: "discord.gg/abc" in a team name stayed a clickable invite in normal message text.
  it('breaks up links in normal text (was an attack)', () => {
    for (const name of ['discord.gg/abc', 'https://evil.example/x', 'www.evil.example']) {
      const text = inlineName(name);
      expect(text).not.toContain('discord.gg');
      expect(text).not.toContain('evil.example');
      expect(text).not.toContain('://');
    }
  });

  // Was an attack: chunkLines is public, and a line with ``` in it closed the code block.
  it('keeps backticks in any line from closing the block (was an attack)', () => {
    for (const chunk of chunkLines(['a ``` b', '`'], { header: ['h ``` h'] })) expectIntactBlock(chunk, 1900);
  });

  // Was an attack: with a small maximum the repeated header alone pushed every chunk over it.
  it('never exceeds a small maximum length either (was an attack)', () => {
    const state = hostileNames(8);
    for (const maxLength of [100, 60, 40, 20]) {
      for (const chunk of allTables(state, maxLength)) expectIntactBlock(chunk, maxLength);
    }
  });

  // Was an attack: a line that had to be cut was cut in the middle of an emoji, leaving half a character.
  it('cuts an overlong line between characters (was an attack)', () => {
    for (let maxLength = 18; maxLength < 26; maxLength++) {
      const [chunk] = chunkLines([`${'x'.repeat(9)}${'😀'.repeat(10)}`], { maxLength });
      expect(chunk.length).toBeLessThanOrEqual(maxLength);
      expect(chunk).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    }
  });
});

describe('size', () => {
  it('plays a full round robin of 64 teams (2016 encounters) in seconds, and replays it faster', () => {
    let state = createTournament(makeConfig({ base: { maxDurationMinutes: 100_000 } }));
    const apply = (result: CommandResult): void => {
      const applied = append(state, result);
      if (!applied.ok) throw new Error(applied.error.code);
      state = applied.state;
    };
    const begin = Date.now();
    apply(finaliseTeams(state, { teams: makeTeams(64) }, system()));
    apply(freezeLayout(state, system()));
    expect(state.layout!.plan).toMatchObject({ format: 'roundRobin', rounds: 63 });
    for (let round = 1; round <= 63; round++) {
      apply(advance(state, system()));
      for (const open of openEncounters(state)) {
        apply(reportGame(state, { encounterId: open.id, gameNumber: 1, winner: betterSeed(open) }, system()));
      }
    }
    apply(advance(state, system()));
    expect(getPhase(state)).toBe('final');
    expect(state.events.length).toBeGreaterThan(4000);
    // About 6 seconds on a quiet machine; the limit is for a busy one.
    expect(Date.now() - begin).toBeLessThan(90_000);
    const replayStart = Date.now();
    const replayed = replay(state.config, state.events);
    expect(Date.now() - replayStart).toBeLessThan(20_000);
    expect(getStandings(replayed).map((row) => row.teamId)).toEqual(state.teams.map((team) => team.id));
    const formatStart = Date.now();
    expect(formatRounds(state).length + formatStandings(state).length).toBeGreaterThan(10);
    expect(Date.now() - formatStart).toBeLessThan(20_000);
  });

  it('stays fast with hundreds of council events and reverts in the log', () => {
    let state = adv(started(8));
    const begin = Date.now();
    for (let i = 0; i < 150; i++) {
      state = run(state, pause(state, { reason: `pause ${i}` }, council()));
      state = run(state, resume(state, {}, council()));
      state = run(state, revertEvent(state, { eventId: last(state).id }, council()));
      state = run(state, revertEvent(state, { eventId: last(state).id }, council()));
    }
    expect(state.events.length).toBeGreaterThan(600);
    expect(state.paused).toBeNull();
    state = playToEnd(state);
    expect(isComplete(state)).toBe(true);
    expect(Date.now() - begin).toBeLessThan(60_000);
  });

  it('pairs the planned Swiss rounds of 64 teams quickly', () => {
    let state = createTournament(makeConfig({}, 3));
    const apply = (result: CommandResult): void => {
      const applied = append(state, result);
      if (!applied.ok) throw new Error(applied.error.code);
      state = applied.state;
    };
    apply(finaliseTeams(state, { teams: makeTeams(64) }, system()));
    apply(freezeLayout(state, system()));
    expect(state.layout!.plan.format).toBe('swiss');
    const rng = createRng(5);
    for (let round = 1; round <= state.layout!.plan.rounds; round++) {
      const begin = Date.now();
      apply(advance(state, system()));
      expect(Date.now() - begin).toBeLessThan(10_000);
      for (const open of openEncounters(state)) {
        apply(reportGame(state, { encounterId: open.id, gameNumber: 1, winner: rng() < 0.5 ? 'A' : 'B' }, system()));
      }
    }
  });

  // Was an attack: when the teams that have not met fall into two odd groups, the search for a pairing without a
  // rematch tries everything: 0.03 s for 18 teams, 0.35 s for 22, 1.4 s for 26, and so on. A 64 team Swiss with
  // random results that the council extended past 26 rounds took between 2 and 70 seconds per pairing.
  it('pairs the worst case of the Swiss search quickly (was an attack)', () => {
    // 26 teams took 1.4 s when this was found; 62 would not have finished at all.
    for (const half of [13, 31]) {
      const ranked: SwissEntry[] = Array.from({ length: 2 * half }, (_, index) => ({
        id: `${index % 2 === 0 ? 'X' : 'Y'}${index}`,
        points: 0,
        byes: 0,
      }));
      const played: Array<[string, string]> = [];
      for (const a of ranked) {
        for (const b of ranked) if (a.id[0] === 'X' && b.id[0] === 'Y') played.push([a.id, b.id]);
      }
      const begin = Date.now();
      const result = pairSwissRound({ ranked, played, rng: createRng(1) });
      // Well under a second on a quiet machine; the limit only has to tell "bounded" from "exponential".
      expect(Date.now() - begin).toBeLessThan(15_000);
      expect(result).toMatchObject({ rematches: 1, exact: false });
      expect(result.pairings).toHaveLength(half);
    }
  });

  it('pairs 64 teams quickly in every round, however far the council extends the Swiss stage', () => {
    let state = createTournament(makeConfig({}, 3));
    const apply = (result: CommandResult): void => {
      const applied = append(state, result);
      if (!applied.ok) throw new Error(applied.error.code);
      state = applied.state;
    };
    apply(finaliseTeams(state, { teams: makeTeams(64) }, system()));
    apply(freezeLayout(state, system()));
    const rng = createRng(5);
    let slowest = 0;
    let rematches = 0;
    // Rounds 27 to 34 took 2 to 70 seconds each before the search was bounded.
    for (let round = 1; round <= 40; round++) {
      if (totalRounds(state) < round) apply(addSwissRound(state, {}, council()));
      const played = new Set(allEncounters(state).map((e) => pairKey(e.teamA, e.teamB as string)));
      const begin = Date.now();
      apply(advance(state, system()));
      slowest = Math.max(slowest, Date.now() - begin);
      const paired = state.rounds[round - 1].encounterIds.map((id) => state.encounters[id]);
      const teams = paired.flatMap((encounter) => [encounter.teamA, encounter.teamB]);
      expect(new Set(teams).size).toBe(64);
      rematches += paired.filter((e) => played.has(pairKey(e.teamA, e.teamB as string))).length;
      for (const open of paired) {
        apply(reportGame(state, { encounterId: open.id, gameNumber: 1, winner: rng() < 0.5 ? 'A' : 'B' }, system()));
      }
    }
    // Around 0.4 s on a quiet machine.
    expect(slowest).toBeLessThan(15_000);
    // 40 of 63 possible rounds: there is always a pairing without a rematch, and it is found.
    expect(rematches).toBe(0);
  });
});
