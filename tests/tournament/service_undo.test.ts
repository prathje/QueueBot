/**
 * Taking back the council's decisions from before the start, in any order: whatever was decided about sign-ups, premade
 * teams, the maps, the election and the start, once all of it is undone everything is as it was.
 */
import { checkinEffect, checkinState, setCheckin } from '../../src/tournament/service/check_ins';
import { applyEffect, CouncilEffect, describeEffect } from '../../src/tournament/service/effects';
import { stand } from '../../src/tournament/service/election';
import { applyEnrolment, CapacityRules } from '../../src/tournament/service/enrolment';
import { proposeMap } from '../../src/tournament/service/map_vote';
import { CouncilAction, newMeta, ServiceMeta } from '../../src/tournament/service/meta';
import { closedBy, moveStart, startTimesOf, timesFor } from '../../src/tournament/service/start_times';
import {
  acceptInvite,
  createTeam,
  invite,
  membersOf,
  settleTeams,
  teamById,
  teamsOf,
} from '../../src/tournament/service/teams';
import { convertByHand, SizeChoice } from '../../src/tournament/service/team_size';
import { takeBack, withAction } from '../../src/tournament/service/undo';
import { createRng } from '../../src/tournament/rng';

const MINUTE = 60_000;
const T0 = 1_800_000_000_000;
const START = T0 + 7 * 24 * 60 * MINUTE;
const RULES: CapacityRules = { teamSize: 2, minTeams: 2 };
const PLAYERS = ['1', '2', '3', '4', '5', '6', '7'];

/** The rules follow the size, as they do for the service. */
const rulesOf = (meta: ServiceMeta): CapacityRules => ({ ...RULES, teamSize: meta.size?.teamSize ?? RULES.teamSize });
const SIZES: SizeChoice[] = [1, 2, 3].map((teamSize) => ({ teamSize, mapSelection: { mode: 'ban' } }));

const ok = (result: { ok: true; meta: ServiceMeta } | { ok: false; refusal: string }): ServiceMeta => {
  if (!result.ok) throw new Error(result.refusal);
  return result.meta;
};
const act = (meta: ServiceMeta, type: 'enrol' | 'withdraw' | 'remove' | 'reinstate', playerId: string, at: number) => {
  const { roster, changed } = applyEnrolment(meta, { type, playerId, at }, rulesOf(meta));
  // The teams follow, as they do with every change the service stores.
  return changed ? settleTeams({ ...meta, enrolments: roster.enrolments, nextSeq: roster.nextSeq }) : null;
};

function signedUp(): ServiceMeta {
  const channels = {
    weeklyChannelId: 'w',
    councilChannelId: 'c',
    loungeVoiceId: 'l',
    councilVoiceId: 'v',
    lfgChannelId: null,
    matchCategoryId: null,
  };
  let meta = newMeta({ startAt: START, checkinMinutes: 30, timezone: 'UTC', createdBy: 'admin', channels });
  PLAYERS.forEach((playerId, index) => (meta = act(meta, 'enrol', playerId, T0 + index) as ServiceMeta));
  meta = ok(createTeam(meta, '1', 'Foxes', T0));
  meta = ok(invite(meta, '1', '4', 2, T0));
  meta = ok(acceptInvite(meta, '4', 'p1', rulesOf(meta), T0));
  meta = ok(proposeMap(meta, '2', 'ctf_a', ['ctf_a', 'ctf_b'], T0));
  return ok(stand(meta, '3', T0));
}

/** What is to be the same again: not since when, nor who was told what. */
const essence = (meta: ServiceMeta): unknown => ({
  start: startTimesOf(meta),
  phase: meta.phase,
  sign: Object.values(meta.enrolments).map((enrolment) => [
    enrolment.playerId,
    enrolment.status,
    enrolment.seq,
    checkinState(enrolment),
    enrolment.teamId ?? null,
  ]),
  teams: Object.values(teamsOf(meta).teams)
    .map((team) => [team.id, team.name, team.captain, membersOf(meta, team.id).map((member) => member.playerId)])
    .sort(),
  maps: meta.mapVote?.proposals,
  closed: meta.election?.closed === true,
  barred: meta.election?.barred ?? [],
  size: [meta.size?.teamSize ?? 2, meta.size?.mode ?? 'fixed', meta.size?.mapSelection ?? { mode: 'ban' }],
});

