import {
  activeEncounters,
  advance,
  createTournament,
  enterScore,
  finaliseTeams,
  formatRounds,
  freezeLayout,
  getStandings,
  overrideGame,
  reportGame,
  revertEvent,
  SettingsOverrides,
  Side,
  TournamentState,
} from '../../src/tournament';
import { replay } from '../../src/tournament/reducer';
import { encounterFields } from '../../src/tournament/service/render';
import { council, errorCode, makeConfig, makeTeams, player, run, started, system } from './helpers';

const entry = (encounterId: string, side: Side, a: number, b: number) => ({
  encounterId,
  gameNumber: 1,
  side,
  score: { a, b },
});

/** Four teams, the first round paired. */
function ready(settings: SettingsOverrides = {}): TournamentState {
  const state = started(4, settings);
  return run(state, advance(state, system()));
}

/** A tournament whose first encounter was won by team A. */
function decided(): { state: TournamentState; id: string; by: [string, string] } {
  let state = ready();
  const [{ encounter }] = activeEncounters(state);
  state = run(state, reportGame(state, { encounterId: encounter.id, gameNumber: 1, winner: 'A' }, system()));
  const first = (teamId: string | null) => state.teams.find((team) => team.id === teamId)!.players[0];
  return { state, id: encounter.id, by: [first(encounter.teamA), first(encounter.teamB)] };
}
const result = (state: TournamentState, id: string) => state.encounters[id].games[0].result;

describe('enterScore', () => {
  it('stores the first score, for the standings and the tables, and replays', () => {
    const { state, id, by } = decided();
    const after = run(state, enterScore(state, entry(id, 'B', 10, 7), player(by[1])));
    expect(result(after, id)).toMatchObject({ winner: 'A', score: { a: 10, b: 7 }, scoreBy: { side: 'B' } });
    expect(formatRounds(after).join('\n')).toContain('10:7');
    expect(formatRounds(state).join('\n')).not.toContain('10:7');
    expect(JSON.stringify(getStandings(after))).not.toBe(JSON.stringify(getStandings(state)));
    expect(replay(after.config, JSON.parse(JSON.stringify(after.events)))).toEqual(after);
  });

  it('is refused against the winner, before the result, out of range, and for an encounter that does not exist', () => {
    const { state, id, by } = decided();
    const as = player(by[0]);
    const code = (...[a, b]: [number, number]) => errorCode(enterScore(state, entry(id, 'A', a, b), as));
    expect(code(7, 10)).toBe('scoreContradictsWinner');
    expect(code(7, 7)).toBe('scoreContradictsWinner');
    expect(code(-1, -2)).toBe('invalidInput');
    expect(code(1.5, 0)).toBe('invalidInput');
    const open = activeEncounters(state).find(({ encounter }) => encounter.id !== id)!.encounter.id;
    expect(errorCode(enterScore(state, entry(open, 'A', 1, 0), as))).toBe('gameNotReported');
    expect(errorCode(enterScore(state, entry('nope', 'A', 1, 0), as))).toBe('unknownEncounter');
  });

  it('a level score belongs to a draw only', () => {
    const base = ready({ base: { allowDraws: true } });
    const [{ encounter }] = activeEncounters(base);
    const input = { encounterId: encounter.id, gameNumber: 1 };
    const drawn = run(base, reportGame(base, { ...input, winner: 'draw' }, system()));
    expect(errorCode(enterScore(drawn, entry(encounter.id, 'A', 3, 2), player('x')))).toBe('scoreContradictsWinner');
    const after = run(drawn, enterScore(drawn, entry(encounter.id, 'A', 3, 3), player('x')));
    expect(result(after, encounter.id)).toMatchObject({ winner: 'draw', score: { a: 3, b: 3 } });
  });

  it('a different one of the other team removes it for good, until the council sets one', () => {
    const { state, id, by } = decided();
    const first = run(state, enterScore(state, entry(id, 'A', 10, 7), player(by[0])));
    expect(enterScore(first, entry(id, 'B', 10, 7), player(by[1]))).toEqual({ ok: true, events: [] });
    expect(errorCode(enterScore(first, entry(id, 'A', 10, 6), player(by[0])))).toBe('scoreSettled');
    const disputed = run(first, enterScore(first, entry(id, 'B', 10, 9), player(by[1])));
    expect(result(disputed, id)).toMatchObject({ winner: 'A', scoreDisputed: true });
    expect(result(disputed, id)!.score).toBeUndefined();
    expect(errorCode(enterScore(disputed, entry(id, 'A', 10, 7), player(by[0])))).toBe('scoreSettled');

    const input = { encounterId: id, gameNumber: 1, winner: 'A' as const };
    const set = run(disputed, overrideGame(disputed, { ...input, score: { a: 10, b: 8 } }, council()));
    expect(result(set, id)).toMatchObject({ score: { a: 10, b: 8 } });
    expect(result(set, id)!.scoreDisputed).toBeUndefined();
    expect(errorCode(enterScore(set, entry(id, 'A', 10, 7), player(by[0])))).toBe('scoreSettled');
    // The council can also settle that there is none.
    const none = run(disputed, overrideGame(disputed, input, council()));
    expect(result(none, id)!.scoreDisputed).toBeUndefined();
  });

  it('survives the undo of a decision made after it, and cannot be undone itself', () => {
    const { state, id, by } = decided();
    const scored = run(state, enterScore(state, entry(id, 'A', 10, 7), player(by[0])));
    const turned = run(scored, overrideGame(scored, { encounterId: id, gameNumber: 1, winner: 'B' }, council()));
    expect(result(turned, id)!.score).toBeUndefined();
    const last = turned.events.find((event) => event.type === 'gameOverridden')!;
    const back = run(turned, revertEvent(turned, { eventId: last.id }, council()));
    expect(result(back, id)).toMatchObject({ winner: 'A', score: { a: 10, b: 7 } });
    const own = scored.events[scored.events.length - 1];
    expect(errorCode(revertEvent(scored, { eventId: own.id }, council()))).toBe('notRevertible');
  });
});

