import { computeCapacity, SignUp } from '../../src/tournament/capacity';
import { estimateLayout, minSwissRounds, planLayout, roundRobinRounds } from '../../src/tournament/planning';
import {
  applySettingsPatch,
  DEFAULT_SETTINGS,
  resolveSettings,
  validateSettingsPatch,
} from '../../src/tournament/settings';
import { SettingsLevels } from '../../src/tournament/types';

const withMapLimit = (minutes: number): SettingsLevels => ({ tournament: { base: { mapTimeLimitMinutes: minutes } } });

describe('settings', () => {
  it('has the agreed defaults', () => {
    expect(resolveSettings()).toMatchObject({
      mapTimeLimitMinutes: 10,
      breakMinutes: 5,
      overheadMinutes: 4,
      bestOf: 1,
      maxDurationMinutes: 150,
      minTeams: 4,
    });
    expect(resolveSettings({}, { stage: 'final' }).bestOf).toBe(3);
  });

  it('resolves gamemode -> tournament -> stage -> kind', () => {
    const levels: SettingsLevels = {
      gamemode: { base: { teamSize: 3, mapTimeLimitMinutes: 12, breakMinutes: 3 } },
      tournament: {
        base: { mapTimeLimitMinutes: 15 },
        stage: { main: { breakMinutes: 7 }, final: { breakMinutes: 10 } },
        kind: { final: { bestOf: 5, breakMinutes: 11 } },
      },
    };
    expect(resolveSettings(levels)).toMatchObject({ teamSize: 3, mapTimeLimitMinutes: 15, breakMinutes: 7, bestOf: 1 });
    expect(resolveSettings(levels, { stage: 'final' })).toMatchObject({
      teamSize: 3,
      mapTimeLimitMinutes: 15,
      breakMinutes: 11,
      bestOf: 5,
    });
  });

  it('keeps the final a best-of-3 when a level only sets the general bestOf', () => {
    const levels: SettingsLevels = { gamemode: { base: { bestOf: 1 } }, tournament: { base: { bestOf: 1 } } };
    expect(resolveSettings(levels, { stage: 'final' }).bestOf).toBe(3);
    expect(resolveSettings({ gamemode: { kind: { final: { bestOf: 1 } } } }, { stage: 'final' }).bestOf).toBe(1);
  });

  it('removes optional settings with null and merges the extra bag', () => {
    const levels: SettingsLevels = {
      gamemode: { base: { maxTeams: 8, extra: { a: 1, b: 1 } } },
      tournament: { base: { maxTeams: null, extra: { b: 2 } } },
    };
    const resolved = resolveSettings(levels);
    expect(resolved.maxTeams).toBeUndefined();
    expect(resolved.extra).toEqual({ a: 1, b: 2 });
    expect(DEFAULT_SETTINGS.extra).toEqual({});
  });

  it('patches one scope without touching its input', () => {
    const before = { base: { bestOf: 1 } };
    const after = applySettingsPatch(before, { level: 'kind', kind: 'final' }, { bestOf: 5 });
    expect(before).toEqual({ base: { bestOf: 1 } });
    expect(after).toEqual({ base: { bestOf: 1 }, kind: { final: { bestOf: 5 } } });
  });

  it('validates patches', () => {
    expect(validateSettingsPatch({ bestOf: 3, mapTimeLimitMinutes: 15, maxTeams: null })).toEqual([]);
    expect(validateSettingsPatch({ bestOf: 2 })).toHaveLength(1);
    expect(validateSettingsPatch({ teamSize: 0, breakMinutes: -1 })).toHaveLength(2);
    expect(validateSettingsPatch({ nonsense: 1 } as never)).toHaveLength(1);
    expect(validateSettingsPatch({ mapSelection: { mode: 'dice' } as never })).toHaveLength(1);
  });
});

