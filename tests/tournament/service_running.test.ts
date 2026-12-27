/** The pure rules of running a tournament (src/tournament/service/running.ts), on states built with the real core. */
import {
  advance,
  createTournament,
  DEFAULT_SETTINGS,
  EncounterState,
  finaliseTeams,
  forfeitEncounter,
  MAX_TEAM_NAME_LENGTH,
  substitutePlayer,
  TournamentState,
  withdrawPlayer,
  withdrawTeam,
} from '../../src/tournament';
import { CapacityRules, Enrolment, Roster } from '../../src/tournament/service/enrolment';
import {
  buildTeams,
  closeCheckIn,
  DEFAULT_RUN_SETTINGS,
  DraftRequest,
  mapPoolFor,
  matchNamesOf,
  participantsOf,
  placeOf,
  placeText,
  readyTimeoutMsOf,
  runSettingsOf,
  canStillBeDecided,
  gameDurationText,
  shortTournamentName,
  teamNameOf,
  voteTimeoutMsOf,
} from '../../src/tournament/service/running';
import { GamemodeConfig } from '../../src/types';
import { council, makeConfig, run, started, system } from './helpers';

const characters = (text: string): number => Array.from(text).length;

describe('run settings', () => {
  it('are a forfeit on a missed ready-up and 5 minutes of grace unless the tournament says otherwise', () => {
    expect(DEFAULT_RUN_SETTINGS).toEqual({
      onReadyTimeout: 'forfeit',
      voteGraceMinutes: 5,
      suspiciousGameMinutes: 3,
      maxMissedReadyUps: 2,
      shortTeamWaitMinutes: 5,
      scoreEntryMinutes: 2,
      maxGameScore: null,
      minCheckinMinutes: 10,
      premadeTeams: true,
      mapVoting: true,
      mapPoolSize: 5,
      minVotedMaps: 3,
      councilElection: true,
      councilSeats: 3,
      councilMinVotes: 3,
    });
    expect(runSettingsOf({ extra: {} })).toEqual(DEFAULT_RUN_SETTINGS);
    expect(runSettingsOf({ extra: undefined as any })).toEqual(DEFAULT_RUN_SETTINGS);
    expect(runSettingsOf(DEFAULT_SETTINGS)).toEqual(DEFAULT_RUN_SETTINGS);
  });

  it('a highest score is optional: only a whole number from 1 to 9999 is one', () => {
    const highest = (maxGameScore: unknown) => runSettingsOf({ extra: { maxGameScore } }).maxGameScore;
    expect([1, 30, 9999].map(highest)).toEqual([1, 30, 9999]);
    expect([null, undefined, 0, -1, 1.5, 10_000, '30'].map(highest)).toEqual(Array(7).fill(null));
  });

  it('are read from the extra bag, each on its own', () => {
    expect(runSettingsOf({ extra: { onReadyTimeout: 'council', voteGraceMinutes: 7 } })).toEqual({
      ...DEFAULT_RUN_SETTINGS,
      onReadyTimeout: 'council',
      voteGraceMinutes: 7,
    });
    expect(runSettingsOf({ extra: { onReadyTimeout: 'council' } }).voteGraceMinutes).toBe(5);
    expect(runSettingsOf({ extra: { voteGraceMinutes: 5 } }).onReadyTimeout).toBe('forfeit');
  });

  it.each(['cancel', '', null, true, 1])('fall back to a forfeit for the ready-timeout rule %p', (onReadyTimeout) => {
    expect(runSettingsOf({ extra: { onReadyTimeout } }).onReadyTimeout).toBe('forfeit');
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 24 * 60 + 1, '5', null])(
    'fall back to 5 minutes for the grace %p',
    (voteGraceMinutes) => {
      expect(runSettingsOf({ extra: { voteGraceMinutes } }).voteGraceMinutes).toBe(5);
    },
  );

  it.each([0, 0.5, 24 * 60])('accept a grace of %p minutes', (voteGraceMinutes) => {
    expect(runSettingsOf({ extra: { voteGraceMinutes } }).voteGraceMinutes).toBe(voteGraceMinutes);
  });
});

