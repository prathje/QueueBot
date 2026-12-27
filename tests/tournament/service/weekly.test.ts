import type { GamemodeConfig, WeeklyConfig } from '../../../src/types';
import { formatLocalDateTime } from '../../../src/tournament/service/time';
import {
  Ballots,
  decidePoll,
  enrolVoters,
  nextMoment,
  pollTimes,
  vote,
  votersOf,
  weeklyName,
  weeklySetupOf,
  WeeklySettings,
} from '../../../src/tournament/service/weekly';

const TZ = 'Europe/Berlin';
const HOUR = 60 * 60 * 1000;
const gamemode = (weekly?: Partial<WeeklyConfig>): GamemodeConfig => ({
  id: 'gctf',
  pingRole: null,
  displayName: 'gCTF - Grenade',
  queues: [],
  tournament: { ...(weekly ? { weekly: { enabled: true, ...weekly } } : {}) },
});
const settings = (weekly: Partial<WeeklyConfig> = {}): WeeklySettings => {
  const setup = weeklySetupOf(gamemode(weekly));
  if (setup.state !== 'on') throw new Error(JSON.stringify(setup));
  return setup.settings;
};
const local = (at: number): string => formatLocalDateTime(at, TZ);
const cast = (...rounds: Array<[string, number[]]>): Ballots =>
  rounds.reduce<Ballots>((ballots, [player, slots]) => vote(ballots, player, slots) ?? ballots, {
    votes: {},
    nextSeq: 0,
  });

describe('the settings', () => {
  it('are off unless enabled, and have the defaults of the product decisions', () => {
    expect(weeklySetupOf(gamemode())).toEqual({ state: 'off' });
    expect(weeklySetupOf(gamemode({ enabled: false }))).toEqual({ state: 'off' });
    expect(settings()).toMatchObject({
      timezone: TZ,
      pollClose: { weekday: 'monday', time: '20:00' },
      lockDelayMs: 0,
      countPatienceMs: HOUR,
      minTeams: 4,
      autoEnrolVoters: true,
      checkinMinutes: 15,
    });
    expect(settings().slots.map(({ weekday, time }) => `${weekday} ${time}`)).toEqual([
      'friday 19:00',
      'friday 20:00',
      'friday 21:00',
      'saturday 19:00',
      'saturday 20:00',
      'saturday 21:00',
      'sunday 19:00',
      'sunday 20:00',
      'sunday 21:00',
    ]);
  });

  it.each<[Partial<WeeklyConfig>, RegExp]>([
    [{ timezone: 'Mars/Olympus' }, /time zone/],
    [{ pollClose: { weekday: 'monday', time: '8pm' } }, /pollClose/],
    [{ slots: [] }, /1 to 25/],
    [{ slots: [{ weekday: 'someday' as never, time: '20:00' }] }, /every slot/],
    [
      {
        slots: [
          { weekday: 'friday', time: '20:00' },
          { weekday: 'friday', time: '20:00' },
        ],
      },
      /twice/,
    ],
    [{ minTeams: 1 }, /minTeams/],
    [{ lockDelayMinutes: -1 }, /lockDelay/],
    [{ checkInMinutes: -1 }, /checkIn/],
    [{ startGraceMinutes: 31 }, /startGrace/],
    [{ nameTemplate: 'Weekly' }, /\{number\}/],
    [{ nameTemplate: `${'x'.repeat(100)}{number}` }, /too long/],
    [{ matchCountPatienceMinutes: -1 }, /matchCountPatienceMinutes/],
    [{ matchCountPatienceMinutes: 1441 }, /matchCountPatienceMinutes/],
  ])('say what is wrong with %j', (weekly, issue) => {
    const setup = weeklySetupOf(gamemode(weekly));
    expect(setup.state === 'broken' && setup.issues.join('; ')).toMatch(issue);
  });

  it('puts mode and number into the name', () => {
    expect(weeklyName('{mode} Weekly #{number}', 'g$&CTF', 12)).toBe('g$&CTF Weekly #12');
  });
});