describe('planLayout', () => {
  it('counts rounds', () => {
    expect([4, 5, 6, 7, 8].map(roundRobinRounds)).toEqual([3, 5, 5, 7, 7]);
    expect([4, 5, 8, 9, 16].map(minSwissRounds)).toEqual([2, 3, 3, 4, 4]);
  });

  it('estimates rounds, breaks and the final at their maximum length', () => {
    // 3 rounds of 10 + 4, a break of 5 after each round, a best-of-3 final of 3 x 10 + 4.
    const main = resolveSettings();
    const final = resolveSettings({}, { stage: 'final' });
    expect(estimateLayout(4, 3, main, final).totalMinutes).toBe(3 * 14 + 3 * 5 + 34);
  });

  it('plans the defaults: round robin while it fits, Swiss with as many rounds as fit otherwise', () => {
    const table = [];
    for (let teams = 4; teams <= 16; teams++) {
      const plan = planLayout(teams).chosen!;
      table.push([teams, plan.format, plan.rounds, plan.estimatedMinutes, plan.overCap]);
    }
    expect(table).toEqual([
      [4, 'roundRobin', 3, 91, false],
      [5, 'roundRobin', 5, 129, false],
      [6, 'roundRobin', 5, 129, false],
      [7, 'swiss', 6, 148, false],
      [8, 'swiss', 6, 148, false],
      [9, 'swiss', 6, 148, false],
      [10, 'swiss', 6, 148, false],
      [11, 'swiss', 6, 148, false],
      [12, 'swiss', 6, 148, false],
      [13, 'swiss', 6, 148, false],
      [14, 'swiss', 6, 148, false],
      [15, 'swiss', 6, 148, false],
      [16, 'swiss', 6, 148, false],
    ]);
  });

  it('plans a 15 minute map limit: 5 and 6 teams become Swiss', () => {
    const table = [];
    for (let teams = 4; teams <= 16; teams++) {
      const plan = planLayout(teams, withMapLimit(15)).chosen!;
      table.push([teams, plan.format, plan.rounds, plan.estimatedMinutes, plan.overCap]);
    }
    // round 19, break 5, final 49: r rounds take 24 r + 49.
    expect(table).toEqual([
      [4, 'roundRobin', 3, 121, false],
      [5, 'swiss', 4, 145, false],
      [6, 'swiss', 4, 145, false],
      [7, 'swiss', 4, 145, false],
      [8, 'swiss', 4, 145, false],
      [9, 'swiss', 4, 145, false],
      [10, 'swiss', 4, 145, false],
      [11, 'swiss', 4, 145, false],
      [12, 'swiss', 4, 145, false],
      [13, 'swiss', 4, 145, false],
      [14, 'swiss', 4, 145, false],
      [15, 'swiss', 4, 145, false],
      [16, 'swiss', 4, 145, false],
    ]);
  });

  it('lists the rejected candidates with their estimates and reasons', () => {
    const result = planLayout(8);
    expect(result.candidates.map((c) => [c.format, c.rounds, c.estimatedMinutes, c.chosen])).toEqual([
      ['roundRobin', 7, 167, false],
      ['swiss', 6, 148, true],
      ['swiss', 5, 129, false],
      ['swiss', 4, 110, false],
      ['swiss', 3, 91, false],
    ]);
    expect(result.candidates[0].reason).toContain('167 min exceed the cap of 150 min');
  });

  it('returns the minimum Swiss layout flagged as over the cap when nothing fits', () => {
    const result = planLayout(16, { tournament: { base: { mapTimeLimitMinutes: 30 } } });
    expect(result.chosen).toMatchObject({ format: 'swiss', rounds: 4, overCap: true });
    expect(result.candidates.filter((c) => c.fitsCap)).toEqual([]);
    expect(result.candidates.filter((c) => c.chosen)).toHaveLength(1);
  });

  it('plays a round in waves when there are fewer servers than encounters', () => {
    // 8 teams, 4 encounters, 2 servers: a round takes 2 x 14.
    const plan = planLayout(8, { tournament: { base: { maxParallelEncounters: 2 } } }).chosen!;
    expect(plan.breakdown).toMatchObject({ encountersPerRound: 4, wavesPerRound: 2, roundMinutes: 28 });
    // r rounds take 33 r + 34 <= 150: 3 rounds.
    expect(plan).toMatchObject({ format: 'swiss', rounds: 3, estimatedMinutes: 133 });
    expect(planLayout(8, { tournament: { base: { maxParallelEncounters: 4 } } }).chosen!.rounds).toBe(6);
  });

  it('refuses fewer teams than minTeams', () => {
    expect(planLayout(3).chosen).toBeNull();
    expect(planLayout(3).reason).toContain('at least 4');
    expect(planLayout(3, { tournament: { base: { minTeams: 2 } } }).chosen).toMatchObject({
      format: 'roundRobin',
      rounds: 3,
    });
  });

  it('never picks a plan over the cap when a candidate fits', () => {
    for (const mapLimit of [5, 10, 15, 20, 30]) {
      for (const parallel of [undefined, 1, 2, 3]) {
        for (let teams = 4; teams <= 20; teams++) {
          const result = planLayout(teams, {
            tournament: { base: { mapTimeLimitMinutes: mapLimit, maxParallelEncounters: parallel } },
          });
          const anyFits = result.candidates.some((c) => c.fitsCap);
          expect(result.chosen!.overCap).toBe(!anyFits);
          if (result.chosen!.format === 'swiss') {
            expect(result.chosen!.rounds).toBeLessThan(roundRobinRounds(teams));
            expect(result.chosen!.rounds).toBeGreaterThanOrEqual(minSwissRounds(teams));
          }
        }
      }
    }
  });
});

