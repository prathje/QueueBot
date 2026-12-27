/** The pure parts of the council's tools: what is shown, what typed input means, what one undo takes back. */
import { applyEvents, isRevertible, replay } from '../../src/tournament/reducer';
import {
  advance,
  forfeitEncounter,
  pause,
  reportGame,
  revertEvent,
  withdrawPlayer,
  withdrawTeam,
} from '../../src/tournament/commands';
import { bundle, EventBatch } from '../../src/tournament/service/core_log';
import { withAction } from '../../src/tournament/service/undo';
import {
  auditText,
  describeEvent,
  findDecision,
  logDecisions,
  logPage,
  LOG_PAGE_SIZE,
  markedText,
  metaDecisions,
  publicLines,
} from '../../src/tournament/service/council_render';
import { pageOf, parsePostponement } from '../../src/tournament/service/council_screens';
import { moveStart, startTimesOf } from '../../src/tournament/service/start_times';
import type { ServiceMeta } from '../../src/tournament/service/meta';
import type { TournamentState } from '../../src/tournament/types';
import { council, errorCode, MINUTE, run, started, system, T0 } from './helpers';

/** A tournament whose first round is paired. */
const playing = (count: number): TournamentState => run(started(count), advance(started(count), system()));

const START = Date.UTC(2026, 0, 17, 18, 30);
const meta = (changes: Partial<ServiceMeta> = {}): ServiceMeta =>
  ({
    v: 1,
    phase: 'registration',
    startAt: START,
    checkinOpensAt: START - 30 * MINUTE,
    checkinMinutes: 30,
    timezone: 'Europe/Berlin',
    enrolments: {},
    announcements: {},
    ...changes,
  }) as ServiceMeta;

describe('pages of a select menu', () => {
  const options = (count: number) => Array.from({ length: count }, (_, i) => ({ value: `v${i}`, label: `${i}` }));

  it('never has more than the 25 options Discord allows, and every option is on exactly one page', () => {
    for (const count of [0, 1, 25, 26, 47, 100]) {
      const seen: string[] = [];
      for (let page = 0; page < 10; page++) {
        const shown = pageOf(options(count), page);
        expect(shown.length).toBeLessThanOrEqual(25);
        seen.push(...shown.map((option) => option.value).filter((value) => value.startsWith('v')));
        if (!shown.some((option) => option.value === `page:${page + 1}`)) break;
      }
      expect(seen).toEqual(options(count).map((option) => option.value));
    }
  });

  it('stays within the pages there are', () => {
    expect(pageOf(options(30), 999)).toEqual(pageOf(options(30), 1));
  });
});

describe('moving the start', () => {
  const now = START - 60 * MINUTE;

  it.each([
    ['+30', START + 30 * MINUTE],
    ['45', START + 45 * MINUTE],
    ['2026-01-17 20:00', START + 30 * MINUTE],
    ['-30', START - 30 * MINUTE],
    ['- 15', START - 15 * MINUTE],
    ['2026-01-17 19:00', START - 30 * MINUTE],
  ])('reads %s', (typed, at) => expect(parsePostponement(meta(), typed, now)).toEqual({ at }));

  it.each(['0', '-60', '-90', '2026-01-17 18:30', '2020-01-01 10:00', '2028-01-17 19:00', 'later', '', '9'.repeat(30)])(
    'refuses "%s"',
    (typed) => expect(parsePostponement(meta(), typed, now)).toHaveProperty('error'),
  );

  it('moving there and back leaves the times as they were', () => {
    const before = startTimesOf(meta());
    const later = moveStart(meta(), { ...before, startAt: START + 60 * MINUTE }, now);
    expect(startTimesOf(moveStart(later, before, now))).toEqual(before);
  });
});

