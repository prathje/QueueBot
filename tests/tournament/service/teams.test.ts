import {
  activeEnrolments,
  applyEnrolment,
  CapacityRules,
  placesOf,
  viewRoster,
} from '../../../src/tournament/service/enrolment';
import { newMeta, ServiceMeta } from '../../../src/tournament/service/meta';
import { buildTeams, closeCheckIn } from '../../../src/tournament/service/running';
import {
  acceptInvite,
  allTeams,
  createTeam,
  declineInvite,
  dismissMember,
  dissolveTeam,
  invite,
  leaveTeam,
  MAX_DMS_FOR_ONE,
  MAX_INVITE_DMS,
  MAX_INVITES_TO_ONE,
  MAX_TEAMS_MADE,
  membersOf,
  restoreTeam,
  restoreWithTeam,
  revokeInvite,
  settleTeams,
  teamNameFrom,
  teamOfPlayer,
  TeamResult,
} from '../../../src/tournament/service/teams';

const RULES: CapacityRules = { teamSize: 2, minTeams: 2 };
const base = (): ServiceMeta =>
  newMeta({
    startAt: 1000,
    checkinMinutes: 1,
    timezone: 'UTC',
    createdBy: 'system',
    channels: {
      weeklyChannelId: 'w',
      councilChannelId: 'c',
      loungeVoiceId: 'l',
      councilVoiceId: 'v',
      lfgChannelId: null,
      matchCategoryId: null,
    },
  });
const act = (
  meta: ServiceMeta,
  type: 'enrol' | 'withdraw' | 'remove',
  playerId: string,
  rules = RULES,
): ServiceMeta => {
  const { roster } = applyEnrolment(meta, { type, playerId, at: 1 }, rules);
  return settleTeams({ ...meta, ...roster });
};
const enrolled = (...ids: string[]): ServiceMeta => ids.reduce((meta, id) => act(meta, 'enrol', id), base());
const ok = (result: TeamResult): ServiceMeta => {
  if (!result.ok) throw new Error(result.refusal);
  return result.meta;
};
const refusal = (result: TeamResult): string => (result.ok ? 'ok' : result.refusal);
/** A team of the first player, which the second one joins. */
const pair = (meta: ServiceMeta, a: string, b: string, name = `${a}+${b}`): ServiceMeta => {
  const made = ok(createTeam(meta, a, name, 1));
  const teamId = teamOfPlayer(made, a)!.id;
  return ok(acceptInvite(ok(invite(made, a, b, 2, 1)), b, teamId, RULES, 1));
};
const checkedIn = (meta: ServiceMeta, ...ids: string[]): ServiceMeta => ({
  ...meta,
  enrolments: Object.fromEntries(
    Object.entries(meta.enrolments).map(([id, e]) => [id, ids.includes(id) ? { ...e, checkedInAt: 1 } : e]),
  ),
});

