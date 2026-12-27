/** Another team size before the start, by hand or by the number of players, and what becomes of the premade teams. */
import { DEFAULT_GAMEMODE_CONFIGS } from '../../../src/bot';
import { draftTeams } from '../../../src/tournament/draft';
import { createRng } from '../../../src/tournament/rng';
import { activeEnrolments, applyEnrolment, CapacityRules, placesOf } from '../../../src/tournament/service/enrolment';
import { newMeta, parseMeta, ServiceMeta, toStoredMeta } from '../../../src/tournament/service/meta';
import { closeCheckIn, mapPoolFor } from '../../../src/tournament/service/running';
import {
  autoSizeFor,
  canBeAuto,
  convertByHand,
  decideAgain,
  decideAtCheckin,
  dissolvedBy,
  fallBack,
  modeOf,
  openedBy,
  sizesOf,
} from '../../../src/tournament/service/team_size';
import {
  acceptInvite,
  createTeam,
  invite,
  leaveTeam,
  membersOf,
  teamById,
  teamOfPlayer,
  TeamResult,
} from '../../../src/tournament/service/teams';
import type { GamemodeConfig } from '../../../src/types';

const MINUTE = 60_000;
const T = 1_800_000_000_000;
const GCTF = DEFAULT_GAMEMODE_CONFIGS.find(({ id }) => id === 'gctf') as GamemodeConfig;
const SIZES = sizesOf(GCTF);
const rules = (teamSize: number, extra: Partial<CapacityRules> = {}): CapacityRules => ({
  teamSize,
  minTeams: 4,
  ...extra,
});
const rulesOf = (meta: ServiceMeta): CapacityRules => rules(meta.size?.teamSize ?? 2);
const must = (result: TeamResult): ServiceMeta => {
  if (!result.ok) throw new Error(result.refusal);
  return result.meta;
};

/** `players` p1, p2, ... are signed up; check-in is open, but for `registration`. */
function signedUp(players: number, phase: 'registration' | 'checkin' = 'checkin', mode: 'auto' | 'fixed' = 'auto') {
  const channels = {
    weeklyChannelId: 'w',
    councilChannelId: 'c',
    loungeVoiceId: 'l',
    councilVoiceId: 'v',
    lfgChannelId: null,
    matchCategoryId: null,
  };
  let meta: ServiceMeta = {
    ...newMeta({ startAt: T, checkinMinutes: 15, graceMinutes: 5, timezone: 'UTC', createdBy: 'a', channels }),
    phase,
    size: { mode },
  };
  for (let n = 1; n <= players; n++) meta = signUp(meta, `p${n}`);
  return meta;
}
const signUp = (meta: ServiceMeta, playerId: string): ServiceMeta => {
  const { roster } = applyEnrolment(meta, { type: 'enrol', playerId, at: T - 60 * MINUTE }, rulesOf(meta));
  return { ...meta, enrolments: roster.enrolments, nextSeq: roster.nextSeq };
};
function team(meta: ServiceMeta, name: string, [captain, ...mates]: string[]): ServiceMeta {
  let next = must(createTeam(meta, captain, name, T - 50 * MINUTE));
  const { id } = teamOfPlayer(next, captain)!;
  for (const mate of mates) {
    next = must(invite(next, captain, mate, rulesOf(next).teamSize, T - 50 * MINUTE));
    next = must(acceptInvite(next, mate, id, rulesOf(next), T - 50 * MINUTE));
  }
  return next;
}
const checkedIn = (meta: ServiceMeta, players: readonly string[]): ServiceMeta => ({
  ...meta,
  enrolments: {
    ...meta.enrolments,
    ...Object.fromEntries(players.map((id) => [id, { ...meta.enrolments[id], checkedInAt: T }])),
  },
});
const names = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, index) => `p${from + index}`);
const OPEN = T - 15 * MINUTE;
const CLOSE = T + 5 * MINUTE;