describe('the settings of the council rules', () => {
  it('are read from the extra bag', () => {
    const extra = { suspiciousGameMinutes: 0, maxMissedReadyUps: 1, minCheckinMinutes: 0 };
    expect(runSettingsOf({ extra })).toEqual({ ...DEFAULT_RUN_SETTINGS, ...extra });
  });

  it.each([null, '4', -1, NaN, 1.5, 0])('a team is never out after %p missed ready-ups: the default holds', (value) => {
    expect(runSettingsOf({ extra: { maxMissedReadyUps: value } }).maxMissedReadyUps).toBe(2);
  });

  it.each([null, '4', -1, NaN, 1441])('%p minutes are not accepted for the other two', (value) => {
    expect(runSettingsOf({ extra: { suspiciousGameMinutes: value, minCheckinMinutes: value } })).toEqual(
      DEFAULT_RUN_SETTINGS,
    );
  });
});

describe('whether the votes can still decide a game', () => {
  const four = ['a', 'b', 'c', 'd'];
  it('is counted over everybody who started it; who left has only the vote they cast', () => {
    expect(canStillBeDecided({ team1: [], team2: [] }, four, [])).toBe(true);
    expect(canStillBeDecided({ team1: [], team2: [] }, four, ['a'])).toBe(true);
    expect(canStillBeDecided({ team1: [], team2: [] }, four, ['a', 'b'])).toBe(false);
    expect(canStillBeDecided({ team1: ['a'], team2: [] }, four, ['a', 'b'])).toBe(true);
    expect(canStillBeDecided({ team1: [], team2: [] }, ['a', 'b'], ['a'])).toBe(false);
    expect(canStillBeDecided({ team1: [], team2: ['a'] }, ['a', 'b'], ['a'])).toBe(true);
  });
});

describe('gameDurationText', () => {
  it.each([
    [0, '0 s'],
    [59_400, '59 s'],
    [60_000, '1 min 0 s'],
    [432_000, '7 min 12 s'],
  ])('%p ms are %p', (ms, text) => expect(gameDurationText(ms)).toBe(text));
});

describe('timeouts of a game', () => {
  it('waits for a result for the map time limit plus the grace', () => {
    expect(voteTimeoutMsOf({ ...DEFAULT_SETTINGS, mapTimeLimitMinutes: 10 })).toBe(15 * 60_000);
    expect(voteTimeoutMsOf({ ...DEFAULT_SETTINGS, mapTimeLimitMinutes: 10, extra: { voteGraceMinutes: 2.5 } })).toBe(
      12.5 * 60_000,
    );
  });

  it('never waits less than a minute for a result', () => {
    expect(voteTimeoutMsOf({ ...DEFAULT_SETTINGS, mapTimeLimitMinutes: 0, extra: { voteGraceMinutes: 0 } })).toBe(
      60_000,
    );
  });

  it('gives five minutes to ready up by default, and never less than a second', () => {
    expect(readyTimeoutMsOf(DEFAULT_SETTINGS)).toBe(300_000);
    expect(readyTimeoutMsOf({ ...DEFAULT_SETTINGS, readyTimeoutSeconds: 90 })).toBe(90_000);
    expect(readyTimeoutMsOf({ ...DEFAULT_SETTINGS, readyTimeoutSeconds: 0 })).toBe(1000);
  });
});