describe('the encounters in the status message', () => {
  /** Plays every pairing that comes up; the score of every second game is known. */
  function play(teams: number): TournamentState {
    let state = createTournament(makeConfig());
    const named = makeTeams(teams).map((team) => ({ ...team, name: `${team.name} ${'x'.repeat(40)}` }));
    state = run(state, finaliseTeams(state, { teams: named, standby: [] }, system()));
    state = run(state, freezeLayout(state, system()));
    for (let count = 0; ; count++) {
      state = run(state, advance(state, system()));
      const [next] = activeEncounters(state);
      if (!next) return state;
      const input = { encounterId: next.encounter.id, gameNumber: next.gameNumber, winner: 'A' as const };
      const score = count % 2 === 0 ? { score: { a: 10, b: 7 } } : {};
      state = run(state, reportGame(state, { ...input, ...score }, system()));
    }
  }

  it('are all there, with their score when there is one', () => {
    const state = play(8);
    const text = encounterFields(state, 5700)
      .map(({ name, value }) => `${name}\n${value}`)
      .join('\n');
    const lines = text.split('\n').filter((line) => line.includes(' 1:0 ') || line.includes(' 2:0 '));
    expect(lines).toHaveLength(Object.values(state.encounters).filter(({ teamB }) => teamB !== null).length);
    expect(lines.filter((line) => line.includes('10:7')).length).toBeGreaterThan(0);
    expect(lines.filter((line) => !line.includes('(')).length).toBeGreaterThan(0);
    for (const { number } of state.rounds) expect(text).toContain(`Round ${number}\n`);
  });

  it('stay within the limits of Discord; the rounds that do not fit are named', () => {
    const state = play(32);
    const fields = encounterFields(state, 3000);
    expect(fields.length).toBeLessThanOrEqual(15);
    for (const { value } of fields) expect(value.length).toBeLessThanOrEqual(1024);
    expect(fields.reduce((sum, { name, value }) => sum + name.length + value.length, 0)).toBeLessThan(3300);
    expect(fields[0].name).toBe('Final');
    expect(fields[fields.length - 1]).toMatchObject({
      name: 'Earlier results',
      value: expect.stringContaining('round 1'),
    });
  });
});