describe('undo of what the core does not know', () => {
  const action = (type: 'removed' | 'undo', target?: string) => ({
    at: T0,
    by: '1',
    type,
    ...(target ? { target } : { playerId: '2' }),
  });

  it('an undo that is undone brings its target back, to any depth', () => {
    const undone = (value: ServiceMeta) => value.council!.actions!.map((entry) => entry.undoneBy ?? null);
    let value = withAction(meta(), action('removed'));
    expect(undone(value)).toEqual([null]);
    value = withAction(value, action('undo', 'm1'));
    expect(undone(value)).toEqual(['m2', null]);
    value = withAction(value, action('undo', 'm2'));
    expect(undone(value)).toEqual([null, 'm3', null]);
    value = withAction(value, action('undo', 'm3'));
    expect(undone(value)).toEqual(['m2', null, 'm4', null]);
    expect(metaDecisions(value).map((decision) => decision.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
  });
});

describe('a post', () => {
  it('is marked as undone, marked again, and restored to the letter', () => {
    const text = 'x paused the tournament. `e4`';
    const marked = markedText(text, { id: 'e5', by: '7' });
    expect(marked).toContain('<@7> (`e5`)');
    expect(markedText(marked, { id: 'e9', by: '8' })).toBe(markedText(text, { id: 'e9', by: '8' }));
    expect(markedText(marked, null)).toBe(text);
  });
});

describe('decisions in the log', () => {
  it('several events of one decision are one entry, led by the event it is undone by', () => {
    const state = playing(4);
    const batch = new EventBatch(state);
    batch.run((s) => withdrawPlayer(s, { playerId: state.teams[0].players[0], reason: 'banned' }, council()));
    batch.run((s) => withdrawTeam(s, { teamId: state.teams[0].id, reason: 'banned' }, council()));
    expect(batch.events).toHaveLength(2);
    const lead = bundle(batch.events, ['playerWithdrawn']);
    const stored = run(state, { ok: true, events: batch.events });
    const decision = findDecision(logDecisions(stored), lead!)!;
    expect(decision.events.map((event) => event.id)).toEqual(
      batch.events.filter(isRevertible).map((event) => event.id),
    );
    expect(auditText(decision)).toContain('banned');
    expect(findDecision(logDecisions(stored), 'e1')).toBeUndefined();
  });

  it('pages: newest first, out of range is the nearest page', () => {
    let state = playing(4);
    for (let index = 0; index < LOG_PAGE_SIZE + 1; index++) {
      state = run(state, pause(state, {}, council()));
      const { id } = state.events[state.events.length - 1];
      state = run(state, revertEvent(state, { eventId: id }, council()));
    }
    const decisions = logDecisions(state);
    expect(logPage(decisions, 0)).toMatchObject({ page: 0, pages: Math.ceil(decisions.length / LOG_PAGE_SIZE) });
    expect(logPage(decisions, 0).text).toContain(`\`${state.events[state.events.length - 1].id}\``);
    expect(logPage(decisions, -5).page).toBe(0);
    expect(logPage(decisions, 999).page).toBe(logPage(decisions, 0).pages - 1);
    expect(logPage([], 0)).toMatchObject({ page: 0, pages: 1 });
  });

  it('undoing undos does not make the text grow without end', () => {
    let state = run(playing(4), pause(playing(4), {}, council()));
    for (let index = 0; index < 20; index++) {
      const last = state.events[state.events.length - 1];
      expect(describeEvent(state, last).length).toBeLessThan(150);
      state = run(state, revertEvent(state, { eventId: last.id }, council()));
    }
  });

  it('the public lines name no reason, only the public note, and not what was undone', () => {
    let state = playing(4);
    const [id] = state.rounds[0].encounterIds;
    const result = forfeitEncounter(state, { encounterId: id, by: 'A', reason: 'secret' }, council());
    if (!result.ok) throw new Error('refused');
    result.events[0].publicNote = '@everyone **look**';
    state = run(state, result);
    const [line] = publicLines(state);
    expect(line).not.toContain('secret');
    expect(line).toContain('look');
    expect(line).not.toContain('@everyone');
    expect(line).not.toContain('**look**');
    state = run(state, revertEvent(state, { eventId: result.events[0].id }, council()));
    expect(publicLines(state)).toEqual([]);
  });
});

describe('a result the council forced', () => {
  const forced = () => {
    const before = playing(4);
    const [encounterId] = before.rounds[0].encounterIds;
    const state = run(before, reportGame(before, { encounterId, gameNumber: 1, winner: 'A', matchId: 'm' }, council()));
    const event = state.events.find((candidate) => candidate.type === 'gameReported')!;
    return { state, encounterId, event };
  };

  it('is taken back with the start of its game: the game is open again', () => {
    const { state, encounterId, event } = forced();
    expect(isRevertible(event)).toBe(true);
    const after = run(state, revertEvent(state, { eventId: event.id }, council()));
    expect(after.encounters[encounterId].games).toEqual([]);
    expect(replay(after.config, after.events)).toEqual(after);
  });

  it('a result the players voted for is not: it is overridden instead', () => {
    const state = playing(4);
    const [encounterId] = state.rounds[0].encounterIds;
    const after = run(state, reportGame(state, { encounterId, gameNumber: 1, winner: 'A', matchId: 'm' }, system()));
    const event = after.events.find((candidate) => candidate.type === 'gameReported')!;
    expect(errorCode(revertEvent(after, { eventId: event.id }, council()))).toBe('notRevertible');
  });
});

it('advancing goes on over rounds in which nobody plays', () => {
  let state = playing(5);
  // Everybody against everybody, and three of the five are gone.
  for (const team of state.teams.slice(0, 3)) {
    state = run(state, withdrawTeam(state, { teamId: team.id }, council()));
  }
  const batch = new EventBatch(state);
  for (const id of state.rounds[0].encounterIds) {
    batch.run((s) => reportGame(s, { encounterId: id, gameNumber: 1, winner: 'A', matchId: id }, system()));
  }
  batch.advance(T0 + MINUTE);
  const again = advance(batch.state, system(T0 + MINUTE));
  // Either somebody can play now, or nothing is left to pair.
  expect(again).toEqual({ ok: true, events: [] });
  expect(batch.state.final ?? batch.state.rounds.length > 1).toBeTruthy();
  expect(applyEvents(state, batch.events).ok).toBe(true);
});