const by = { by: 'judge' };
function decide(meta: ServiceMeta, change: ServiceMeta | null, action: Omit<CouncilAction, 'id' | 'by'>) {
  return change && withAction(change, { ...action, ...by });
}
function remove(meta: ServiceMeta, type: 'removed' | 'readmitted', playerId: string, at: number): ServiceMeta | null {
  const enrolment = meta.enrolments[playerId];
  const team = teamById(meta, enrolment.teamId);
  const changed = act(meta, type === 'removed' ? 'remove' : 'reinstate', playerId, at);
  return decide(meta, changed, { at, type, playerId, enrolment, ...(team ? { team } : {}) });
}
const effect = (meta: ServiceMeta, what: CouncilEffect, at: number): ServiceMeta | null =>
  decide(meta, applyEffect(what, meta, rulesOf(meta), 1), { at, type: 'effect', effect: what });
const dissolve = (meta: ServiceMeta, at: number): ServiceMeta | null => {
  const team = teamById(meta, 'p1');
  const members = membersOf(meta, 'p1').map((member) => member.playerId);
  return team && effect(meta, { kind: 'teamDissolved', team, members }, at);
};
const move = (meta: ServiceMeta, startAt: number, at: number, checkinOpensAt?: number): ServiceMeta => {
  const before = startTimesOf(meta);
  const times = checkinOpensAt === undefined ? timesFor(meta, startAt, at) : { ...before, startAt, checkinOpensAt };
  const moved = moveStart(meta, times, at);
  const after = startTimesOf(moved);
  return withAction(moved, { ...by, at, type: 'startMoved', before, after, ...closedBy(meta, moved) });
};
function undo(meta: ServiceMeta, id: string, at: number): ServiceMeta | string {
  const taken = takeBack(meta, id, rulesOf(meta), at);
  if ('refusal' in taken) return taken.refusal;
  return withAction(settleTeams(taken.meta), { ...taken.action, ...by, at, type: 'undo', target: id });
}
const must = (meta: ServiceMeta | null): ServiceMeta => {
  if (!meta) throw new Error('not possible');
  return meta;
};
/** The council checks a player in, or takes the check-in back. */
const council = (meta: ServiceMeta, playerId: string, checkIn: boolean, at: number): ServiceMeta | null => {
  const was = checkinState(meta.enrolments[playerId]);
  return was > 0 === checkIn ? null : effect(meta, checkinEffect(playerId, was, checkIn ? at : -at), at);
};
const convert = (meta: ServiceMeta, wanted: number | 'auto', at: number): ServiceMeta | null => {
  const converted = convertByHand(meta, wanted, SIZES, rulesOf(meta), at);
  return converted && decide(meta, settleTeams(converted.meta), { at, type: 'effect', effect: converted.effect });
};
/** Check-in is open, and some have pressed the button. */
function checkingIn(): ServiceMeta {
  let meta = signedUp();
  const at = T0 + MINUTE / 2;
  meta = {
    ...meta,
    phase: 'checkin',
    checkinOpensAt: at,
    checkinMinutes: 10080,
    checkin: { openedAt: at, seenAt: at, downMs: 0 },
  };
  for (const playerId of ['1', '2', '5']) meta = must(setCheckin(meta, playerId, at));
  return must(setCheckin(must(setCheckin(meta, '6', at)), '6', -at - 1));
}
const undone = (meta: ServiceMeta, ids: string[], at: number): ServiceMeta =>
  ids.reduce((current, id, index) => {
    const next = undo(current, id, at + index);
    if (typeof next === 'string') throw new Error(`${id}: ${next}`);
    return next;
  }, meta);