describe('a premade team', () => {
  it('is made by a signed-up player, who invites; accepting signs up', () => {
    expect(refusal(createTeam(base(), 'a', 'Night Shift', 1))).toBe('notEnrolled');
    const meta = pair(enrolled('a'), 'a', 'b', 'Night Shift');
    expect(allTeams(meta)).toMatchObject([{ name: 'Night Shift', captain: 'a', invites: {} }]);
    expect(membersOf(meta, 'p1').map((member) => member.playerId)).toEqual(['a', 'b']);
    expect(refusal(createTeam(meta, 'b', 'Mine', 1))).toBe('inTeam');
    expect(refusal(invite(meta, 'a', 'c', 2, 1))).toBe('full');
  });

  it.each([
    ['  Night \n Shift ', 'Night Shift'],
    ['x'.repeat(32), 'x'.repeat(32)],
    ['x'.repeat(33), null],
    ['\u200b\u2060', null],
    ['***', null],
    ['', null],
    ['a\u202eb', 'ab'],
  ])('takes the name %j as %j', (typed, name) => expect(teamNameFrom(typed)).toBe(name));

  it('needs a name of its own, also against look-alikes', () => {
    const meta = ok(createTeam(enrolled('a', 'b'), 'a', 'Night Shift', 1));
    for (const name of ['night shift', 'NightShift', 'Ｎight Ｓhift', 'Night\u200b Shift']) {
      expect(refusal(createTeam(meta, 'b', name, 1))).toBe('nameTaken');
    }
  });

  it('limits teams per player', () => {
    let meta = enrolled('a');
    for (let n = 0; n < MAX_TEAMS_MADE; n++) meta = ok(leaveTeam(ok(createTeam(meta, 'a', `t${n}`, 1)), 'a'));
    expect(refusal(createTeam(meta, 'a', 'again', 1))).toBe('tooManyTeams');
    expect(allTeams(meta)).toEqual([]);
  });

  it('has as many open invitations as places, and another one when one is answered or taken back', () => {
    let meta = ok(createTeam(enrolled('a'), 'a', 'A', 1));
    meta = ok(invite(ok(invite(meta, 'a', 'x', 2, 1)), 'a', 'y', 2, 1));
    expect(refusal(invite(meta, 'a', 'z', 2, 1))).toBe('tooManyInvitations');
    expect(ok(invite(ok(declineInvite(meta, 'x', 'p1')), 'a', 'z', 2, 1))).toBeDefined();
    const revoked = ok(revokeInvite(meta, 'a', 'y'));
    expect(refusal(acceptInvite(revoked, 'y', 'p1', RULES, 1))).toBe('notInvited');
    expect(refusal(revokeInvite(revoked, 'a', 'y'))).toBe('notInvited');
    expect(ok(invite(revoked, 'a', 'z', 2, 1))).toBeDefined();
  });

  it('only the captain takes an invitation back, also one that the captain before sent', () => {
    let meta = ok(createTeam(enrolled('a', 'b', 'c'), 'a', 'A', 1));
    meta = ok(acceptInvite(ok(invite(meta, 'a', 'b', 3, 1)), 'b', 'p1', { ...RULES, teamSize: 3 }, 1));
    meta = ok(invite(meta, 'a', 'x', 3, 1));
    expect(refusal(revokeInvite(meta, 'b', 'x'))).toBe('notCaptain');
    expect(refusal(revokeInvite(meta, 'c', 'x'))).toBe('noTeam');
    expect(refusal(revokeInvite(meta, 'a', '__proto__'))).toBe('notInvited');
    meta = ok(leaveTeam(meta, 'a'));
    expect(allTeams(ok(revokeInvite(meta, 'b', 'x')))[0].invites).toEqual({});
  });

  it('nobody is asked again and again, nor does one captain write to the whole server', () => {
    let meta = ok(createTeam(enrolled('a'), 'a', 'A', 1));
    for (let n = 0; n < MAX_INVITES_TO_ONE; n++) {
      const result = invite(meta, 'a', 'x', 2, 1);
      expect(result).toMatchObject({ ok: true, tell: true });
      meta = ok(n % 2 ? declineInvite(ok(result), 'x', 'p1') : revokeInvite(ok(result), 'a', 'x'));
    }
    expect(refusal(invite(meta, 'a', 'x', 2, 1))).toBe('tooOften');
    // Another team is no way around it.
    meta = ok(createTeam(ok(leaveTeam(meta, 'a')), 'a', 'B', 1));
    expect(refusal(invite(meta, 'a', 'x', 2, 1))).toBe('tooOften');
    let told = MAX_INVITES_TO_ONE;
    for (let n = 0; n < 40; n++) {
      const result = invite(meta, 'a', `y${n}`, 2, 1);
      if (result.tell) told++;
      meta = ok(revokeInvite(ok(result), 'a', `y${n}`));
    }
    expect(told).toBe(MAX_DMS_FOR_ONE);
  });

  it('what an older bot stored counts as one invitation, a declined one, too', () => {
    const meta = ok(createTeam(enrolled('a'), 'a', 'A', 1));
    const old = {
      ...meta,
      premade: { ...meta.premade!, records: { a: { made: 1, sent: 2, invited: { x: 'declined', y: 'sent' } } } },
    } as ServiceMeta;
    const again = ok(invite(old, 'a', 'x', 2, 1));
    expect(again.premade?.records.a).toEqual({ made: 1, sent: 3, invited: { x: 2, y: 'sent' } });
  });

  it('tells a player of a few invitations at all, whoever they are from', () => {
    let meta = enrolled(...Array.from({ length: 8 }, (_, n) => `s${n}`));
    const told: unknown[] = [];
    for (let n = 0; n < 8; n++) {
      const result = invite(ok(createTeam(meta, `s${n}`, `S${n}`, 1)), `s${n}`, 'x', 2, 1);
      told.push('tell' in result && result.tell);
      meta = ok(result);
    }
    expect(told.filter(Boolean)).toHaveLength(MAX_INVITE_DMS);
  });

  it('a no can be asked about again', () => {
    const invited = ok(invite(ok(createTeam(enrolled('a'), 'a', 'A', 1)), 'a', 'x', 2, 1));
    const declined = ok(declineInvite(invited, 'x', 'p1'));
    expect(refusal(acceptInvite(declined, 'x', 'p1', RULES, 1))).toBe('notInvited');
    const again = ok(invite(declined, 'a', 'x', 2, 1));
    expect(allTeams(ok(acceptInvite(again, 'x', 'p1', RULES, 1)))).toHaveLength(1);
  });

  it('is only joined by who is invited, while there is room in it and in the tournament', () => {
    const meta = ok(createTeam(enrolled('a', 'b', 'c'), 'a', 'A', 1));
    expect(refusal(acceptInvite(meta, 'b', 'p1', RULES, 1))).toBe('notInvited');
    expect(refusal(acceptInvite(meta, 'b', 'constructor', RULES, 1))).toBe('notInvited');
    let both = ok(invite(ok(invite(meta, 'a', 'b', 2, 1)), 'a', 'x', 2, 1));
    expect(refusal(acceptInvite(both, 'x', 'p1', { ...RULES, maxTeams: 1 }, 1))).toBe('noRoom');
    both = ok(acceptInvite(both, 'b', 'p1', RULES, 1));
    expect(refusal(acceptInvite(both, 'x', 'p1', RULES, 1))).toBe('full');
    const barred = act(ok(invite(meta, 'a', 'b', 2, 1)), 'remove', 'b');
    expect(refusal(acceptInvite(barred, 'b', 'p1', RULES, 1))).toBe('barred');
    expect(refusal(invite(barred, 'a', 'b', 2, 1))).toBe('barred');
  });

  it('gets another captain, and goes when nobody is left', () => {
    let meta = act(pair(enrolled('a'), 'a', 'b'), 'withdraw', 'a');
    expect(allTeams(meta)).toMatchObject([{ captain: 'b' }]);
    expect(meta.enrolments.a.teamId).toBeUndefined();
    // Signing up again is signing up alone.
    meta = act(meta, 'enrol', 'a');
    expect(teamOfPlayer(meta, 'a')).toBeNull();
    expect(allTeams(act(meta, 'withdraw', 'b'))).toEqual([]);
  });

  it('is only led by its captain', () => {
    const meta = pair(enrolled('a', 'c'), 'a', 'b');
    expect(refusal(dismissMember(meta, 'b', 'a'))).toBe('notCaptain');
    expect(refusal(dismissMember(meta, 'a', 'c'))).toBe('notMember');
    expect(refusal(dismissMember(meta, 'a', 'a'))).toBe('notMember');
    const out = ok(dismissMember(meta, 'a', 'b'));
    expect(teamOfPlayer(out, 'b')).toBeNull();
    expect(activeEnrolments(out).map((enrolment) => enrolment.playerId)).toEqual(['a', 'c', 'b']);
  });
});