describe('closeCheckIn', () => {
  const rules = (extra: Partial<CapacityRules> = {}): CapacityRules => ({ teamSize: 2, minTeams: 2, ...extra });

  /** Signed up in the given order; a trailing "+" means checked in. */
  const rosterOf = (...entries: Array<string | [string, Partial<Enrolment>]>): Roster => {
    const enrolments: Record<string, Enrolment> = {};
    entries.forEach((entry, seq) => {
      const [text, extra] = typeof entry === 'string' ? [entry, {}] : entry;
      const playerId = text.replace('+', '');
      enrolments[playerId] = {
        playerId,
        status: 'enrolled',
        seq,
        firstSignedUpAt: seq,
        signedUpAt: seq,
        statusSince: seq,
        everEnrolled: true,
        signUps: 1,
        ...(text.endsWith('+') ? { checkedInAt: 100 } : {}),
        ...extra,
      };
    });
    return { enrolments, nextSeq: entries.length };
  };

  it('admits complete teams of who checked in, puts the rest on standby and drops who did not check in', () => {
    expect(closeCheckIn(rosterOf('a+', 'b', 'c+', 'd+', 'e+', 'f+', 'g'), rules())).toEqual({
      admitted: ['a', 'c', 'd', 'e'],
      standby: ['f'],
      teams: [],
      dropped: ['b', 'g'],
      gone: [],
      teamCount: 2,
      canStart: true,
    });
  });

  it('goes by the sign-up order alone, whether a player was on the list or on the waitlist', () => {
    const roster = rosterOf(
      ['late+', { seq: 9, status: 'enrolled' }],
      ['first+', { seq: 1, status: 'waitlisted' }],
      ['second+', { seq: 2, status: 'enrolled' }],
    );

    expect(closeCheckIn(roster, rules({ minTeams: 1 }))).toMatchObject({
      admitted: ['first', 'second'],
      standby: ['late'],
      teams: [],
    });
  });

  it('ignores players who withdrew or were removed, even if they had checked in: they are not no-shows either', () => {
    const roster = rosterOf('a+', ['gone+', { status: 'withdrawn' }], ['out+', { status: 'removed' }], 'b+');

    expect(closeCheckIn(roster, rules({ minTeams: 1 }))).toEqual({
      admitted: ['a', 'b'],
      standby: [],
      teams: [],
      dropped: [],
      gone: [],
      teamCount: 1,
      canStart: true,
    });
  });

  it('admits at most maxTeams teams, the others wait as substitutes', () => {
    expect(closeCheckIn(rosterOf('a+', 'b+', 'c+', 'd+', 'e+', 'f+'), rules({ maxTeams: 2 }))).toMatchObject({
      admitted: ['a', 'b', 'c', 'd'],
      standby: ['e', 'f'],
      teams: [],
      teamCount: 2,
      canStart: true,
    });
  });

  it('can start with exactly minTeams teams and not with one less', () => {
    const roster = rosterOf('a+', 'b+', 'c+', 'd+', 'e+');

    expect(closeCheckIn(roster, rules({ minTeams: 2 }))).toMatchObject({ teamCount: 2, canStart: true });
    expect(closeCheckIn(roster, rules({ minTeams: 3 }))).toMatchObject({ teamCount: 2, canStart: false });
  });

  it('makes everybody who checked in a team of their own with team size 1', () => {
    expect(closeCheckIn(rosterOf('a+', 'b', 'c+', 'd+'), rules({ teamSize: 1, minTeams: 3 }))).toEqual({
      admitted: ['a', 'c', 'd'],
      standby: [],
      teams: [],
      dropped: ['b'],
      gone: [],
      teamCount: 3,
      canStart: true,
    });
  });

  it('has nobody and cannot start when nobody signed up', () => {
    expect(closeCheckIn(rosterOf(), rules())).toEqual({
      admitted: [],
      standby: [],
      teams: [],
      dropped: [],
      gone: [],
      teamCount: 0,
      canStart: false,
    });
  });
});

describe('teamNameOf', () => {
  it('joins the names of one, two and three players', () => {
    expect(teamNameOf(['Vex'], 'Team 1')).toBe('Vex');
    expect(teamNameOf(['Vex', 'Lune'], 'Team 1')).toBe('Vex & Lune');
    expect(teamNameOf(['Vex', 'Lune', 'Moth'], 'Team 1')).toBe('Vex, Lune & Moth');
  });

  it('makes every name safe for a table: no backticks, line breaks or invisible characters', () => {
    expect(teamNameOf(['`Vex`', 'Lu\nne', '\u202eMo\u200bth'], 'Team 1')).toBe("'Vex', Lu ne & Moth");
  });

  it('leaves out players without a visible name, and is the fallback when nobody has one', () => {
    expect(teamNameOf(['Vex', '', '\u200b'], 'Team 1')).toBe('Vex');
    expect(teamNameOf(['', ' \u200b '], 'Team 1')).toBe('Team 1');
    expect(teamNameOf([], 'Team 1')).toBe('Team 1');
  });

  it('cuts a long player name to 24 characters and the whole name to the limit of the core', () => {
    expect(teamNameOf(['x'.repeat(30), 'Lune'], 'Team 1')).toBe(`${'x'.repeat(23)}… & Lune`);
    expect(teamNameOf(Array(6).fill('y'.repeat(24)), 'Team 1')).toHaveLength(MAX_TEAM_NAME_LENGTH);
  });
});

