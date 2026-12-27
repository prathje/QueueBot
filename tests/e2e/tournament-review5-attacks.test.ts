/** Review 5: a player who is not in the council against what the fix rounds changed; and what comes late or not at all. */
import { ScriptedPlayer, World } from '../emulator';
import { appoint, confirmMenu, decide, openMenu, postWith, undo, auditPosts } from './council_helpers';
import {
  activeTournament,
  checkIn,
  CHECKIN_AT,
  councilChannel,
  createTournament,
  enrol,
  HOUR,
  lastTournament,
  MINUTE,
  passStart,
  playToEnd,
  START_AT,
  startNow,
  statusMessage,
  storedTournaments,
  TICK_MS,
  weeklyChannel,
} from './tournament_helpers';
import {
  advanceTo,
  cycle,
  passClose,
  pick,
  pickAll,
  POLL_CLOSE,
  pollConsole,
  pollMessage,
  pollOf,
  weeklyGamemodes,
  weeklyTexts,
} from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];
afterEach(() => world?.dispose());
const tid = () => lastTournament(world).record.id;
const facts = () =>
  JSON.stringify([
    storedTournaments(world).map((t) => [
      t.events,
      t.meta.council?.actions,
      t.meta.election?.barred,
      t.meta.enrolments,
      t.meta.startAt,
    ]),
    (cycle(world) as any)?.seatActions,
    cycle(world)?.poll?.actions,
  ]);
const inCouncil = (p: ScriptedPlayer) => p.canSee(councilChannel(world));
const elected = async () => {
  world = await World.start();
  players = world.players('ann', 'bob', 'cat', 'dan', 'eve');
  await createTournament(world, { name: 'Test Cup', team_size: 1, rated: false });
  await enrol(world, players);
  await players[0].sendClick(statusMessage(world), `t:${tid()}:es`);
  await players[1].sendSelect(statusMessage(world), `t:${tid()}:ev`, [players[0].id]);
};
const start = async () => {
  await startNow(world);
  await checkIn(world, players);
  await passStart(world);
  await world.advance(2 * MINUTE);
};

it('A1-A6 forged undo, menus and commands', async () => {
  await elected();
  const judge = appoint(world, 'judge');
  const [ann, bob] = players;
  await decide(world, judge, 'Postpone the start', ['=30']);
  await start();
  await decide(world, judge, 'Maps & election', [`seat:${ann.id}`]);
  await world.advance(TICK_MS);
  const open = await openMenu(world, judge, 'Players & teams');
  const menuId = open.message!.selects[0].customId;
  const before = facts();
  for (const m of [ann, bob]) {
    for (const id of [
      'undo:s1',
      'undo:m1',
      'undo:m2',
      'c_people',
      'c_votes',
      'c_cancel',
      'cf:0123456789abcdef:ok:1',
      'cf:__proto__:ok:1',
    ])
      await m.sendClick(statusMessage(world), `t:${tid()}:${id}`);
    await m.sendSelect(statusMessage(world), menuId, ['standby']);
    await m.sendClick(statusMessage(world), postWith(world, 'out of the council election').button('Undo').customId);
    for (const event of ['s1', 'm1', 'p1', ' s1 ', '`s1`']) {
      const r = await m.slash('tournament_undo', { in: weeklyChannel(world), options: { event } });
      expect(r.message?.components ?? []).toEqual([]);
    }
  }
  expect(facts()).toBe(before);
  expect(inCouncil(ann)).toBe(false);
});

it('A7 who lost their seat cannot use the menu they opened while they had it', async () => {
  await elected();
  await start();
  const judge = appoint(world, 'judge');
  const [ann] = players;
  const open = await openMenu(world, ann, 'Pause');
  await decide(world, judge, 'Maps & election', [`seat:${ann.id}`]);
  await world.advance(TICK_MS);
  const before = facts();
  await ann.sendClick(statusMessage(world), open.message!.button('Confirm').customId);
  expect(facts()).toBe(before);
});

it('A8 standing and voting with an old panel after the start changes no seat', async () => {
  await elected();
  await start();
  const [ann, bob, cat] = players;
  for (const p of [bob, cat]) {
    await p.sendClick(statusMessage(world), `t:${tid()}:es`);
    await p.sendSelect(statusMessage(world), `t:${tid()}:ev`, [cat.id]);
    await p.sendSelect(statusMessage(world), `t:${tid()}:ev:1`, [cat.id]);
  }
  await world.advance(MINUTE);
  expect([inCouncil(ann), inCouncil(cat)]).toEqual([true, false]);
});