describe('the times', () => {
  it('close on the next Monday at 20:00 and offer the weekend after it', () => {
    // Sunday evening, after a final.
    const times = pollTimes(settings(), Date.UTC(2026, 0, 11, 21, 30));
    expect(local(times.closesAt)).toBe('2026-01-12 20:00');
    expect(times.slots.map(local)).toEqual([
      '2026-01-16 19:00',
      '2026-01-16 20:00',
      '2026-01-16 21:00',
      '2026-01-17 19:00',
      '2026-01-17 20:00',
      '2026-01-17 21:00',
      '2026-01-18 19:00',
      '2026-01-18 20:00',
      '2026-01-18 21:00',
    ]);
  });

  it('close a week later when Monday 20:00 is less than twelve hours away or just over', () => {
    for (const hour of [9, 18, 19, 20]) {
      expect(local(pollTimes(settings(), Date.UTC(2026, 0, 12, hour)).closesAt)).toBe('2026-01-19 20:00');
    }
  });

  it('stay on the clock over both changes of daylight saving time', () => {
    const spring = pollTimes(settings(), Date.UTC(2026, 2, 22, 21));
    expect([local(spring.closesAt), local(spring.slots[8])]).toEqual(['2026-03-23 20:00', '2026-03-29 21:00']);
    const autumn = pollTimes(settings(), Date.UTC(2026, 9, 18, 21));
    expect([local(autumn.closesAt), local(autumn.slots[8])]).toEqual(['2026-10-19 20:00', '2026-10-25 21:00']);
    // 02:30 does not exist on the night the clocks go forward.
    expect(local(nextMoment({ weekday: 'sunday', time: '02:30' }, Date.UTC(2026, 2, 28), TZ))).toBe('2026-03-29 03:30');
  });

  it('are after the decision, also with a delay', () => {
    const times = pollTimes(
      settings({ slots: [{ weekday: 'monday', time: '21:00' }], lockDelayMinutes: 120 }),
      Date.UTC(2026, 0, 10),
    );
    expect(times.decidesAt - times.closesAt).toBe(2 * HOUR);
    expect(local(times.slots[0])).toBe('2026-01-19 21:00');
  });
});

describe('the votes', () => {
  it('replace the picks of a player; a pick that stays keeps its place in the order', () => {
    const ballots = cast(['a', [0, 1]], ['b', [1]], ['a', [1, 2]], ['c', [2]]);
    expect(votersOf(ballots, 0)).toEqual([]);
    expect(votersOf(ballots, 1)).toEqual(['a', 'b']);
    expect(votersOf(ballots, 2)).toEqual(['a', 'c']);
    // Dropped and picked again: at the back.
    expect(votersOf(cast(['a', [1]], ['b', [1]], ['a', []], ['a', [1]]), 1)).toEqual(['b', 'a']);
  });

  it('count a player once per time, and a repeated vote changes nothing', () => {
    const ballots = cast(['a', [1, 1, 1]]);
    expect(votersOf(ballots, 1)).toEqual(['a']);
    expect(vote(ballots, 'a', [1])).toBeNull();
    expect(vote(ballots, 'b', [])).toBeNull();
    expect(vote({ votes: {}, nextSeq: 0 }, 'constructor', [])).toBeNull();
  });
});

describe('the decision', () => {
  const slots = [100, 200, 300];
  const everybody = { needed: 2, earliest: 0, isHere: () => true };

  it('is the time with the most voters, the earliest of several', () => {
    const ballots = cast(['a', [1, 2]], ['b', [2, 1]], ['c', [0]]);
    expect(decidePoll(ballots, slots, everybody)).toEqual({ result: 'slot', slot: 1, voters: ['a', 'b'] });
  });

  it('is a skip when too few picked the best time', () => {
    expect(decidePoll(cast(['a', [0]], ['b', [1]]), slots, everybody)).toEqual({
      result: 'skip',
      best: 1,
      late: false,
    });
    expect(decidePoll(cast(), slots, everybody)).toEqual({ result: 'skip', best: 0, late: false });
  });

  it('does not count who is gone, and never picks a time that has passed', () => {
    const ballots = cast(['a', [0, 1]], ['b', [0, 1]], ['c', [0]]);
    expect(decidePoll(ballots, slots, { ...everybody, isHere: (id) => id !== 'b' })).toMatchObject({
      slot: 0,
      voters: ['a', 'c'],
    });
    expect(decidePoll(ballots, slots, { ...everybody, earliest: 150 })).toMatchObject({ slot: 1 });
    expect(decidePoll(ballots, slots, { ...everybody, earliest: 301 })).toEqual({
      result: 'skip',
      best: 0,
      late: true,
    });
  });

  it('enrols the voters in the order of their votes, as far as there is room', () => {
    const { enrolments } = enrolVoters(['c', 'a', 'b'], { teamSize: 1, minTeams: 2, maxTeams: 2 }, 5);
    expect(Object.values(enrolments).map((e) => [e.playerId, e.seq, e.status, e.notified])).toEqual([
      ['c', 0, 'enrolled', 'enrolled'],
      ['a', 1, 'enrolled', 'enrolled'],
      ['b', 2, 'waitlisted', undefined],
    ]);
  });
});