it.each(Array.from({ length: Number(process.env.EVENINGS ?? 300) }, (_, index) => index + 1))(
  'any decisions, undone in any order (%i)',
  (seed) => {
    const rng = createRng(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];
    const open = seed % 2 === 0;
    const before = open ? checkingIn() : signedUp();
    let meta = before;
    let now = T0 + MINUTE;
    const story: string[] = [];
    const decisions = (): Array<() => ServiceMeta | string | null> => [
      () => remove(meta, 'removed', pick(PLAYERS), now),
      () => remove(meta, 'removed', pick(['1', '4']), now),
      () => remove(meta, 'readmitted', pick(PLAYERS), now),
      () => dissolve(meta, now),
      () => effect(meta, { kind: 'mapRemoved', map: 'ctf_a' }, now),
      () => effect(meta, { kind: 'electionClosed' }, now),
      () => effect(meta, { kind: 'candidateOut', playerId: '3' }, now),
      () => convert(meta, pick([1, 2, 3, 'auto'] as const), now),
      () => convert(meta, pick([2, 3] as const), now),
      ...(open
        ? [
            () => move(meta, meta.startAt + 30 * MINUTE, now, meta.checkinOpensAt),
            // Far enough away that check-in closes, or (when it is closed) so near that it opens at once.
            () => move(meta, meta.startAt + 1440 * MINUTE, now),
            () => move(meta, now + 10 * MINUTE, now),
            () => council(meta, pick(PLAYERS), true, now),
            () => council(meta, pick(PLAYERS), false, now),
            () => council(meta, pick(['1', '6']), rng() < 0.5, now),
          ]
        : [
            () => move(meta, meta.startAt + 30 * MINUTE, now),
            () => move(meta, now + 60 * MINUTE, now),
            () => council(meta, pick(PLAYERS), true, now),
          ]),
      () => undo(meta, pick((meta.council?.actions ?? []).map(({ id }) => id).concat('m1')), now),
      () => undo(meta, pick((meta.council?.actions ?? []).map(({ id }) => id).concat('m1')), now),
    ];
    for (let step = 0; step < 12; step++) {
      now += 1000;
      const next = pick(decisions())();
      if (next && typeof next !== 'string') {
        meta = next;
        const { id, type, target, playerId, effect: what } = meta.council!.actions!.slice(-1)[0];
        story.push(`${id} ${type} ${target ?? playerId ?? ''} ${what ? describeEffect(what) : ''}`);
      }
    }
    // Whatever stands and is no undo is taken back, in any order.
    for (;;) {
      now += 1000;
      const left = meta.council?.actions?.filter((action) => action.type !== 'undo' && !action.undoneBy) ?? [];
      if (left.length === 0) break;
      const { id } = pick(left);
      story.push(`undo ${id}`);
      const next = undo(meta, id, now);
      if (typeof next === 'string') throw new Error(`${next}\n${story.join('\n')}`);
      meta = next;
    }
    try {
      expect(essence(meta)).toEqual(essence(before));
    } catch (error) {
      (error as Error).message += `\n${story.join('\n')}`;
      throw error;
    }
  },
);