describe('the sizes of a gamemode (gCTF as it runs)', () => {
  it('are those of its queues, with the map selection and the pool of each', () => {
    expect(SIZES.map(({ teamSize }) => teamSize)).toEqual([1, 2, 3]);
    expect(SIZES.every(({ mapSelection }) => mapSelection?.mode === 'ban')).toBe(true);
    expect(canBeAuto(SIZES)).toBe(true);
    for (const [size, queue] of [
      [2, 'gctf_2v2'],
      [3, 'gctf_3v3'],
    ] as const) {
      expect(mapPoolFor(GCTF, size)).toEqual(GCTF.queues.find(({ id }) => id === queue)!.mapPool);
    }
    expect(mapPoolFor(GCTF, 3)).not.toEqual(mapPoolFor(GCTF, 2));
  });
  it('without a selection in the queue maps are drawn at random; the settings of the gamemode win', () => {
    const queues = [2, 4, 6, 5, 40].map((playerCount) => ({ ...GCTF.queues[0], playerCount, mapSelection: undefined }));
    expect(sizesOf({ ...GCTF, queues })).toEqual(
      [1, 2, 3].map((teamSize) => ({ teamSize, mapSelection: { mode: 'random' } })),
    );
    const tournament = { settings: { base: { mapSelection: { mode: 'vote' as const } } } };
    expect(sizesOf({ ...GCTF, tournament })).toEqual([{ teamSize: 1 }, { teamSize: 2 }, { teamSize: 3 }]);
    expect(canBeAuto(sizesOf({ ...GCTF, queues: GCTF.queues.slice(0, 2) }))).toBe(false);
  });
});

describe('a conversion keeps the premade teams that fit', () => {
  it('2 to 3: pairs stay, with their open invitations and a free place', () => {
    let meta = team(signedUp(13), 'Foxes', ['p1', 'p2']);
    meta = must(invite(team(meta, 'Solo', ['p3']), 'p3', 'p4', 2, T));
    const converted = convertByHand(meta, 3, SIZES, rules(2), T - MINUTE)!;
    expect(converted.effect).toMatchObject({ from: { teamSize: 2, mode: 'auto' }, to: { teamSize: 3, mode: 'fixed' } });
    expect(openedBy(converted.meta, converted.effect).map(({ name }) => name)).toEqual(['Foxes', 'Solo']);
    const joined = must(acceptInvite(converted.meta, 'p4', 'p2', rules(3), T));
    expect(membersOf(must(invite(joined, 'p3', 'p5', 3, T)), 'p2')).toHaveLength(2);
    expect(must(acceptInvite(must(invite(joined, 'p3', 'p5', 3, T)), 'p5', 'p2', rules(3), T)).premade).toBeDefined();
    expect(activeEnrolments(converted.meta).filter(({ status }) => status === 'waitlisted')).toHaveLength(1);
  });

  it('3 to 2: a team with three members is dissolved, one with two stays; nobody loses their sign-up', () => {
    let meta = convertByHand(signedUp(12), 3, SIZES, rules(2), T)!.meta;
    meta = team(team(meta, 'Trio', ['p1', 'p2', 'p3']), 'Duo', ['p4', 'p5']);
    const { meta: next, effect } = convertByHand(meta, 2, SIZES, rules(3), T)!;
    expect(dissolvedBy(next, effect).map(({ name }) => name)).toEqual(['Trio']);
    expect(membersOf(next, teamOfPlayer(next, 'p4')!.id)).toHaveLength(2);
    expect(activeEnrolments(next).map(({ playerId }) => playerId)).toEqual(names(1, 12));
    // It does not count for how many teams the captain may make.
    expect(next.premade!.records.p1.made).toBe(0);
  });

  it('to what it is already, or to a size without a queue: nothing', () => {
    const meta = signedUp(8, 'registration', 'fixed');
    expect(convertByHand(meta, 2, SIZES, rules(2), T)).toBeNull();
    expect(convertByHand(meta, 5, SIZES, rules(2), T)).toBeNull();
    expect(convertByHand(meta, 'auto', SIZES.slice(0, 2), rules(2), T)).toBeNull();
  });

  it('damaged data about the size is dropped, the rest stays', () => {
    const meta = signedUp(4);
    for (const size of [7, 'x', { teamSize: 'three' }, { teamSize: 0 }, { mapSelection: 'ban' }, { last: 3 }]) {
      const read = parseMeta({ ...toStoredMeta(meta), size });
      expect(read.size).toBeUndefined();
      expect(activeEnrolments(read)).toHaveLength(4);
    }
  });
});

