import {
  activeEnrolments,
  applyEnrolment,
  CapacityRules,
  EnrolmentAction,
  EnrolmentResult,
  markNotified,
  MAX_SIGN_UPS,
  pendingNotices,
  Roster,
  signUpsOf,
  viewRoster,
  waitlistPositionOf,
} from '../../../src/tournament/service/enrolment';

const EMPTY: Roster = { enrolments: {}, nextSeq: 0 };
const rules = (teamSize: number, extra: Partial<CapacityRules> = {}): CapacityRules => ({
  teamSize,
  minTeams: 4,
  ...extra,
});

/** Applies the actions in order (one millisecond apart, starting at 1000) and returns every result. */
function run(
  start: Roster,
  capacity: CapacityRules,
  actions: Array<[EnrolmentAction['type'], string]>,
): { roster: Roster; results: EnrolmentResult[] } {
  let roster = start;
  const results: EnrolmentResult[] = [];
  actions.forEach(([type, playerId], index) => {
    const result = applyEnrolment(roster, { type, playerId, at: 1000 + index }, capacity);
    results.push(result);
    roster = result.roster;
  });
  return { roster, results };
}

const enrolAll = (ids: string[], capacity: CapacityRules, start: Roster = EMPTY) =>
  run(
    start,
    capacity,
    ids.map((id) => ['enrol', id]),
  );

const lists = (roster: Roster, capacity: CapacityRules) => {
  const view = viewRoster(roster, capacity);
  return { in: view.enrolled.map((e) => e.playerId), waiting: view.waitlist.map((e) => e.playerId) };
};

const statuses = (roster: Roster) =>
  Object.fromEntries(Object.values(roster.enrolments).map((enrolment) => [enrolment.playerId, enrolment.status]));

describe('signing up', () => {
  it('admits players one complete team at a time, in sign-up order (team size 2)', () => {
    const { roster, results } = enrolAll(['a', 'b', 'c'], rules(2));

    expect(results.map((result) => result.outcome)).toEqual(['waitlisted', 'enrolled', 'waitlisted']);
    expect(results[0].waitlistPosition).toBe(1);
    // b completes the first team: a moves up.
    expect(results[1].promoted).toEqual(['a']);
    expect(results[2].promoted).toEqual([]);
    expect(lists(roster, rules(2))).toEqual({ in: ['a', 'b'], waiting: ['c'] });
    expect(statuses(roster)).toEqual({ a: 'enrolled', b: 'enrolled', c: 'waitlisted' });
  });

  it('admits everybody at once with team size 1', () => {
    const { roster, results } = enrolAll(['a', 'b', 'c'], rules(1));

    expect(results.map((result) => result.outcome)).toEqual(['enrolled', 'enrolled', 'enrolled']);
    expect(results.every((result) => result.promoted.length === 0 && result.demoted.length === 0)).toBe(true);
    expect(lists(roster, rules(1))).toEqual({ in: ['a', 'b', 'c'], waiting: [] });
  });

  it('promotes the two who waited when the third player of a team of three arrives', () => {
    const { roster, results } = enrolAll(['a', 'b', 'c', 'd', 'e'], rules(3));

    expect(results.map((result) => result.outcome)).toEqual([
      'waitlisted',
      'waitlisted',
      'enrolled',
      'waitlisted',
      'waitlisted',
    ]);
    expect(results.map((result) => result.waitlistPosition)).toEqual([1, 2, null, 1, 2]);
    expect(results[2].promoted).toEqual(['a', 'b']);
    expect(lists(roster, rules(3))).toEqual({ in: ['a', 'b', 'c'], waiting: ['d', 'e'] });
  });

  it('waitlists everybody beyond maxTeams and tells them their place', () => {
    const capacity = rules(1, { maxTeams: 2 });
    const { roster, results } = enrolAll(['a', 'b', 'c', 'd'], capacity);

    expect(results.map((result) => [result.outcome, result.waitlistPosition])).toEqual([
      ['enrolled', null],
      ['enrolled', null],
      ['waitlisted', 1],
      ['waitlisted', 2],
    ]);
    expect(viewRoster(roster, capacity).capacity.playersToNextTeam).toBeNull();
  });

  it('changes nothing when the player is signed up already', () => {
    const { roster } = enrolAll(['a', 'b', 'c'], rules(2));

    const again = applyEnrolment(roster, { type: 'enrol', playerId: 'a', at: 5000 }, rules(2));
    const waiting = applyEnrolment(roster, { type: 'enrol', playerId: 'c', at: 5000 }, rules(2));

    expect(again).toMatchObject({ changed: false, outcome: 'alreadySignedUp', waitlistPosition: null });
    expect(again.roster).toBe(roster);
    expect(waiting).toMatchObject({ changed: false, outcome: 'alreadySignedUp', waitlistPosition: 1 });
    expect(roster.enrolments.a.signUps).toBe(1);
  });

  it('never modifies the roster it is given', () => {
    const { roster } = enrolAll(['a', 'b', 'c'], rules(2));
    const before = JSON.stringify(roster);

    applyEnrolment(roster, { type: 'enrol', playerId: 'd', at: 5000 }, rules(2));
    applyEnrolment(roster, { type: 'withdraw', playerId: 'a', at: 5000 }, rules(2));
    applyEnrolment(roster, { type: 'remove', playerId: 'b', at: 5000 }, rules(2));

    expect(JSON.stringify(roster)).toBe(before);
  });

  it('records when the player signed up and since when they have their status', () => {
    const { roster } = enrolAll(['a', 'b'], rules(2));

    expect(roster.enrolments.a).toEqual({
      playerId: 'a',
      status: 'enrolled',
      seq: 0,
      firstSignedUpAt: 1000,
      signedUpAt: 1000,
      // a moved up when b signed up.
      statusSince: 1001,
      everEnrolled: true,
      signUps: 1,
    });
    expect(roster.enrolments.b).toMatchObject({ seq: 1, signedUpAt: 1001, statusSince: 1001, everEnrolled: true });
    expect(roster.nextSeq).toBe(2);
  });
});