describe('what the players did in the meantime stays', () => {
  const now = T0 + 60 * MINUTE;
  it('who was let back in and withdrew by themselves is not signed up by the undo', () => {
    let meta = must(remove(signedUp(), 'removed', '5', now));
    meta = must(remove(meta, 'readmitted', '5', now + 1));
    meta = must(act(meta, 'enrol', '5', now + 2));
    meta = must(act(meta, 'withdraw', '5', now + 3));
    meta = undone(meta, ['m1', 'm2'], now + 4);
    expect(meta.enrolments['5'].status).toBe('withdrawn');
  });

  it('who was let back in and signed up again gets the old place back', () => {
    const before = signedUp();
    let meta = must(remove(before, 'removed', '5', now));
    meta = must(remove(meta, 'readmitted', '5', now + 1));
    meta = must(act(meta, 'enrol', '5', now + 2));
    expect(meta.enrolments['5'].seq).toBeGreaterThan(before.enrolments['5'].seq);
    meta = undone(meta, ['m1'], now + 4);
    expect(meta.enrolments['5'].seq).toBe(before.enrolments['5'].seq);
  });

  it('a team its players made anew is no reason to lose track: the undo says why it cannot', () => {
    let meta = must(dissolve(signedUp(), now));
    meta = ok(createTeam(meta, '1', 'Wolves', now + 1));
    meta = must(act(meta, 'withdraw', '4', now + 2));
    expect(undo(meta, 'm1', now + 3)).toMatch(/None of its players is free/);
  });

  it('two undos of a removal: taking one of them back changes nothing, and does not count as another removal', () => {
    let meta = must(remove(signedUp(), 'removed', '4', now));
    // m2 and m4 let them back in, m3 barred them again in between.
    meta = undone(meta, ['m1', 'm2', 'm1'], now + 1);
    expect(teamById(meta, 'p1')).not.toBeNull();
    expect(meta.enrolments['4']).toMatchObject({ status: 'enrolled', teamId: 'p1' });
    // m5 makes m2 stand again, m6 takes it back: m4 stands all the time.
    meta = undone(meta, ['m3', 'm2'], now + 5);
    expect(meta.enrolments['4']).toMatchObject({ status: 'enrolled', teamId: 'p1' });
    // They leave the team themselves: the undo of something else does not put them back.
    meta = settleTeams({
      ...meta,
      enrolments: { ...meta.enrolments, '4': { ...meta.enrolments['4'], teamId: undefined } },
    });
    meta = must(remove(meta, 'removed', '5', now + 8));
    meta = undone(meta, ['m7'], now + 9);
    expect(meta.enrolments['4'].teamId).toBeUndefined();
  });

  it('a check-in for a start that was moved away does not come back with its player', () => {
    let meta = move(signedUp(), now + 10 * MINUTE, now);
    expect(meta.phase).toBe('checkin');
    meta = { ...meta, enrolments: { ...meta.enrolments, '5': { ...meta.enrolments['5'], checkedInAt: now } } };
    meta = must(remove(meta, 'removed', '5', now + 1));
    meta = undone(meta, ['m1', 'm2'], now + 2);
    expect(meta.phase).toBe('registration');
    expect(meta.enrolments['5']).toMatchObject({ status: 'enrolled' });
    expect(meta.enrolments['5'].checkedInAt).toBeUndefined();
  });

  it('nor when check-in is open for the new start by the time the removal is undone', () => {
    let meta = move(signedUp(), now + 10 * MINUTE, now);
    meta = must(setCheckin(meta, '5', now + 1));
    meta = must(council(meta, '6', true, now + 2));
    meta = must(remove(meta, 'removed', '5', now + 3));
    meta = must(remove(meta, 'removed', '6', now + 4));
    // The council's check-in is taken back and stands again: that is on record, too.
    meta = undone(meta, ['m4', 'm2', 'm6', 'm1'], now + 5);
    const opens = meta.checkinOpensAt;
    meta = { ...meta, phase: 'checkin', checkin: { openedAt: opens + 1, seenAt: opens + 1, downMs: 0 } };
    meta = undone(meta, ['m3'], opens + 2);
    expect(meta.enrolments['5']).toMatchObject({ status: 'enrolled' });
    expect(PLAYERS.map((id) => checkinState(meta.enrolments[id]))).toEqual([0, 0, 0, 0, 0, 0, 0]);
    // The move itself undone: that check-in is open again, and theirs count again.
    meta = undone(meta, ['m8'], opens + 3);
    expect(['5', '6'].map((id) => checkinState(meta.enrolments[id]))).toEqual([now + 1, now + 2]);
  });

  it('a check-in stays while check-in is open: over a removal, a short move and a postponed start', () => {
    let meta = move(signedUp(), now + 10 * MINUTE, now);
    meta = must(setCheckin(meta, '5', now + 1));
    meta = must(remove(meta, 'removed', '5', now + 2));
    meta = move(meta, now + 20 * MINUTE, now + 3);
    // As postponeStart does it: how long check-in was open is counted anew.
    const before = startTimesOf(meta);
    const after = { ...before, startAt: before.startAt + 10 * MINUTE };
    const checkin = { openedAt: now + 4, seenAt: now + 4, downMs: 0 };
    meta = withAction({ ...meta, ...after, checkin }, { at: now + 4, by: 'system', type: 'startMoved', before, after });
    meta = undone(meta, ['m2'], now + 5);
    expect(meta.enrolments['5'].checkedInAt).toBe(now + 1);
  });

  it('who signed up anew while check-in was closed has not checked in when it opens again', () => {
    let meta = move(checkingIn(), START + 1440 * MINUTE, now);
    expect(meta.phase).toBe('registration');
    meta = must(act(must(act(meta, 'withdraw', '1', now + 1)), 'enrol', '1', now + 2));
    meta = must(act(meta, 'withdraw', '2', now + 3));
    meta = undone(meta, ['m1'], now + 4);
    expect(['1', '2', '5'].map((id) => checkinState(meta.enrolments[id]) !== 0)).toEqual([false, false, true]);
    expect(meta.enrolments['2'].status).toBe('withdrawn');
  });

  it('the undo of the undo brings the check-ins back', () => {
    let meta = move(signedUp(), now + 10 * MINUTE, now);
    meta = { ...meta, enrolments: { ...meta.enrolments, '5': { ...meta.enrolments['5'], checkedInAt: now } } };
    meta = undone(meta, ['m1', 'm2'], now + 2);
    expect(meta).toMatchObject({ phase: 'checkin', startAt: now + 10 * MINUTE });
    expect(meta.enrolments['5'].checkedInAt).toBe(now);
  });

  describe('check-ins by the council', () => {
    const at = T0 + 10 * MINUTE;
    it('a player who was checked out and checks in again stays checked in, whatever is undone', () => {
      let meta = must(council(checkingIn(), '1', false, at));
      meta = must(setCheckin(meta, '1', at + 1));
      meta = undone(meta, ['m1', 'm2'], at + 2);
      expect(checkinState(meta.enrolments['1'])).toBe(at + 1);
    });
    it('a player who was checked in and takes it back stays out, whatever is undone', () => {
      let meta = must(council(checkingIn(), '3', true, at));
      meta = must(setCheckin(meta, '3', -(at + 1)));
      meta = undone(meta, ['m1', 'm2'], at + 2);
      expect(checkinState(meta.enrolments['3'])).toBe(-(at + 1));
    });
    it('two decisions about one player, the earlier one undone first', () => {
      let meta = must(council(checkingIn(), '3', true, at));
      meta = must(council(meta, '3', false, at + 1));
      meta = undone(meta, ['m1'], at + 2);
      expect(checkinState(meta.enrolments['3'])).toBe(-(at + 1));
      meta = undone(meta, ['m2'], at + 3);
      expect(checkinState(meta.enrolments['3'])).toBe(0);
      // And back again: the undo of an undo.
      meta = undone(meta, ['m4'], at + 4);
      expect(checkinState(meta.enrolments['3'])).toBe(-(at + 1));
    });
    it('an undo does not bring back who withdrew, nor who was removed', () => {
      let meta = must(council(checkingIn(), '1', false, at));
      meta = must(council(meta, '2', false, at + 1));
      meta = must(act(meta, 'withdraw', '1', at + 2));
      meta = must(remove(meta, 'removed', '2', at + 3));
      meta = undone(meta, ['m1', 'm2'], at + 4);
      expect([meta.enrolments['1'].status, meta.enrolments['2'].status]).toEqual(['withdrawn', 'removed']);
      // Undoing the removal, too: checked in as before both.
      meta = undone(meta, ['m3'], at + 6);
      expect(meta.enrolments['2']).toMatchObject({ status: 'enrolled', checkedInAt: T0 + MINUTE / 2 });
    });
    it('is refused once check-in is over', () => {
      const meta = { ...must(council(checkingIn(), '1', false, at)), phase: 'running' } as ServiceMeta;
      expect(undo(meta, 'm1', at + 1)).toMatch(/Standby players/);
    });
  });

  it('after the start it is refused, and says what to do instead', () => {
    let meta = must(remove(signedUp(), 'removed', '5', now));
    meta = { ...must(dissolve(move(meta, now + 10 * MINUTE, now), now)), phase: 'running' };
    expect(undo(meta, 'm1', now)).toMatch(/Players & teams.*Standby players/);
    expect(undo(meta, 'm2', now)).toMatch(/Cancel the tournament/);
    expect(undo(meta, 'm3', now)).toMatch(/Players & teams/);
  });
});