describe('automatic', () => {
  it('teams of three from 12 players on, and only then', () => {
    expect([8, 11, 12, 13, 40].map((players) => autoSizeFor(players, rules(2)))).toEqual([2, 2, 3, 3, 3]);
    expect(autoSizeFor(12, rules(2, { minTeams: 5 }))).toBe(2);
    // A gamemode with few places: three teams of three are no tournament of at least four.
    expect(autoSizeFor(40, rules(2, { maxTeams: 3 }))).toBe(2);
  });

  it('looks once, when check-in is open: neither before, nor again, nor with a fixed size', () => {
    expect(decideAtCheckin(signedUp(12, 'registration'), rules(2), SIZES, OPEN)).toBeNull();
    expect(decideAtCheckin(signedUp(12, 'checkin', 'fixed'), rules(2), SIZES, OPEN)).toBeNull();
    const few = decideAtCheckin(signedUp(11), rules(2), SIZES, OPEN)!;
    expect(few.effect).toBeUndefined();
    // The twelfth comes a minute later: it stays as it was said.
    expect(decideAtCheckin(signUp(few.meta, 'p12'), rules(2), SIZES, OPEN + MINUTE)).toBeNull();
    const enough = decideAtCheckin(signedUp(12), rules(2), SIZES, OPEN)!;
    expect(enough.meta.size).toMatchObject({ teamSize: 3, mode: 'auto', decidedAt: OPEN });
    expect(decideAtCheckin(enough.meta, rules(3), SIZES, OPEN + 1)).toBeNull();
  });

  it('does not convert in the last minutes before the teams are drawn', () => {
    expect(decideAtCheckin(signedUp(12), rules(2), SIZES, CLOSE - 3 * MINUTE + 1)).toBeNull();
    expect(decideAtCheckin(signedUp(12), rules(2), SIZES, CLOSE - 3 * MINUTE)!.effect).toBeDefined();
    // Nothing is noted, so a postponed start gets another look; too few players is an answer, also this late.
    const postponed = { ...signedUp(12), startAt: signedUp(12).startAt + 10 * MINUTE };
    expect(decideAtCheckin(postponed, rules(2), SIZES, CLOSE)!.effect).toBeDefined();
    expect(decideAtCheckin(signedUp(11), rules(2), SIZES, CLOSE - MINUTE)!.meta.size?.decidedAt).toBe(CLOSE - MINUTE);
  });

  it('goes back to teams of two at the end if too few are there, and never the other way', () => {
    const meta = decideAtCheckin(team(signedUp(12), 'Foxes', ['p1', 'p2']), rules(2), SIZES, OPEN)!.meta;
    const nobody = new Set<string>();
    expect(fallBack(checkedIn(meta, names(1, 12)), rules(3), SIZES, nobody, CLOSE)).toBeNull();
    const back = fallBack(checkedIn(meta, names(1, 11)), rules(3), SIZES, nobody, CLOSE)!;
    expect(back.meta.size).toMatchObject({ teamSize: 2, mode: 'auto' });
    expect(back.players).toBe(11);
    expect(fallBack(back.meta, rules(2), SIZES, nobody, CLOSE)).toBeNull();
    // Too few for either size: it stays, and is cancelled for that.
    expect(fallBack(checkedIn(meta, names(1, 7)), rules(3), SIZES, nobody, CLOSE)).toBeNull();
    // Who left the server is not there.
    expect(fallBack(checkedIn(meta, names(1, 12)), rules(3), SIZES, new Set(['p12']), CLOSE)).not.toBeNull();
    // By hand it is what the council wants.
    const fixed = { ...meta, size: { ...meta.size, mode: 'fixed' as const } };
    expect(fallBack(checkedIn(fixed, names(1, 11)), rules(3), SIZES, nobody, CLOSE)).toBeNull();
  });

  it('a team of three of whom two are there is a team of two then', () => {
    let meta = decideAtCheckin(signedUp(12), rules(2), SIZES, OPEN)!.meta;
    meta = team(team(meta, 'Trio', ['p1', 'p2', 'p3']), 'Full', ['p4', 'p5', 'p6']);
    const here = checkedIn(
      meta,
      names(1, 11).filter((id) => id !== 'p3'),
    );
    const { meta: small } = fallBack(here, rules(3), SIZES, new Set(), CLOSE)!;
    const { teams } = closeCheckIn(small, rules(2), new Set());
    expect(teams).toEqual([{ id: teamOfPlayer(meta, 'p1')!.id, players: ['p1', 'p2'] }]);
    expect(teamById(small, teamOfPlayer(meta, 'p4')!.id)).toBeNull();
  });

  it('looks again after check-in was closed by a moved start, unless it has converted or was overruled', () => {
    const few = decideAtCheckin(signedUp(11), rules(2), SIZES, OPEN)!.meta;
    expect(decideAgain(few).size?.decidedAt).toBeUndefined();
    const large = decideAtCheckin(signedUp(12), rules(2), SIZES, OPEN)!;
    expect(decideAgain(large.meta)).toBe(large.meta);
    const overruled: ServiceMeta = {
      ...few,
      council: {
        actions: [{ id: 'm1', at: OPEN, by: 'system', type: 'effect', effect: large.effect, undoneBy: 'm2' }],
      },
    };
    expect(decideAgain(overruled)).toBe(overruled);
  });

  it('chosen by the council while check-in is open, the number of players decides at once', () => {
    expect(convertByHand(signedUp(12, 'checkin', 'fixed'), 'auto', SIZES, rules(2), T)!.meta.size).toMatchObject({
      teamSize: 3,
      mode: 'auto',
      decidedAt: T,
    });
    const registration = convertByHand(signedUp(12, 'registration', 'fixed'), 'auto', SIZES, rules(2), T)!.meta;
    expect(modeOf(registration)).toBe('auto');
    expect(registration.size).toMatchObject({ teamSize: 2 });
    expect(registration.size?.decidedAt).toBeUndefined();
  });
});