describe('the council', () => {
  it('dissolves a team and brings it back, without who is in another one by then', () => {
    const meta = pair(enrolled('a', 'c'), 'a', 'b');
    const [team] = allTeams(meta);
    const dissolved = dissolveTeam(meta, team.id)!;
    expect(allTeams(dissolved)).toEqual([]);
    expect(allTeams(restoreTeam(dissolved, team, ['a', 'b'], 2)!)).toEqual([team]);
    const moved = restoreTeam(pair(dissolved, 'c', 'b'), team, ['a', 'b'], 2)!;
    expect(membersOf(moved, team.id).map((member) => member.playerId)).toEqual(['a']);
    expect(restoreTeam(base(), team, ['a', 'b'], 2)).toBeNull();
  });

  it('brings a removed player back into the team, even when that was gone, but not into a full one', () => {
    const meta = ok(createTeam(enrolled('a', 'b', 'c'), 'a', 'A', 1));
    const [team] = allTeams(meta);
    const removed = act(meta, 'remove', 'a');
    expect(allTeams(removed)).toEqual([]);
    const back = restoreWithTeam(removed, 'a', meta.enrolments.a, team, RULES, 2);
    expect(teamOfPlayer(back, 'a')).toMatchObject({ id: team.id, captain: 'a' });

    const two = pair(enrolled('a', 'b', 'c'), 'a', 'b');
    const without = act(two, 'remove', 'b');
    const filled = ok(acceptInvite(ok(invite(without, 'a', 'c', 2, 1)), 'c', 'p1', RULES, 1));
    const after = restoreWithTeam(filled, 'b', two.enrolments.b, allTeams(two)[0], RULES, 2);
    expect(teamOfPlayer(after, 'b')).toBeNull();
    expect(after.enrolments.b.status).not.toBe('removed');
  });
});