describe('what cannot be undone any more says what to do instead, or that there is nothing', () => {
  /** One decision of each kind before the start; then the tournament is in this phase. */
  const after = (phase: 'running' | 'completed' | 'cancelled', started = true): ServiceMeta => {
    let meta = signedUp();
    meta = must(effect(meta, { kind: 'mapRemoved', map: 'ctf_a' }, T0 + 1));
    meta = must(dissolve(meta, T0 + 1));
    meta = must(effect(meta, { kind: 'candidateOut', playerId: '3' } as CouncilEffect, T0 + 1));
    meta = must(remove(meta, 'removed', '5', T0 + 2));
    meta = move(meta, START + 30 * MINUTE, T0 + 3);
    return { ...meta, phase, ...(started ? { run: {} } : {}) } as ServiceMeta;
  };
  const refusals = (meta: ServiceMeta, canJoin: boolean): string[] =>
    meta.council!.actions!.map(({ id }) => {
      const taken = takeBack(meta, id, RULES, START + 60 * MINUTE, false, canJoin);
      if (!('refusal' in taken)) throw new Error(`${id} can be undone`);
      return taken.refusal;
    });

  it('while it is played', () => {
    const [map, team, candidate, player, start] = refusals(after('running'), true);
    expect(map).toContain('no other way');
    expect(team).toContain('**Players & teams**');
    expect(candidate).toMatch(/never counted.*An administrator can give somebody access to this channel/);
    expect(player).toContain('**Standby players**');
    expect(start).toContain('**Cancel the tournament**');
    // Nobody is needed any more: the menu does not offer it either.
    expect(refusals(after('running'), false)[3]).toMatch(/no other way.*nobody can join/);
  });

  it('when it is over there is no menu to send anybody to', () => {
    for (const phase of ['completed', 'cancelled'] as const) {
      for (const refusal of refusals(after(phase), false)) {
        expect(refusal).toMatch(/is over.*(no other way|An administrator can)/);
        expect(refusal).not.toContain('on the console');
      }
    }
  });

  it('a tournament that was cancelled before its start can go on, and then this can be undone', () => {
    for (const refusal of refusals(after('cancelled', false), false))
      expect(refusal).toContain('undo the cancellation');
  });
});