describe('a premade team that is short when the teams are drawn', () => {
  const large = (players: number): ServiceMeta => convertByHand(signedUp(players), 3, SIZES, rules(2), T)!.meta;
  it('is filled up by the draft: its players stay together, under their name', () => {
    const meta = team(team(large(12), 'Foxes', ['p1', 'p2']), 'Solo', ['p3']);
    const { teams, admitted } = placesOf(activeEnrolments(meta), rules(3));
    expect(admitted).toHaveLength(12);
    // One player is no team that has to stay together.
    expect(teams).toEqual([{ id: 'p1', players: ['p1', 'p2'] }]);
  });

  it('never keeps more teams together than can be filled; those who signed up first come first', () => {
    let meta = large(9);
    for (const [index, pair] of [
      ['p1', 'p9'],
      ['p2', 'p3'],
      ['p4', 'p5'],
      ['p6', 'p7'],
    ].entries()) {
      meta = team(meta, `Pair ${index}`, pair);
    }
    const { teams, admitted } = placesOf(activeEnrolments(meta), rules(3));
    expect(teams.map(({ players }) => players)).toEqual([
      ['p1', 'p9'],
      ['p2', 'p3'],
      ['p4', 'p5'],
    ]);
    expect(admitted).toHaveLength(9);
  });

  it('leaves over a player on their own, not one of a team', () => {
    const meta = team(large(13), 'Foxes', ['p12', 'p13']);
    const { admitted } = placesOf(activeEnrolments(meta), rules(3));
    expect(admitted.map(({ playerId }) => playerId)).toEqual(names(1, 13).filter((id) => id !== 'p11'));
  });

  it('a member who leaves is on their own, whatever the size', () => {
    const meta = must(leaveTeam(team(large(12), 'Foxes', ['p1', 'p2']), 'p2'));
    expect(placesOf(activeEnrolments(meta), rules(3)).teams).toEqual([]);
  });

  it.each(['fair', 'random'] as const)('any mix of teams gives full teams with nobody twice (%s)', (method) => {
    for (let seed = 1; seed <= 300; seed++) {
      const rng = createRng(seed);
      const count = 3 + Math.floor(rng() * 25);
      const teamOf: Record<string, string> = {};
      const used: Record<string, number> = {};
      const players = names(1, count).map((playerId, seq) => {
        const id = `t${Math.floor(rng() * 8)}`;
        if (rng() < 0.6 && (used[id] ?? 0) < 3) {
          used[id] = (used[id] ?? 0) + 1;
          teamOf[playerId] = id;
        }
        return { ...signedUp(1).enrolments.p1, playerId, seq, teamId: teamOf[playerId] };
      });
      const maxTeams = rng() < 0.3 ? 1 + Math.floor(rng() * 6) : undefined;
      const { admitted, teams } = placesOf(players, rules(3, { maxTeams }));
      const together = new Set(teams.flatMap((kept) => kept.players));
      const ordinal = (): number => Math.round(rng() * 30);
      const result = draftTeams({
        premadeTeams: teams.map(({ id, players: ids }) => ({
          id,
          players: ids.map((p) => ({ id: p, ordinal: ordinal() })),
        })),
        freeAgents: admitted.flatMap(({ playerId }) =>
          together.has(playerId) ? [] : [{ id: playerId, ordinal: ordinal() }],
        ),
        teamSize: 3,
        method,
        rng,
      });
      expect(result.leftover).toEqual([]);
      expect(result.teams.every(({ players: ids }) => ids.length === 3)).toBe(true);
      expect(result.teams.flatMap(({ players: ids }) => ids).sort()).toEqual(admitted.map((e) => e.playerId).sort());
      expect(result.teams).toHaveLength(Math.min(Math.floor(count / 3), maxTeams ?? Infinity));
      for (const kept of teams) {
        const full = result.teams.find(({ id }) => id === kept.id)!;
        expect(full.players.slice(0, kept.players.length)).toEqual(kept.players);
        expect(full.premade).toBe(true);
      }
    }
  });

  it('the draft balances with it: a strong pair gets a weak third, a weak pair a strong one', () => {
    const player = (id: string, ordinal: number) => ({ id, ordinal });
    const { teams } = draftTeams({
      premadeTeams: [
        { id: 'strong', players: [player('a', 20), player('b', 20)] },
        { id: 'weak', players: [player('c', 5), player('d', 5)] },
      ],
      freeAgents: [player('e', 30), player('f', 1)],
      teamSize: 3,
      method: 'fair',
      rng: createRng(1),
    });
    expect(teams.map(({ id, players }) => [id, players[2]]).sort()).toEqual([
      ['strong', 'f'],
      ['weak', 'e'],
    ]);
  });

  it('with teams of two nothing is new: whoever has no partner there is drafted on their own', () => {
    let meta = team(team(signedUp(8), 'Foxes', ['p1', 'p2']), 'Wolves', ['p3', 'p4']);
    meta = checkedIn(
      meta,
      names(1, 8).filter((id) => id !== 'p4'),
    );
    const { teams, standby, dropped } = closeCheckIn(meta, rules(2), new Set());
    expect(teams).toEqual([{ id: 'p1', players: ['p1', 'p2'] }]);
    expect([standby, dropped]).toEqual([['p8'], ['p4']]);
  });
});
