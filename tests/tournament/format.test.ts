import {
  advance,
  chunkLines,
  createTournament,
  finaliseTeams,
  formatCurrentEncounters,
  formatDuration,
  formatFinal,
  formatLayoutPreview,
  formatRankingReason,
  formatRounds,
  formatSchedule,
  formatStandings,
  freezeLayout,
  inlineName,
  pause,
  plainName,
  planLayout,
  reportGame,
  startGame,
  TournamentState,
  withdrawTeam,
} from '../../src/tournament';
import { council, deepFreeze, makeConfig, makeTeams, MINUTE, run, started, system, T0 } from './helpers';

const body = (chunk: string): string[] => chunk.split('\n').slice(1, -1);
const adv = (state: TournamentState): TournamentState => run(state, advance(state, system()));
const report = (
  state: TournamentState,
  encounterId: string,
  gameNumber: number,
  winner: 'A' | 'B',
  score?: [number, number],
) =>
  run(
    state,
    reportGame(
      state,
      { encounterId, gameNumber, winner, ...(score ? { score: { a: score[0], b: score[1] } } : {}) },
      system(),
    ),
  );

describe('names', () => {
  it('cannot break out of a code block', () => {
    expect(plainName('```evil``` `x`')).toBe("'''evil''' 'x'");
    expect(plainName('line\nbreak\ttab')).toBe('line break tab');
    expect(plainName('   ')).toBe('?');
    // Zero-width and direction-changing characters go without a trace.
    expect(plainName('a\u200bb\u202ec')).toBe('abc');
    expect(plainName('abcdefghijklmnopqrstuvwxyz', 10)).toBe('abcdefghi…');
    // The width is that of a code block: an emoji and a full-width character take two cells, an accent none.
    expect(plainName('😀😀😀😀😀😀', 5)).toBe('😀😀…');
    expect(plainName('山田太郎', 8)).toBe('山田太郎');
    expect(plainName('Zoe\u0308', 3)).toBe('Zoe\u0308');
  });

  it('neutralises markdown and mentions in normal text', () => {
    expect(inlineName('**bold** _it_ ~~s~~ ||spoiler||')).toBe(
      '\\*\\*bold\\*\\* \\_it\\_ \\~\\~s\\~\\~ \\|\\|spoiler\\|\\|',
    );
    expect(inlineName('@everyone')).toBe('@\u200beveryone');
    expect(inlineName('<@123456>')).toBe('\\<@\u200b123456\\>');
    expect(inlineName('<@&99> <#42>')).toBe('\\<@\u200b&99\\> \\<\\#42\\>');
    // Nothing is left that Discord would turn into a link: a zero-width space follows every dot and slash.
    expect(inlineName('[x](http://a.b)')).toBe('\\[x\\]\\(http\\:/\u200b/\u200ba.\u200bb\\)');
    expect(inlineName('`code`')).toBe("'code'");
  });
});

describe('chunkLines', () => {
  it('packs whole lines into code blocks below the limit and repeats the header', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `row ${String(i).padStart(2, '0')} ${'x'.repeat(30)}`);
    const chunks = chunkLines(lines, { maxLength: 300, header: ['HEADER'] });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(300);
      expect(chunk.startsWith('```\nHEADER\n')).toBe(true);
      expect(chunk.endsWith('\n```')).toBe(true);
    }
    expect(chunks.flatMap((chunk) => body(chunk).slice(1))).toEqual(lines);
  });

  it('uses 1900 characters by default and cuts a single line that is too long', () => {
    const chunks = chunkLines(Array.from({ length: 200 }, () => 'y'.repeat(99)));
    expect(chunks.every((chunk) => chunk.length <= 1900)).toBe(true);
    expect(chunks.length).toBe(Math.ceil(200 / 18));
    const [cut] = chunkLines(['z'.repeat(500)], { maxLength: 100 });
    expect(cut.length).toBeLessThanOrEqual(100);
    expect(chunkLines([])).toEqual([]);
  });
});