describe('buildTeams', () => {
  const PLAYERS = Array.from({ length: 8 }, (_, i) => `p${i + 1}`);
  const request = (extra: Partial<DraftRequest> = {}): DraftRequest => ({
    seed: 7,
    settings: { teamSize: 2, draftMethod: 'random' },
    players: PLAYERS,
    ordinals: new Map(),
    names: new Map(PLAYERS.map((id) => [id, `Name ${id}`])),
    ...extra,
  });
  const lineups = (extra: Partial<DraftRequest>) => buildTeams(request(extra)).map((team) => team.players);

  it.each(['fair', 'random'] as const)('puts every admitted player into exactly one full team (%s)', (draftMethod) => {
    const teams = buildTeams(request({ settings: { teamSize: 2, draftMethod } }));

    expect(teams).toHaveLength(4);
    expect(teams.every((team) => team.players.length === 2)).toBe(true);
    expect(teams.flatMap((team) => team.players).sort()).toEqual(PLAYERS);
    expect(teams.map((team) => team.seed)).toEqual([1, 2, 3, 4]);
    expect(new Set(teams.map((team) => team.id)).size).toBe(4);
  });

  it.each(['fair', 'random'] as const)('gives the same teams for the same seed (%s)', (draftMethod) => {
    const settings = { teamSize: 2, draftMethod };

    expect(buildTeams(request({ settings }))).toEqual(buildTeams(request({ settings })));
  });

  it('draws other teams for other seeds', () => {
    const drawn = new Set([1, 2, 3, 4, 5].map((seed) => JSON.stringify(lineups({ seed }))));

    expect(drawn.size).toBeGreaterThan(1);
  });

  it('balances a fair draft by rating', () => {
    const teams = buildTeams(
      request({
        settings: { teamSize: 2, draftMethod: 'fair' },
        players: ['p1', 'p2', 'p3', 'p4'],
        ordinals: new Map([
          ['p1', 40],
          ['p2', 30],
          ['p3', 20],
          ['p4', 10],
        ]),
      }),
    );

    expect(teams.map((team) => team.rating)).toEqual([50, 50]);
    expect(teams.map((team) => [...team.players].sort()).sort()).toEqual([
      ['p1', 'p4'],
      ['p2', 'p3'],
    ]);
  });

  it('counts a player without a rating as a newcomer: 0, or the default that is given', () => {
    const newcomer = {
      settings: { teamSize: 1, draftMethod: 'fair' as const },
      players: ['p1', 'p2', 'p3'],
      ordinals: new Map([
        ['p1', 10],
        ['p2', -5],
      ]),
    };

    expect(lineups(newcomer)).toEqual([['p1'], ['p3'], ['p2']]);
    expect(lineups({ ...newcomer, defaultOrdinal: 12 })).toEqual([['p3'], ['p1'], ['p2']]);
  });

  it('names the teams after their players, or by number when no name is known', () => {
    const settings = { teamSize: 1, draftMethod: 'random' as const };

    for (const team of buildTeams(request({ settings }))) expect(team.name).toBe(`Name ${team.players[0]}`);
    const unnamed = buildTeams(request({ settings, players: ['p1', 'p2'], names: new Map() }));
    expect(unnamed.map((team) => team.name).sort()).toEqual(['Team 1', 'Team 2']);
  });

  it('never gives two teams the same name, whatever the case and also at the length limit', () => {
    const settings = { teamSize: 1, draftMethod: 'random' as const };
    const same = buildTeams(
      request({
        settings,
        players: ['p1', 'p2', 'p3'],
        names: new Map([
          ['p1', 'Vex'],
          ['p2', 'Vex'],
          ['p3', 'VEX'],
        ]),
      }),
    );
    const names = same.map((team) => team.name.toLowerCase());
    expect(names).toEqual(['vex', 'vex (2)', 'vex (3)']);

    const players = Array.from({ length: 10 }, (_, i) => `long${i}`);
    const long = buildTeams(
      request({
        settings: { teamSize: 5, draftMethod: 'random' },
        players,
        names: new Map(players.map((id) => [id, 'z'.repeat(24)])),
      }),
    );
    expect(long[0].name).toHaveLength(MAX_TEAM_NAME_LENGTH);
    expect(long[1].name).toHaveLength(MAX_TEAM_NAME_LENGTH);
    expect(long[1].name).toMatch(/ \(2\)$/);
  });

  // BUG: teamNameOf cuts to MAX_TEAM_NAME_LENGTH code points, but the core (finaliseTeams) measures `name.length`,
  // which is UTF-16 units. A team of three or more players with names in e.g. mathematical letters or emoji gets a
  // name the core refuses, and the service then cannot start the tournament at all.
  it('only makes names the core accepts, also of characters outside the basic plane', () => {
    const players = Array.from({ length: 12 }, (_, i) => `p${i + 1}`);
    const teams = buildTeams(
      request({
        settings: { teamSize: 3, draftMethod: 'random' },
        players,
        names: new Map(players.map((id) => [id, '𝓥'.repeat(24)])),
      }),
    );
    const state = createTournament(makeConfig({ base: { teamSize: 3 } }));

    expect(finaliseTeams(state, { teams }, system())).toMatchObject({ ok: true });
  });
});