describe('withdrawing', () => {
  it('moves the next waiting player up when a place in a team becomes free', () => {
    const { roster } = enrolAll(['a', 'b', 'c', 'd', 'e'], rules(2));
    expect(lists(roster, rules(2))).toEqual({ in: ['a', 'b', 'c', 'd'], waiting: ['e'] });

    const result = applyEnrolment(roster, { type: 'withdraw', playerId: 'b', at: 5000 }, rules(2));

    expect(result).toMatchObject({ changed: true, outcome: 'withdrawn', promoted: ['e'], demoted: [] });
    expect(lists(result.roster, rules(2))).toEqual({ in: ['a', 'c', 'd', 'e'], waiting: [] });
    expect(result.roster.enrolments.b).toMatchObject({ status: 'withdrawn', everEnrolled: true, statusSince: 5000 });
  });

  it('sends the last player of a team that is no longer complete back to the waitlist', () => {
    const { roster } = enrolAll(['a', 'b', 'c', 'd'], rules(2));

    const result = applyEnrolment(roster, { type: 'withdraw', playerId: 'a', at: 5000 }, rules(2));

    expect(result).toMatchObject({ outcome: 'withdrawn', promoted: [], demoted: ['d'] });
    expect(lists(result.roster, rules(2))).toEqual({ in: ['b', 'c'], waiting: ['d'] });
    // Having been in is not forgotten.
    expect(result.roster.enrolments.d).toMatchObject({ status: 'waitlisted', everEnrolled: true, statusSince: 5000 });
  });

  it('with teams of three, one withdrawal can send two players back', () => {
    const { roster } = enrolAll(['a', 'b', 'c', 'd', 'e', 'f'], rules(3));

    const result = applyEnrolment(roster, { type: 'withdraw', playerId: 'c', at: 5000 }, rules(3));

    expect(result.demoted).toEqual(['e', 'f']);
    expect(lists(result.roster, rules(3))).toEqual({ in: ['a', 'b', 'd'], waiting: ['e', 'f'] });
  });

  it('moves a waiting player up without touching the others when someone on the waitlist withdraws', () => {
    const { roster } = enrolAll(['a', 'b', 'c', 'd', 'e', 'f', 'g'], rules(3));
    expect(lists(roster, rules(3)).waiting).toEqual(['g']);

    const result = applyEnrolment(roster, { type: 'withdraw', playerId: 'g', at: 5000 }, rules(3));

    expect(result).toMatchObject({ outcome: 'withdrawn', promoted: [], demoted: [] });
    expect(result.roster.enrolments.g.everEnrolled).toBe(false);
  });

  it('changes nothing for somebody who is not signed up', () => {
    const { roster } = enrolAll(['a'], rules(2));

    expect(applyEnrolment(roster, { type: 'withdraw', playerId: 'x', at: 5000 }, rules(2))).toMatchObject({
      changed: false,
      outcome: 'notSignedUp',
      enrolment: null,
    });
    const withdrawn = applyEnrolment(roster, { type: 'withdraw', playerId: 'a', at: 5000 }, rules(2)).roster;
    expect(applyEnrolment(withdrawn, { type: 'withdraw', playerId: 'a', at: 6000 }, rules(2))).toMatchObject({
      changed: false,
      outcome: 'notSignedUp',
    });
  });
});