const poll = async (weekly = {}) => {
  world = await World.start({ gamemodes: weeklyGamemodes(weekly) });
};

it('A9-A11 poll: forged close and undo, votes after the early close, votes without matches', async () => {
  await poll({ minRatedMatchesToVote: 1 });
  const judge = appoint(world, 'judge');
  const [m, ...rest] = world.players('mal', 'm2', 'm3', 'm4', 'm5');
  const id = pollOf(world).id;
  const customs = pollConsole(world).buttons.map((b) => b.customId);
  for (const c of [...customs, `t:${id}:pu:p1`, `t:${id}:c_log`]) await m.sendClick(pollMessage(world), c);
  expect(pollOf(world).actions).toEqual([]);
  await judge.click(pollConsole(world), pollConsole(world).buttons[0].label);
  await world.advance(MINUTE);
  expect(pollOf(world).actions).toHaveLength(1);
  const before = JSON.stringify(pollOf(world).votes);
  await m.sendClick(pollMessage(world), `t:${id}:pu:p1`);
  await m.sendSelect(pollMessage(world), `t:${id}:pv`, ['1']);
  expect(JSON.stringify(pollOf(world).votes)).toBe(before);
  expect(pollOf(world).actions[0].undoneBy).toBeUndefined();
  await world.advance(12 * MINUTE);
  await pickAll(world, [m, ...rest], 1);
  await passClose(world);
  expect(storedTournaments(world)).toEqual([]);
});

it('A12 a dissolved team is not remade under its name in other letters', async () => {
  world = await World.start();
  players = world.players('ann', 'bob', 'cat', 'dan');
  const judge = appoint(world, 'judge');
  await createTournament(world, { name: 'Test Cup', team_size: 2, rated: false });
  await enrol(world, players);
  const make = (p: ScriptedPlayer, name: string) => p.sendModal(weeklyChannel(world), `t:${tid()}:tn`, { name });
  await make(players[0], 'Night Shift');
  await decide(world, judge, 'Players & teams', ['team:p1']);
  for (const n of ['night shift', 'NightShift', 'Ｎｉｇｈｔ Shift']) await make(players[1], n);
  expect(Object.values(activeTournament(world).meta.premade?.teams ?? {})).toEqual([]);
});

it('A13 a player who copies an audit post does not keep the bot from posting after a crash', async () => {
  await elected();
  await start();
  const judge = appoint(world, 'judge');
  appoint(world, 'mal');
  await decide(world, judge, 'Pause');
  const n = auditPosts(world).filter((p) => /paused the tournament/.test(p.content)).length;
  expect(n).toBe(1);
  await world.restartBot({ kill: true });
  await world.advance(5 * MINUTE);
  expect(auditPosts(world).filter((p) => /paused the tournament/.test(p.content))).toHaveLength(1);
});

describe('time', () => {
  const nearly = (at: number | undefined, wanted: number) => {
    expect(at).toBeGreaterThanOrEqual(wanted);
    expect(at! - wanted).toBeLessThanOrEqual(MINUTE);
  };
  it('T1 check-in and start are on time after days of quiet, with a restart shortly before', async () => {
    world = await World.start();
    players = world.players('ann', 'bob', 'cat', 'dan');
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    await advanceTo(world, CHECKIN_AT - 17 * MINUTE);
    await world.restartBot({ kill: true });
    await advanceTo(world, CHECKIN_AT + 2 * MINUTE);
    nearly(activeTournament(world).meta.checkin?.openedAt, CHECKIN_AT);
    await checkIn(world, players);
    await advanceTo(world, START_AT + 2 * MINUTE);
    nearly(lastTournament(world).meta.run?.startedAt, START_AT);
  });
  it('T2 the message of the poll does not ask for votes minutes after it closed', async () => {
    await poll({ lockDelayMinutes: 60 });
    await world.advance(20 * MINUTE + 7000);
    await advanceTo(world, POLL_CLOSE + 90 * 1000);
    expect(pollMessage(world).text).not.toContain('Pick **every** time');
  });
  it('T3 the count of matches cannot be read for good: the poll is decided all the same', async () => {
    await poll({ minRatedMatchesToVote: 1 });
    await pickAll(world, world.players('a1', 'b1', 'c1', 'd1'), 1);
    const { MatchResult } = (world as any).db.models;
    MatchResult.find = () => {
      throw new Error('away');
    };
    const id = pollOf(world).id;
    await advanceTo(world, POLL_CLOSE + 6 * HOUR);
    expect(pollOf(world).id !== id || storedTournaments(world).length > 0).toBe(true);
  });
});