describe('participants', () => {
  it('are the players of the teams that are still in, and the standby players', () => {
    let state = started(4);
    expect(participantsOf(state)).toEqual(['T1a', 'T1b', 'T2a', 'T2b', 'T3a', 'T3b', 'T4a', 'T4b', 'sub1', 'sub2']);

    state = run(state, withdrawTeam(state, { teamId: 'T2' }, council()));
    state = run(state, withdrawPlayer(state, { playerId: 'T1b' }, council()));
    state = run(state, substitutePlayer(state, { teamId: 'T3', out: 'T3a', in: 'sub1' }, council()));

    expect(participantsOf(state).sort()).toEqual(['T1a', 'T3b', 'T4a', 'T4b', 'sub1', 'sub2']);
  });
});

describe('where an encounter sits', () => {
  /** Plays everything that is paired (the first team always wins) until the final is paired. */
  const untilFinal = (): TournamentState => {
    let state = started(4);
    for (let step = 0; step < 10 && !state.final; step++) {
      state = run(state, advance(state, system()));
      if (state.final) break;
      for (const id of state.rounds[state.rounds.length - 1].encounterIds) {
        state = run(state, forfeitEncounter(state, { encounterId: id, by: 'B' }, council()));
      }
    }
    return state;
  };

  it('is its round and its number within the round, and the final is the final', () => {
    const state = untilFinal();
    const encounters = (round: number): EncounterState[] =>
      state.rounds[round - 1].encounterIds.map((id) => state.encounters[id]);

    expect(encounters(1).map((encounter) => placeOf(state, encounter))).toEqual([
      { round: 1, match: 1 },
      { round: 1, match: 2 },
    ]);
    expect(placeOf(state, encounters(2)[1])).toEqual({ round: 2, match: 2 });
    expect(placeOf(state, state.encounters[state.final!.encounterId])).toEqual({ round: null, match: 1 });
  });

  it('reads as round and match, or as the final', () => {
    expect(placeText({ round: 2, match: 3 })).toBe('Round 2 · Match 3');
    expect(placeText({ round: null, match: 1 })).toBe('Final');
  });
});

