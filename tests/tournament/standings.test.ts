import { computeStandings, EncounterResult, explainRanking, StandingsTeam } from '../../src/tournament/standings';

const teams = (n: number, withdrawn: string[] = []): StandingsTeam[] =>
  Array.from({ length: n }, (_, i) => ({ id: `T${i + 1}`, seed: i + 1, withdrawn: withdrawn.includes(`T${i + 1}`) }));

/** `win('T1', 'T2')`: T1 beat T2 1-0 in games; scores optional. */
const win = (
  winner: string,
  loser: string,
  score?: [number, number],
  games: [number, number] = [1, 0],
): EncounterResult => ({
  teamA: winner,
  teamB: loser,
  winner: 'A',
  gamesA: games[0],
  gamesB: games[1],
  scoreA: score?.[0] ?? 0,
  scoreB: score?.[1] ?? 0,
});
const bye = (team: string, winsNeeded?: number): EncounterResult => ({
  teamA: team,
  teamB: null,
  winner: 'A',
  gamesA: 0,
  gamesB: 0,
  scoreA: 0,
  scoreB: 0,
  ...(winsNeeded !== undefined ? { winsNeeded } : {}),
});
const order = (rows: Array<{ teamId: string }>): string[] => rows.map((row) => row.teamId);

describe('computeStandings', () => {
  it('orders by points and counts a bye as a win', () => {
    const rows = computeStandings({
      format: 'roundRobin',
      teams: teams(3),
      results: [win('T3', 'T1'), win('T3', 'T2'), bye('T2')],
    });
    expect(rows.map((r) => [r.teamId, r.rank, r.points, r.played, r.byes])).toEqual([
      ['T3', 1, 2, 2, 0],
      ['T2', 2, 1, 2, 1],
      ['T1', 3, 0, 1, 0],
    ]);
    expect(rows[1].decidedBy).toBe('points');
  });

  it('counts a bye as the narrowest win of its best-of, so the game difference does not punish it', () => {
    // T1 and T2 both have one win; T2 got its by a bye.
    const single = computeStandings({ format: 'roundRobin', teams: teams(3), results: [win('T1', 'T3'), bye('T2')] });
    expect(single.map((r) => [r.teamId, r.points, r.gamesWon, r.gamesLost, r.gameDiff])).toEqual([
      ['T1', 1, 1, 0, 1],
      ['T2', 1, 1, 0, 1],
      ['T3', 0, 0, 1, -1],
    ]);
    // Level on games: the seed decides, not the bye.
    expect(single[1].decidedBy).toBe('seed');
    // In a best-of-3 a bye is 2-0, as good as a clean win and better than a 2-1.
    const bestOf3 = computeStandings({
      format: 'roundRobin',
      teams: teams(4),
      results: [win('T1', 'T3', undefined, [2, 1]), bye('T2', 2), bye('T4', 2)],
    });
    expect(bestOf3.map((r) => [r.teamId, r.gameDiff])).toEqual([
      ['T2', 2],
      ['T4', 2],
      ['T1', 1],
      ['T3', -1],
    ]);
    expect(bestOf3[2].decidedBy).toBe('gameDiff');
  });

  it('counts a bye as an opponent with the own points in Buchholz', () => {
    // After two rounds of five teams: T1 beat T2 and T3; T4 had a bye and beat T5; T5 had ... nothing yet.
    const rows = computeStandings({
      format: 'swiss',
      teams: teams(5),
      results: [win('T1', 'T2'), win('T4', 'T5'), bye('T3'), win('T1', 'T3'), bye('T4'), win('T2', 'T5')],
    });
    const of = (id: string) => rows.find((r) => r.teamId === id)!;
    // T1: T2 (1) + T3 (1). T4: T5 (0) + itself (2). T3: T1 (2) + itself (1). T2: T1 (2) + T5 (0).
    expect([of('T1').buchholz, of('T4').buchholz, of('T3').buchholz, of('T2').buchholz]).toEqual([2, 2, 3, 2]);
    // Without the rule T3 (1 point, one bye) would have 2 and rank behind T2 on seed; with it, it is ahead.
    expect(order(rows)).toEqual(['T1', 'T4', 'T3', 'T2', 'T5']);
    expect(explainRanking(rows, 'T3', 'T2')).toMatchObject({ criterion: 'buchholz', higherValue: 3, lowerValue: 2 });
    // In a round robin Buchholz is reported but not used.
    expect(computeStandings({ format: 'roundRobin', teams: teams(2), results: [bye('T1')] })[0].buchholz).toBe(1);
  });

  it('uses the direct encounter between two tied teams', () => {
    // T1 and T2 both have 2 wins; T2 beat T1, although T1 has the better game difference and seed.
    const rows = computeStandings({
      format: 'roundRobin',
      teams: teams(4),
      results: [
        win('T2', 'T1', undefined, [2, 1]),
        win('T1', 'T3', undefined, [2, 0]),
        win('T1', 'T4', undefined, [2, 0]),
        win('T2', 'T3', undefined, [2, 1]),
        win('T4', 'T2'),
        win('T3', 'T4'),
      ],
    });
    expect(order(rows)).toEqual(['T2', 'T1', 'T3', 'T4']);
    expect(explainRanking(rows, 'T1', 'T2')).toEqual({
      higher: 'T2',
      lower: 'T1',
      criterion: 'headToHead',
      higherValue: 1,
      lowerValue: 0,
    });
    expect(explainRanking(rows, 'T2', 'T3')).toMatchObject({ criterion: 'points', higherValue: 2, lowerValue: 1 });
  });

  it('falls through to game difference when head-to-head is a circle', () => {
    // T1 > T2 > T3 > T1, all beat T4: 2 points each, one win each among themselves.
    const rows = computeStandings({
      format: 'roundRobin',
      teams: teams(4),
      results: [
        win('T1', 'T2', undefined, [2, 1]),
        win('T2', 'T3', undefined, [2, 0]),
        win('T3', 'T1', undefined, [2, 1]),
        win('T1', 'T4', undefined, [2, 1]),
        win('T2', 'T4', undefined, [2, 1]),
        win('T3', 'T4', undefined, [2, 0]),
      ],
    });
    // Game difference: T1 +1 -1 +1 = +1, T2 -1 +2 +1 = +2, T3 -2 +1 +2 = +1; T1 before T3 by seed.
    expect(order(rows)).toEqual(['T2', 'T1', 'T3', 'T4']);
    expect(rows[1].decidedBy).toBe('gameDiff');
    expect(rows[2].decidedBy).toBe('seed');
    expect(explainRanking(rows, 'T3', 'T1')).toMatchObject({ higher: 'T1', criterion: 'seed', higherValue: 1 });
  });

  it('orders a three-way tie by the wins among the tied teams when they differ', () => {
    // T1, T2 and T3 have 2 points behind T5 (3). Among the three: T3 beat both, T2 beat T1.
    const rows = computeStandings({
      format: 'roundRobin',
      teams: teams(5),
      results: [
        win('T3', 'T1'),
        win('T3', 'T2'),
        win('T2', 'T1'),
        win('T1', 'T4'),
        win('T1', 'T5'),
        win('T2', 'T4'),
        win('T4', 'T3'),
        win('T5', 'T3'),
        win('T5', 'T2'),
        win('T5', 'T4'),
      ],
    });
    expect(rows.map((row) => [row.teamId, row.points])).toEqual([
      ['T5', 3],
      ['T3', 2],
      ['T2', 2],
      ['T1', 2],
      ['T4', 1],
    ]);
    expect(rows[2].decidedBy).toBe('headToHead');
    expect(explainRanking(rows, 'T1', 'T3')).toMatchObject({
      higher: 'T3',
      criterion: 'headToHead',
      higherValue: 2,
      lowerValue: 0,
    });
  });

  it('skips head-to-head in Swiss when the tied teams have not all met, and uses Buchholz', () => {
    // T1 and T2 have 1 point and never met. T1 beat T3 (1 point), T2 beat T4 (0 points).
    const rows = computeStandings({
      format: 'swiss',
      teams: teams(5),
      results: [win('T2', 'T4'), win('T1', 'T3'), win('T3', 'T5')],
    });
    expect(order(rows).slice(0, 3)).toEqual(['T1', 'T3', 'T2']);
    expect(rows.find((r) => r.teamId === 'T1')!.buchholz).toBe(1);
    expect(rows.find((r) => r.teamId === 'T2')!.buchholz).toBe(0);
    // T1 v T3 met (T1 won): head-to-head. T3 v T2 never met: Buchholz (T3 met T1 and T5 = 1, T2 met T4 = 0).
    expect(explainRanking(rows, 'T1', 'T2')).toMatchObject({ criterion: 'buchholz', higherValue: 1, lowerValue: 0 });
  });

  it('does not use Buchholz in a round robin', () => {
    const rows = computeStandings({
      format: 'roundRobin',
      teams: teams(4),
      results: [win('T2', 'T4'), win('T1', 'T3'), win('T3', 'T4')],
    });
    expect(rows.flatMap((row) => row.tiebreaks.map((t) => t.criterion))).not.toContain('buchholz');
  });

  it('uses the score difference when scores were recorded', () => {
    const rows = computeStandings({
      format: 'swiss',
      teams: teams(4),
      results: [win('T2', 'T4', [10, 2]), win('T1', 'T3', [10, 8])],
    });
    expect(order(rows)).toEqual(['T2', 'T1', 'T3', 'T4']);
    expect(explainRanking(rows, 'T1', 'T2')).toMatchObject({ criterion: 'scoreDiff', higherValue: 8, lowerValue: 2 });
    expect(explainRanking(rows, 'T3', 'T4')).toMatchObject({ higher: 'T3', criterion: 'scoreDiff' });
  });

  it('takes a result as it is reported, and gives a double forfeit to nobody', () => {
    const rows = computeStandings({
      format: 'swiss',
      teams: teams(4),
      results: [
        // What getStandings reports for a forfeit is tested with the core; here the numbers are just counted.
        { teamA: 'T1', teamB: 'T2', winner: 'A', gamesA: 0, gamesB: 1, scoreA: 0, scoreB: 0 },
        { teamA: 'T3', teamB: 'T4', winner: null, gamesA: 0, gamesB: 0, scoreA: 0, scoreB: 0 },
      ],
    });
    expect(rows.map((r) => [r.teamId, r.points, r.losses, r.gameDiff])).toEqual([
      ['T1', 1, 0, -1],
      ['T2', 0, 1, 1],
      ['T3', 0, 1, 0],
      ['T4', 0, 1, 0],
    ]);
  });

  it('gives half a point each for a drawn encounter, also head-to-head', () => {
    const draw: EncounterResult = {
      teamA: 'T2',
      teamB: 'T1',
      winner: null,
      drawn: true,
      gamesA: 0,
      gamesB: 0,
      scoreA: 4,
      scoreB: 4,
    };
    const rows = computeStandings({
      format: 'roundRobin',
      teams: teams(4),
      results: [draw, win('T3', 'T4'), win('T1', 'T3'), win('T4', 'T2')],
    });
    // T1 1.5; T3 and T4 1 each, T3 won their encounter; T2 0.5.
    expect(rows.map((row) => [row.teamId, row.points, row.draws])).toEqual([
      ['T1', 1.5, 1],
      ['T3', 1, 0],
      ['T4', 1, 0],
      ['T2', 0.5, 1],
    ]);
    expect(rows[2].decidedBy).toBe('headToHead');
    // Two teams that only drew against each other are level head-to-head and go on to the next tiebreaker.
    const level = computeStandings({ format: 'roundRobin', teams: teams(2), results: [draw] });
    expect(explainRanking(level, 'T1', 'T2')).toMatchObject({ higher: 'T1', criterion: 'seed' });
  });

  it('lists withdrawn teams last', () => {
    const rows = computeStandings({
      format: 'swiss',
      teams: teams(3, ['T1']),
      results: [win('T1', 'T2'), win('T1', 'T3')],
    });
    expect(order(rows)).toEqual(['T2', 'T3', 'T1']);
    expect(rows[2]).toMatchObject({ withdrawn: true, points: 2, decidedBy: 'active' });
  });

  it('round robin: treats every active team the same against a withdrawn team', () => {
    // T4 beat T1 9-0, lost to T2 0-9, then left before meeting T3 (which got a bye instead).
    const results = [win('T4', 'T1', [9, 0]), win('T2', 'T4', [9, 0]), bye('T3')];
    const before = computeStandings({ format: 'roundRobin', teams: teams(4), results });
    expect(before.map((r) => [r.teamId, r.points])).toEqual([
      ['T2', 1],
      ['T3', 1],
      ['T4', 1],
      ['T1', 0],
    ]);
    const after = computeStandings({ format: 'roundRobin', teams: teams(4, ['T4']), results });
    // Lost to it, beat it or never met it: one win without play each, 1-0 in games, no score.
    expect(after.map((r) => [r.teamId, r.points, r.gameDiff, r.scoreDiff])).toEqual([
      ['T1', 1, 1, 0],
      ['T2', 1, 1, 0],
      ['T3', 1, 1, 0],
      ['T4', 0, -2, 0],
    ]);
    // In a best-of-3 each of these wins is 2-0.
    const bestOf3 = results.map((result) => ({ ...result, winsNeeded: 2 }));
    const rows = computeStandings({ format: 'roundRobin', teams: teams(4, ['T4']), results: bestOf3 });
    expect(rows.map((r) => r.gameDiff)).toEqual([2, 2, 2, -4]);
  });

  it('round robin: the results of a team that left after its whole schedule stand', () => {
    const results = [win('T4', 'T1', [9, 0]), win('T2', 'T4', [9, 0]), win('T3', 'T4', [5, 4])];
    const stand = teams(4).map((team) => (team.id === 'T4' ? { ...team, withdrawn: true, resultsStand: true } : team));
    const rows = computeStandings({ format: 'roundRobin', teams: stand, results });
    expect(rows.map((r) => [r.teamId, r.points, r.scoreDiff])).toEqual([
      ['T2', 1, 9],
      ['T3', 1, 1],
      ['T1', 0, -9],
      ['T4', 1, -1],
    ]);
    expect(rows[3].decidedBy).toBe('active');
    // Two teams that left, one early and one late: the late one is treated like an active team against the other.
    const both = stand.map((team) => (team.id === 'T1' ? { ...team, withdrawn: true } : team));
    const mixed = computeStandings({ format: 'roundRobin', teams: both, results });
    expect(mixed.find((r) => r.teamId === 'T4')).toMatchObject({ wins: 1, losses: 2, scoreDiff: -10 });
    expect(mixed.find((r) => r.teamId === 'T1')).toMatchObject({ wins: 0, losses: 1, scoreDiff: 0 });
  });

  it('Swiss: results against a withdrawn team stand', () => {
    const rows = computeStandings({
      format: 'swiss',
      teams: teams(4, ['T4']),
      results: [win('T4', 'T1', [9, 0]), win('T2', 'T4', [9, 0])],
    });
    expect(rows.map((r) => [r.teamId, r.points, r.scoreDiff])).toEqual([
      ['T2', 1, 9],
      // T1 and T3 never met: Buchholz. T1 met T4 (1 point), T3 met nobody.
      ['T1', 0, -9],
      ['T3', 0, 0],
      ['T4', 1, 0],
    ]);
  });
});