describe('computeCapacity', () => {
  const players = (...ids: string[]): SignUp[] => ids.map((id) => ({ kind: 'player', id }));
  const team = (id: string, size = 2): SignUp => ({
    kind: 'team',
    id,
    players: Array.from({ length: size }, (_, i) => `${id}-${i}`),
  });

  it('admits every complete team and tells how many players unlock the next one', () => {
    const result = computeCapacity({
      signUps: [team('T1'), ...players('a', 'b', 'c'), team('T2'), ...players('d', 'e')],
      teamSize: 2,
      minTeams: 4,
    });
    expect(result).toMatchObject({
      admittedTeams: ['T1', 'T2'],
      admittedFreeAgents: ['a', 'b', 'c', 'd'],
      draftedTeamCount: 2,
      teamCount: 4,
      playerCount: 8,
      waitlistedPlayers: ['e'],
      playersToNextTeam: 1,
      canStart: true,
      teamsToMinimum: 0,
    });
  });

  it('cannot start below minTeams and says what is missing', () => {
    const result = computeCapacity({ signUps: [team('T1'), ...players('a', 'b', 'c')], teamSize: 2, minTeams: 4 });
    expect(result).toMatchObject({ teamCount: 2, canStart: false, teamsToMinimum: 2, playersToMinimum: 3 });
    expect(result.waitlistedPlayers).toEqual(['c']);
  });

  it('hands out maxTeams slots in sign-up order', () => {
    const result = computeCapacity({
      signUps: [...players('a'), team('T1'), ...players('b', 'c'), team('T2'), ...players('d')],
      teamSize: 2,
      minTeams: 2,
      maxTeams: 2,
    });
    // T1 takes the first slot, a + b the second; T2 and everybody after are waitlisted.
    expect(result).toMatchObject({
      admittedTeams: ['T1'],
      admittedFreeAgents: ['a', 'b'],
      waitlistedTeams: ['T2'],
      waitlistedPlayers: ['c', 'd'],
      playersToNextTeam: null,
    });
  });

  it('does not admit incomplete premade teams', () => {
    const result = computeCapacity({ signUps: [team('T1', 1), team('T2')], teamSize: 2, minTeams: 2 });
    expect(result).toMatchObject({ admittedTeams: ['T2'], incompleteTeams: ['T1'], teamCount: 1 });
  });
});