describe('layout preview', () => {
  it('formats durations', () => {
    expect([0, 45, 60, 65, 115, 148].map(formatDuration)).toEqual([
      '0 min',
      '45 min',
      '1 h',
      '1 h 05',
      '1 h 55',
      '2 h 28',
    ]);
  });

  it('is one compact line', () => {
    expect(formatLayoutPreview(planLayout(4))).toBe('4 teams -> round robin, 3 rounds + final, about 1 h 31');
    expect(formatLayoutPreview(planLayout(8))).toBe('8 teams -> Swiss, 4 rounds + final, about 1 h 50');
    expect(formatLayoutPreview(planLayout(8).chosen!)).toBe('8 teams -> Swiss, 4 rounds + final, about 1 h 50');
    expect(formatLayoutPreview(planLayout(16, { tournament: { base: { mapTimeLimitMinutes: 30 } } }))).toBe(
      '16 teams -> Swiss, 4 rounds + final, about 4 h 10 (over the cap of 2 h 30)',
    );
    expect(formatLayoutPreview(planLayout(3), 3)).toBe('3 teams -> no layout yet: 3 teams, at least 4 are needed');
  });
});

describe('tables', () => {
  function sample(): TournamentState {
    let state = adv(started(5));
    state = report(state, 'weekly:r1m1', 1, 'A', [10, 4]);
    return run(state, startGame(state, { encounterId: 'weekly:r1m2' }, system()));
  }

  it('lists rounds with results, running games and byes', () => {
    const state = sample();
    expect(formatRounds(state)).toEqual([
      [
        '```',
        'Round 1 of 5',
        '  *Team 1 1:0  Team 4 (10:4)',
        '   Team 2   v  Team 3 (game 1 running)',
        '   Team 5 bye',
        '```',
      ].join('\n'),
    ]);
    const withdrawn = run(state, withdrawTeam(state, { teamId: 'T3' }, council()));
    expect(body(formatRounds(withdrawn)[0])[2]).toBe('  *Team 2 +:-  Team 3 (Team 3 forfeits)');
    expect(formatRounds(started(4))).toEqual(['```\nNo rounds yet.\n```']);
  });

  it('shows the standings with the tiebreaker that separates each team from the one above', () => {
    const state = sample();
    expect(body(formatStandings(state)[0])).toEqual([
      ' #  Team    Pts    W-L  Games  Score  by',
      ' 1  Team 1    1    1-0     +1     +6',
      // The bye counts 1-0 in games, like the win of Team 1: only the score separates them.
      ' 2  Team 5    1    1-0     +1      0  score',
      ' 3  Team 2    0    0-0      0      0  pts',
      ' 4  Team 3    0    0-0      0      0  seed',
      ' 5  Team 4    0    0-1     -1     -6  games',
    ]);
    expect(formatRankingReason(state, 'T5', 'T1')).toBe('Team 1 ranks above Team 5 on score difference: 6 v 0.');
    expect(formatRankingReason(state, 'T3', 'T2')).toBe('Team 2 ranks above Team 3 on seed: seed 2 v seed 3.');
    expect(formatRankingReason(state, 'T1', 'T1')).toBe('These teams cannot be compared.');

    const withdrawn = run(state, withdrawTeam(state, { teamId: 'T1' }, council()));
    // Round robin: the result against a withdrawn team is a win without play (1-0), so no scores are left to show.
    expect(body(formatStandings(withdrawn)[0]).pop()).toBe(' 5  Team 1 (out)    0    0-1     -1  out');
    expect(formatRankingReason(withdrawn, 'T1', 'T4')).toBe(
      'Team 4 ranks above Team 1, which has left the tournament.',
    );
  });

  it('shows Buchholz for Swiss and hides the score column without scores', () => {
    let state = adv(started(8));
    state = report(state, 'weekly:r1m1', 1, 'A');
    const [header, first] = body(formatStandings(state)[0]);
    expect(header).toBe(' #  Team    Pts    W-L  Games   BH  by');
    expect(first).toMatch(/^ 1  Team \d    1    1-0     \+1    0$/);
  });

  it('shows drawn games and a W-D-L column once there is a draw', () => {
    let state = adv(started(4, { base: { allowDraws: true } }));
    state = run(
      state,
      reportGame(state, { encounterId: 'weekly:r1m1', gameNumber: 1, winner: 'draw', score: { a: 5, b: 5 } }, system()),
    );
    expect(body(formatRounds(state)[0])[1]).toBe('   Team 1 0.5:0.5  Team 4 (5:5; draw)');
    expect(body(formatStandings(state)[0]).slice(0, 2)).toEqual([
      ' #  Team    Pts    W-D-L  Games  Score  by',
      ' 1  Team 1  0.5    0-1-0      0      0',
    ]);
  });

  it('shows what is running now', () => {
    const state = sample();
    expect(formatCurrentEncounters(state, T0)).toEqual(['```\nRound 1  Team 2   v Team 3\n```']);
    expect(formatCurrentEncounters(run(state, pause(state, {}, council())))).toEqual([
      '```\nThe tournament is paused.\n```',
    ]);
  });

  it('shows the final', () => {
    let state = started(4);
    expect(formatFinal(state)).toEqual(['```\nThe final is played by the top two of the standings.\n```']);
    for (let round = 1; round <= 3; round++) {
      state = adv(state);
      for (const id of state.rounds[round - 1].encounterIds) state = report(state, id, 1, 'A');
    }
    state = adv(state);
    state = report(state, 'weekly:final', 1, 'A', [10, 8]);
    expect(formatCurrentEncounters(state)).toEqual(['```\nFinal    Team 3 1:0 Team 1  game 2 of 3\n```']);
    state = run(
      state,
      reportGame(
        state,
        { encounterId: 'weekly:final', gameNumber: 2, winner: 'B', score: { a: 5, b: 5 }, drawAtTimeLimit: true },
        system(),
      ),
    );
    state = report(state, 'weekly:final', 3, 'B');
    expect(body(formatFinal(state)[0])).toEqual([
      'Final (best of 3)',
      '   Team 3 1:2 *Team 1 (10:8, 5:5)',
      '  Game 1: Team 3 10:8',
      '  Game 2: Team 1 5:5 (after a draw at the time limit)',
      '  Game 3: Team 1',
      'Winner: Team 1',
    ]);
  });

  it('shows the schedule relative to now', () => {
    const state = sample();
    expect(body(formatSchedule(state, T0 + 3 * MINUTE)[0])).toEqual([
      'Round 1   running, up to 11 min left',
      'Round 2   in 16 min',
      'Round 3   in 35 min',
      'Round 4   in 54 min',
      'Round 5   in 1 h 13',
      'Final     in 1 h 32',
      'Expected end in about 2 h 06',
    ]);
  });

  it('keeps hostile team names inside the table and every chunk below the limit', () => {
    const names = [
      '```',
      '@everyone `rm -rf`',
      '<@1234567890>',
      '**bold**\n# heading',
      'x'.repeat(80),
      '😀'.repeat(40),
    ];
    const teams = makeTeams(16).map((team, index) => ({ ...team, name: names[index % names.length] }));
    let state = deepFreeze(createTournament(makeConfig()));
    state = run(state, finaliseTeams(state, { teams }, system()));
    state = run(state, freezeLayout(state, system()));
    for (let round = 1; round <= state.layout!.plan.rounds; round++) {
      state = adv(state);
      for (const id of state.rounds[round - 1].encounterIds) {
        if (state.encounters[id].teamB !== null) state = report(state, id, 1, 'A', [10, round]);
      }
    }
    const outputs = [
      ...formatStandings(state, { maxLength: 500 }),
      ...formatRounds(state, { maxLength: 500 }),
      ...formatStandings(state),
      ...formatRounds(state),
      ...formatFinal(adv(state)),
      ...formatCurrentEncounters(adv(state)),
    ];
    expect(formatStandings(state, { maxLength: 500 }).length).toBeGreaterThan(1);
    for (const chunk of outputs) {
      expect(chunk.length).toBeLessThanOrEqual(1900);
      expect(chunk.startsWith('```\n')).toBe(true);
      expect(chunk.endsWith('\n```')).toBe(true);
      // The only backticks are the two fences, and no row was wrapped by a line break in a name.
      expect(chunk.slice(3, -3)).not.toContain('`');
    }
    for (const chunk of formatStandings(state, { maxLength: 500 })) {
      expect(chunk.length).toBeLessThanOrEqual(500);
      for (const row of body(chunk).slice(1)) expect(row).toMatch(/^ ?\d+  .+ \d+-\d+ /);
    }
    const allRows = formatStandings(state, { maxLength: 500 }).flatMap((chunk) => body(chunk).slice(1));
    expect(allRows).toHaveLength(16);
  });
});