describe('signing up again', () => {
  it('puts the player at the end of the list, behind everybody who waited', () => {
    const capacity = rules(1, { maxTeams: 2 });
    const { roster, results } = run(EMPTY, capacity, [
      ['enrol', 'a'],
      ['enrol', 'b'],
      ['enrol', 'c'],
      ['enrol', 'd'],
      ['withdraw', 'a'],
      ['enrol', 'a'],
    ]);

    // c took the place of a; a is behind d now.
    expect(results[4].promoted).toEqual(['c']);
    expect(results[5]).toMatchObject({ outcome: 'waitlisted', waitlistPosition: 2 });
    expect(lists(roster, capacity)).toEqual({ in: ['b', 'c'], waiting: ['d', 'a'] });
    expect(roster.enrolments.a).toMatchObject({
      seq: 4,
      signUps: 2,
      firstSignedUpAt: 1000,
      signedUpAt: 1005,
      everEnrolled: true,
    });
  });

  it('cannot be used to jump the waitlist', () => {
    const capacity = rules(1, { maxTeams: 1 });
    const { roster } = run(EMPTY, capacity, [
      ['enrol', 'a'],
      ['enrol', 'b'],
      ['enrol', 'cheat'],
      ['enrol', 'd'],
      ['withdraw', 'cheat'],
      ['enrol', 'cheat'],
    ]);

    expect(lists(roster, capacity).waiting).toEqual(['b', 'd', 'cheat']);
    expect(waitlistPositionOf(roster, capacity, 'cheat')).toBe(3);
  });

  it('is limited: after MAX_SIGN_UPS sign-ups the player stays out', () => {
    let roster = EMPTY;
    for (let round = 0; round < MAX_SIGN_UPS; round++) {
      roster = applyEnrolment(roster, { type: 'enrol', playerId: 'a', at: round * 2 }, rules(1)).roster;
      roster = applyEnrolment(roster, { type: 'withdraw', playerId: 'a', at: round * 2 + 1 }, rules(1)).roster;
    }

    const result = applyEnrolment(roster, { type: 'enrol', playerId: 'a', at: 9999 }, rules(1));

    expect(roster.enrolments.a.signUps).toBe(MAX_SIGN_UPS);
    expect(result).toMatchObject({ changed: false, outcome: 'tooManySignUps' });
    expect(result.roster).toBe(roster);
    // Somebody else is not affected.
    expect(applyEnrolment(roster, { type: 'enrol', playerId: 'b', at: 9999 }, rules(1)).outcome).toBe('enrolled');
  });
});