describe('naming the matches', () => {
  const weekly = { name: 'gCTF Weekly #12', slug: 'gctf-weekly-12', kind: 'weekly' as const, number: 12 };
  const manual = { name: 'Test Cup', slug: 'test-cup', kind: 'manual' as const };
  const base = {
    record: manual,
    shortName: 'gCTF',
    place: { round: 1, match: 2 },
    teamNames: ['Vex & Lune', 'Moth & Ash'] as [string, string],
    gameNumber: 1,
    bestOf: 1,
  };

  it('calls a weekly by its number and any other tournament by the start of its name', () => {
    expect(shortTournamentName(weekly, 'gCTF')).toBe('gCTF #12');
    expect(shortTournamentName(manual, 'gCTF')).toBe('Test Cup');
    expect(shortTournamentName({ name: 'The Very Long Winter Championship', kind: 'manual' }, 'gCTF')).toBe(
      'The Very Long Winte…',
    );
  });

  it('names the channels of a match after tournament, round and match', () => {
    expect(matchNamesOf(base)).toEqual({
      title: 'Test Cup · Round 1 · Match 2',
      textChannel: 'test-cup-r1-m2',
      voiceChannels: ['Test Cup R1 M2 Vex & Lune', 'Test Cup R1 M2 Moth & Ash'],
    });
    expect(matchNamesOf({ ...base, record: weekly })).toMatchObject({
      textChannel: 'gctf-weekly-12-r1-m2',
      voiceChannels: ['gCTF #12 R1 M2 Vex & Lune', 'gCTF #12 R1 M2 Moth & Ash'],
    });
  });

  it('names the final, and the game within a best-of series', () => {
    expect(matchNamesOf({ ...base, place: { round: null, match: 1 }, gameNumber: 2, bestOf: 3 })).toEqual({
      title: 'Test Cup · Final · Game 2/3',
      textChannel: 'test-cup-final',
      voiceChannels: ['Test Cup Final Vex & Lune', 'Test Cup Final Moth & Ash'],
    });
  });

  it('stays within what Discord accepts and keeps round and match however long the names are', () => {
    const names = matchNamesOf({
      ...base,
      record: { name: 'N'.repeat(300), slug: 's'.repeat(300), kind: 'manual' },
      place: { round: 12, match: 34 },
      teamNames: ['A'.repeat(100), 'B'.repeat(100)],
      gameNumber: 2,
      bestOf: 3,
    });

    expect(characters(names.title)).toBeLessThanOrEqual(256);
    expect(names.title).toMatch(/ · Round 12 · Match 34 · Game 2\/3$/);
    expect(characters(names.textChannel)).toBeLessThanOrEqual(100);
    expect(names.textChannel).toMatch(/^s+-r12-m34$/);
    for (const voice of names.voiceChannels) {
      expect(characters(voice)).toBeLessThanOrEqual(100);
      expect(voice).toContain(' R12 M34 ');
    }
    expect(names.voiceChannels[0]).not.toBe(names.voiceChannels[1]);
  });
});

describe('mapPoolFor', () => {
  const gamemode = (...queues: Array<[number, string[]]>): Pick<GamemodeConfig, 'queues'> => ({
    queues: queues.map(([playerCount, mapPool], i) => ({
      id: `q${i}`,
      displayName: `Queue ${i}`,
      matchmakingAlgorithm: 'random',
      playerCount,
      mapPool,
    })),
  });

  it('is the pool of the queue with the same team size', () => {
    const config = gamemode([2, ['duel']], [4, ['a', 'b', 'a']], [8, ['big']]);

    expect(mapPoolFor(config, 2)).toEqual(['a', 'b']);
    expect(mapPoolFor(config, 1)).toEqual(['duel']);
  });

  it('is every map of the gamemode once, in the order of the queues, when no queue has that team size', () => {
    expect(mapPoolFor(gamemode([2, ['duel', 'a']], [4, ['a', 'b']]), 3)).toEqual(['duel', 'a', 'b']);
    expect(mapPoolFor(gamemode(), 2)).toEqual([]);
  });
});
