/** More from the review behind tournament-review4: what is answered, races of the gamemode document, time. */
import { ScriptedPlayer, World } from '../emulator';
import { appoint, decide, postWith, undo } from './council_helpers';
import {
  activeTournament,
  checkIn,
  createTournament,
  enrol,
  HOUR,
  lastTournament,
  MINUTE,
  passStart,
  playToEnd,
  startNow,
  statusMessage,
  storedTournaments,
  TICK_MS,
} from './tournament_helpers';
import {
  advanceTo,
  passClose,
  pick,
  pickAll,
  POLL_CLOSE,
  pollConsole,
  pollMessage,
  pollOf,
  weeklyGamemodes,
  closePoll,
  startWithOneVote,
} from './weekly_helpers';
import { nextMoment, pollTimes, weeklySetupOf } from '../../src/tournament/service/weekly';
import { formatLocalDateTime } from '../../src/tournament/service/time';

let world: World;
let players: ScriptedPlayer[];
afterEach(() => world?.dispose());
const weekly = async (config = {}) => {
  world = await startWithOneVote({ gamemodes: weeklyGamemodes(config) });
  players = world.players('ann', 'bob', 'cat', 'dan', 'eve');
};

it('N1 answers: D9, D10, D13', async () => {
  world = await startWithOneVote();
  players = world.players(...Array.from({ length: 27 }, (_, n) => `p${n}`));
  await createTournament(world, { name: 'Test Cup', team_size: 1 });
  await enrol(world, players);
  const id = activeTournament(world).record.id;
  const act = (p: ScriptedPlayer, a: string) => p.sendClick(statusMessage(world), `t:${id}:${a}`);
  const judge = appoint(world, 'judge');
  for (const p of players.slice(0, 25)) await act(p, 'es');
  await decide(world, judge, 'Maps & election', ['p3']);
  await act(players[3], 'ew');
  const back = (await judge.click(postWith(world, 'out of the council election'), 'Undo')).content;
  expect(back).toContain('Undo');
  expect(back).not.toContain('Nothing to undo');
  await act(players[25], 'es');
  await act(players[0], 'withdraw');
  await act(players[26], 'es');
  await act(players[0], 'enrol');
  expect((await act(players[1], 'em')).content).toContain('page 1');
  expect(world.logs.error).toEqual([]);
  await startNow(world);
  await checkIn(world, players.slice(0, 5));
  await players[1].sendSelect(statusMessage(world), `t:${id}:ev`, [players[0].id]);
  await passStart(world);
  await decide(world, judge, 'Maps & election', ['p0']);
  await playToEnd(world);
  await world.advance(MINUTE);
  const last = await judge.click(postWith(world, /took .* out of the council election/), 'Undo');
  expect(last.content).toContain('has a seat then');
});

it('N2 a write of somebody else between load and save loses nothing', async () => {
  await weekly();
  const real = world.tournamentStore.saveGamemodeData.bind(world.tournamentStore);
  let once = true;
  world.tournamentStore.saveGamemodeData = async (g, v, data) => {
    if (once) {
      once = false;
      const other = (await world.tournamentStore.loadGamemodeData(g))!;
      await real(g, other.version, { ...other.data, seats: { tournamentId: 'x', channelId: 'y', given: { a: 1 } } });
    }
    return real(g, v, data);
  };
  await pick(world, players[0], 1);
  const stored = (await world.tournamentStore.loadGamemodeData('duel'))!.data as any;
  expect(Object.keys(stored.poll.votes)).toEqual([players[0].id]);
  expect(stored.seats.given).toEqual({ a: 1 });
});

it('N3 an undo of the early close is refused once the tournament exists, also when the poll was not marked yet', async () => {
  await weekly();
  const judge = appoint(world, 'judge');
  await pickAll(world, players, 1);
  await closePoll(world);
  const real = world.tournamentStore.saveGamemodeData.bind(world.tournamentStore);
  world.tournamentStore.saveGamemodeData = async (g, v, data) => {
    if ((data as any).poll?.state === 'decided') throw new Error('away');
    return real(g, v, data);
  };
  await world.advance(11 * MINUTE);
  expect(storedTournaments(world)).toHaveLength(1);
  world.tournamentStore.saveGamemodeData = real;
  await judge.click(postWith(world, 'closed the weekly poll early'), 'Undo');
  await world.advance(5 * MINUTE);
  // An open poll for a tournament that exists already.
  expect(pollOf(world).state).toBe('decided');
});