describe('removing and reinstating (council)', () => {
  it('takes the player out, lets the waitlist move up and bars a new sign-up', () => {
    const { roster } = enrolAll(['a', 'b', 'c'], rules(2));

    const removed = applyEnrolment(roster, { type: 'remove', playerId: 'a', at: 5000 }, rules(2));

    expect(removed).toMatchObject({ changed: true, outcome: 'removed', promoted: ['c'] });
    expect(removed.roster.enrolments.a).toMatchObject({ status: 'removed', everEnrolled: true });
    expect(applyEnrolment(removed.roster, { type: 'enrol', playerId: 'a', at: 6000 }, rules(2))).toMatchObject({
      changed: false,
      outcome: 'barred',
    });
    expect(applyEnrolment(removed.roster, { type: 'withdraw', playerId: 'a', at: 6000 }, rules(2)).outcome).toBe(
      'notSignedUp',
    );
    expect(applyEnrolment(removed.roster, { type: 'remove', playerId: 'a', at: 6000 }, rules(2))).toMatchObject({
      changed: false,
      outcome: 'removed',
    });
  });

  it('can bar somebody who never signed up', () => {
    const removed = applyEnrolment(EMPTY, { type: 'remove', playerId: 'x', at: 5000 }, rules(2));

    expect(removed.roster.enrolments.x).toMatchObject({ status: 'removed', everEnrolled: false, signUps: 0 });
    expect(activeEnrolments(removed.roster)).toEqual([]);
    expect(applyEnrolment(removed.roster, { type: 'enrol', playerId: 'x', at: 6000 }, rules(2)).outcome).toBe('barred');
  });

  it('lets a reinstated player sign up again, at the end of the list', () => {
    const { roster } = run(EMPTY, rules(1), [
      ['enrol', 'a'],
      ['enrol', 'b'],
      ['remove', 'a'],
      ['reinstate', 'a'],
    ]);
    expect(roster.enrolments.a.status).toBe('withdrawn');

    const result = applyEnrolment(roster, { type: 'enrol', playerId: 'a', at: 9000 }, rules(1));

    expect(result.outcome).toBe('enrolled');
    expect(lists(result.roster, rules(1)).in).toEqual(['b', 'a']);
    expect(applyEnrolment(roster, { type: 'reinstate', playerId: 'b', at: 9000 }, rules(1))).toMatchObject({
      changed: false,
      outcome: 'notRemoved',
    });
  });
});

describe('the stored status', () => {
  it('always equals what the capacity rules say, whatever happened (random walks)', () => {
    let seed = 12345;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const players = Array.from({ length: 12 }, (_, index) => `p${index}`);

    for (const capacity of [rules(1), rules(2), rules(3), rules(2, { maxTeams: 3 }), rules(1, { maxTeams: 4 })]) {
      let roster = EMPTY;
      const everIn = new Set<string>();
      for (let step = 0; step < 400; step++) {
        const playerId = players[Math.floor(random() * players.length)];
        const type = random() < 0.55 ? 'enrol' : 'withdraw';
        const before = lists(roster, capacity);
        const result = applyEnrolment(roster, { type, playerId, at: step }, capacity);
        roster = result.roster;
        const after = lists(roster, capacity);

        // The stored statuses are the derived ones.
        for (const id of after.in) expect(roster.enrolments[id].status).toBe('enrolled');
        for (const id of after.waiting) expect(roster.enrolments[id].status).toBe('waitlisted');
        // Nobody is in both lists, nobody is lost.
        const active = activeEnrolments(roster).map((enrolment) => enrolment.playerId);
        expect([...after.in, ...after.waiting].sort()).toEqual([...active].sort());
        expect(new Set(active).size).toBe(active.length);
        // Complete teams only.
        expect(after.in.length % capacity.teamSize).toBe(0);
        if (capacity.maxTeams) expect(after.in.length).toBeLessThanOrEqual(capacity.maxTeams * capacity.teamSize);
        // Both lists are in sign-up order.
        const seqs = (ids: string[]) => ids.map((id) => roster.enrolments[id].seq);
        expect(seqs(after.in)).toEqual([...seqs(after.in)].sort((a, b) => a - b));
        expect(seqs(after.waiting)).toEqual([...seqs(after.waiting)].sort((a, b) => a - b));
        // promoted / demoted are exactly the other players that changed sides.
        const others = (ids: string[]) => ids.filter((id) => id !== playerId);
        expect(result.promoted).toEqual(others(after.in.filter((id) => before.waiting.includes(id))));
        expect(result.demoted).toEqual(others(after.waiting.filter((id) => before.in.includes(id))));
        // everEnrolled is set by being in and never cleared.
        for (const id of after.in) everIn.add(id);
        for (const enrolment of Object.values(roster.enrolments)) {
          expect(enrolment.everEnrolled).toBe(everIn.has(enrolment.playerId));
        }
      }
    }
  });

  it('gives the capacity rules one free agent per player, in sign-up order', () => {
    const { roster } = run(EMPTY, rules(2), [
      ['enrol', 'a'],
      ['enrol', 'b'],
      ['withdraw', 'a'],
      ['enrol', 'c'],
      ['enrol', 'a'],
    ]);

    expect(signUpsOf(roster)).toEqual([
      { kind: 'player', id: 'b' },
      { kind: 'player', id: 'c' },
      { kind: 'player', id: 'a' },
    ]);
  });
});