describe('the places', () => {
  it('leave a player without a team over, never a member of a complete one', () => {
    const meta = pair(enrolled('a', 'c', 'd'), 'a', 'z');
    expect(viewRoster(meta, RULES).waitlist).toEqual([]);
    const five = pair(enrolled('a', 'c', 'd', 'e'), 'a', 'z');
    expect(viewRoster(five, RULES).waitlist.map((e) => e.playerId)).toEqual(['e']);
  });

  it('go by the sign-up order when they are limited: a team is no way past the waitlist', () => {
    const rules = { ...RULES, maxTeams: 2 };
    let meta = enrolled('a', 'c', 'd', 'e', 'z');
    meta = pair(meta, 'a', 'z');
    expect(viewRoster(meta, rules).waitlist.map((e) => e.playerId)).toEqual(['z']);
    const outcome = closeCheckIn(checkedIn(meta, 'a', 'c', 'd', 'e', 'z'), rules);
    expect(outcome).toMatchObject({ admitted: ['a', 'c', 'd', 'e'], standby: ['z'], teams: [] });
  });

  it('are the same as before for players without teams', () => {
    for (let n = 0; n < 12; n++) {
      const players = activeEnrolments(enrolled(...Array.from({ length: n }, (_, i) => `p${i}`)));
      for (const rules of [RULES, { teamSize: 3, minTeams: 2 }, { ...RULES, maxTeams: 3 }]) {
        const count = Math.min(Math.floor(n / rules.teamSize), 'maxTeams' in rules ? 3 : Infinity) * rules.teamSize;
        expect(placesOf(players, rules)).toEqual({ admitted: players.slice(0, count), teams: [] });
      }
    }
  });
});

describe('when check-in closes', () => {
  it('a complete team stays together only if all of it checked in and is still there', () => {
    const meta = pair(pair(enrolled('a', 'b', 'c', 'd', 'e', 'f'), 'a', 'f'), 'b', 'c');
    expect(closeCheckIn(checkedIn(meta, 'a', 'b', 'c', 'd', 'e', 'f'), RULES).teams).toEqual([
      { id: 'p1', players: ['a', 'f'] },
      { id: 'p2', players: ['b', 'c'] },
    ]);
    const missing = closeCheckIn(checkedIn(meta, 'a', 'b', 'c', 'd', 'e'), RULES);
    expect(missing).toMatchObject({ teams: [{ id: 'p2' }], admitted: ['a', 'b', 'c', 'd'], standby: ['e'] });
    expect(closeCheckIn(checkedIn(meta, 'a', 'b', 'c', 'd', 'e', 'f'), RULES, new Set(['c'])).teams).toEqual([
      { id: 'p1', players: ['a', 'f'] },
    ]);
  });

  it('teams are seeded by their rating, premade or not, and keep their names', () => {
    const teams = buildTeams({
      seed: 7,
      settings: { teamSize: 2, draftMethod: 'fair' },
      players: ['a', 'b', 'c', 'd', 'e', 'f'],
      ordinals: new Map([
        ['a', 30],
        ['b', 1],
        ['c', 2],
        ['d', 20],
        ['e', 3],
        ['f', 30],
      ]),
      names: new Map([
        ['b', 'Vex'],
        ['c', 'Lune'],
        ['d', 'Moth'],
        ['e', 'Ash'],
      ]),
      premade: [{ id: 'p1', name: 'moth & vex', players: ['a', 'f'] }],
    });
    expect(teams.find((team) => team.id === 'p1')).toMatchObject({ seed: 1, name: 'moth & vex', players: ['a', 'f'] });
    expect(teams.map((team) => team.seed).sort()).toEqual([1, 2, 3]);
    expect(new Set(teams.map((team) => team.name.toLowerCase())).size).toBe(3);
    expect(teams.flatMap((team) => team.players).sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });
});

it('a team that comes back gets another name when its own is taken by now, within the limit', () => {
  const named = (first: string, second: string): string[] => {
    let meta = ok(createTeam(enrolled('a', 'b'), 'a', first, 1));
    const team = teamOfPlayer(meta, 'a')!;
    meta = ok(createTeam(dissolveTeam(meta, team.id)!, 'b', second, 2));
    return allTeams(restoreTeam(meta, team, ['a'], 2)!)
      .map(({ name }) => name)
      .sort();
  };
  expect(named('Night Shift', 'night  shift')).toEqual(['Night Shift (2)', 'night shift']);
  const long = 'x'.repeat(32);
  expect(named(long, long)).toEqual([`${'x'.repeat(28)} (2)`, long]);
});