it('N4 killed at every single save around the close: one weekly, #1, and the next is #2', async () => {
  for (let die = 0; die < 12; die++) {
    await weekly();
    await pickAll(world, players, 1);
    await advanceTo(world, POLL_CLOSE - MINUTE);
    let writes = 0;
    for (const op of ['create', 'saveGamemodeData', 'nextWeeklyNumber', 'updateMeta'] as const) {
      const real = (world.tournamentStore as any)[op].bind(world.tournamentStore);
      (world.tournamentStore as any)[op] = async (...args: any[]) => {
        const n = writes++;
        if (n > die) return new Promise(() => undefined);
        const result = await real(...args);
        return n === die ? new Promise(() => undefined) : result;
      };
    }
    await world.advance(2 * MINUTE);
    await world.restartBot({ kill: true });
    await world.advance(3 * MINUTE);
    expect([die, storedTournaments(world).map((t) => t.record.name)]).toEqual([die, ['Duel Weekly #1']]);
    expect(pollOf(world).state).toBe('decided');
    await world.admin().slash('tournament_cancel', { in: world.channel('duel-weekly'), options: { reason: 'x' } });
    await world.advance(2 * MINUTE);
    await pickAll(world, players, 1);
    await passClose(world);
    expect([die, lastTournament(world).record.name]).toEqual([die, 'Duel Weekly #2']);
    await world.dispose();
  }
}, 120_000);

it('N5 an undone cancellation of the weekly and the new poll: one active, numbers in order', async () => {
  await weekly();
  const judge = appoint(world, 'judge');
  await pickAll(world, players, 7);
  await passClose(world);
  await decide(world, judge, 'Cancel the tournament', [], { reason: 'mistake' });
  await world.advance(2 * MINUTE);
  await undo(world, judge, postWith(world, 'cancelled'));
  await pickAll(world, players, 1);
  await passClose(world);
  expect(storedTournaments(world).filter((t) => t.record.status === 'active')).toHaveLength(1);
  await world.advance(HOUR + TICK_MS);
  expect(storedTournaments(world).filter((t) => t.record.status === 'active').length).toBeLessThanOrEqual(1);
  expect(pollMessage(world)).toBeDefined();
});

it('N6 times: year boundary, DST, a zone that skips 23:00', () => {
  const setup = weeklySetupOf(weeklyGamemodes().find((g) => g.id === 'duel')!);
  if (setup.state !== 'on') throw new Error('off');
  const show = (at: number, zone = 'Europe/Berlin') => formatLocalDateTime(at, zone);
  const year = pollTimes(setup.settings, Date.UTC(2026, 11, 27, 20));
  expect([show(year.closesAt), show(year.slots[0]), show(year.slots[8])]).toEqual([
    '2026-12-28 20:00',
    '2027-01-01 19:00',
    '2027-01-03 21:00',
  ]);
  const spring = pollTimes(
    { ...setup.settings, pollClose: { weekday: 'sunday', time: '02:30' } },
    Date.UTC(2026, 2, 27),
  );
  expect(show(spring.closesAt)).toBe('2026-03-29 03:30');
  const autumn = nextMoment({ weekday: 'sunday', time: '02:30' }, Date.UTC(2026, 9, 24), 'Europe/Berlin');
  expect(new Date(autumn).toISOString()).toBe('2026-10-25T00:30:00.000Z');
  const nuuk = nextMoment({ weekday: 'saturday', time: '23:30' }, Date.UTC(2026, 2, 27), 'America/Nuuk');
  expect(show(nuuk, 'America/Nuuk')).toBe('2026-03-29 00:30');
});