describe('telling players whom somebody else moved', () => {
  const SETTLE = 60_000;

  it('is due once the new status has lasted the settle time, and only for those who were not told', () => {
    // a waits (told by the answer to their click), then b signs up and a moves up.
    let roster = applyEnrolment(EMPTY, { type: 'enrol', playerId: 'a', at: 0 }, rules(2)).roster;
    roster = markNotified(roster, ['a']);
    roster = applyEnrolment(roster, { type: 'enrol', playerId: 'b', at: 10_000 }, rules(2)).roster;
    roster = markNotified(roster, ['b']);

    expect(roster.enrolments.a).toMatchObject({ status: 'enrolled', notified: 'waitlisted', statusSince: 10_000 });
    expect(pendingNotices(roster, rules(2), 10_000 + SETTLE - 1, SETTLE)).toEqual([]);
    expect(pendingNotices(roster, rules(2), 10_000 + SETTLE, SETTLE)).toEqual([
      { playerId: 'a', status: 'enrolled', waitlistPosition: null },
    ]);

    roster = markNotified(roster, ['a']);
    expect(pendingNotices(roster, rules(2), 10_000 + 10 * SETTLE, SETTLE)).toEqual([]);
  });

  it('is not due for somebody who was moved and moved back in the meantime', () => {
    let roster = EMPTY;
    for (const id of ['a', 'b', 'c', 'd']) {
      roster = markNotified(applyEnrolment(roster, { type: 'enrol', playerId: id, at: 0 }, rules(2)).roster, [id]);
    }
    roster = markNotified(roster, ['a', 'b', 'c', 'd']);

    // A griefer signs up and withdraws: nothing changes for the others. Then c withdraws and comes back at once.
    roster = applyEnrolment(roster, { type: 'withdraw', playerId: 'c', at: 1000 }, rules(2)).roster;
    expect(roster.enrolments.d.status).toBe('waitlisted');
    roster = applyEnrolment(roster, { type: 'enrol', playerId: 'c', at: 2000 }, rules(2)).roster;
    roster = markNotified(roster, ['c']);
    expect(roster.enrolments.d.status).toBe('enrolled');

    expect(pendingNotices(roster, rules(2), 2000 + 10 * SETTLE, SETTLE)).toEqual([]);
  });

  it('names the place on the waitlist for somebody who was sent back', () => {
    let roster = EMPTY;
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      roster = applyEnrolment(roster, { type: 'enrol', playerId: id, at: 0 }, rules(2)).roster;
    }
    roster = markNotified(roster, ['a', 'b', 'c', 'd', 'e']);
    roster = applyEnrolment(roster, { type: 'withdraw', playerId: 'a', at: 1000 }, rules(2)).roster;
    roster = applyEnrolment(roster, { type: 'withdraw', playerId: 'b', at: 1000 }, rules(2)).roster;

    // c and d are a team; e waits, as before (no notice for e).
    expect(pendingNotices(roster, rules(2), 1000 + SETTLE, SETTLE)).toEqual([]);
    // c goes: d and e are the team now, e has moved up.
    roster = applyEnrolment(roster, { type: 'withdraw', playerId: 'c', at: 2000 }, rules(2)).roster;
    expect(pendingNotices(roster, rules(2), 2000 + SETTLE, SETTLE)).toEqual([
      { playerId: 'e', status: 'enrolled', waitlistPosition: null },
    ]);
    // e goes before being told: d is alone and back on the waitlist.
    roster = applyEnrolment(roster, { type: 'withdraw', playerId: 'e', at: 3000 }, rules(2)).roster;
    expect(pendingNotices(roster, rules(2), 3000 + SETTLE, SETTLE)).toEqual([
      { playerId: 'd', status: 'waitlisted', waitlistPosition: 1 },
    ]);
  });

  it('forgets what a player was told when they withdraw', () => {
    let roster = markNotified(applyEnrolment(EMPTY, { type: 'enrol', playerId: 'a', at: 0 }, rules(1)).roster, ['a']);
    expect(roster.enrolments.a.notified).toBe('enrolled');

    roster = applyEnrolment(roster, { type: 'withdraw', playerId: 'a', at: 1 }, rules(1)).roster;

    expect(roster.enrolments.a).not.toHaveProperty('notified');
    // markNotified ignores players who are not signed up, and unknown ids.
    expect(markNotified(roster, ['a', 'nobody']).enrolments).toEqual(roster.enrolments);
  });
});
