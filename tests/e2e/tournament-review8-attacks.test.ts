/**
 * From the eighth review: what somebody outside the council can reach. Every action there is, forged with every kind of
 * argument in every phase; the commands of administrators; votes and sign-ups that are not theirs to give.
 */
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, consoleOf, decide, openMenu, postWith, undo } from './council_helpers';
import {
  checkIn,
  CHECKIN_AT,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  playToEnd,
  service,
  startNow,
  statusMessage,
  TICK_MS,
  weeklyChannel,
  passStart,
  coreState,
  MINUTE,
  withdraw,
} from './tournament_helpers';
import { advanceTo, cycle, startWithOneVote } from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];
afterEach(() => world.dispose());
const begin = async (count = 6, options = {}, extra = {}) => {
  world = await startWithOneVote(extra);
  players = world.players(...Array.from({ length: count }, (_, i) => `p${i + 1}`));
  await createTournament(world, { name: 'Test Cup', team_size: 1, ...options });
  await enrol(world, players);
};
const id = () => lastTournament(world).record.id;
const board = () => weeklyChannel(world).history.find((m) => m.id === lastTournament(world).meta.statusMessageId)!;
const press = (p: ScriptedPlayer, action: string): Promise<InteractionResult> =>
  p.sendClick(board(), `t:${id()}:${action}`);
const pick = (p: ScriptedPlayer, action: string, ...values: string[]) =>
  p.sendSelect(board(), `t:${id()}:${action}`, values);
/** Everything but what the attacker may change about themselves. */
const rest = (p: ScriptedPlayer): string => {
  const { record, meta, events } = lastTournament(world);
  const m: any = JSON.parse(JSON.stringify(meta));
  delete m.enrolments[p.id];
  delete m.nextSeq;
  if (m.phase === 'registration' || m.phase === 'checkin') delete m.election;
  delete m.council?.posts;
  delete m.mapVote;
  delete m.premade;
  delete m.updatedAt;
  return JSON.stringify([
    record.status,
    m,
    events.length,
    cycle(world)?.ruleActions,
    cycle(world)?.accessActions,
    cycle(world)?.poll,
  ]);
};
const COUNCIL = (name: string) => /^(c_|cf|undo|q|au|pu|pc|place)/.test(name);

it.each(['registration', 'checkin', 'running', 'completed'])(
  'A1-A8 every button there is, pressed by a player, %s',
  async (phase) => {
    await begin();
    const judge = appoint(world, 'judge');
    const mallory = players[0];
    await decide(world, judge, 'Players & teams', [players[5].id, 'banned']);
    // Menus that somebody of the council has open.
    await openMenu(world, judge, 'Settings');
    if (phase !== 'registration') await startNow(world);
    if (phase === 'checkin' || phase === 'running' || phase === 'completed') await checkIn(world, players.slice(0, 5));
    if (phase === 'running' || phase === 'completed') await passStart(world);
    if (phase === 'completed') await playToEnd(world);
    await world.advance(2 * MINUTE);
    await judge.click(consoleOf(world), 'Log');
    const token = (
      (await judge.click(consoleOf(world), phase === 'completed' ? 'Log' : 'Players & teams')).message?.selects[0]
        ?.customId ?? 'cf:x'
    )
      .split(':')
      .slice(3)
      .join(':');
    const names = [...(service(world) as any).actions.keys()] as string[];
    expect(names.length).toBeGreaterThan(30);
    const args = ['', ':m1', ':1', `:${players[1].id}`, ':a1', `:${token}`, ':q1', ':e1', ':__proto__'];
    const before = rest(mallory);
    const refused: string[] = [];
    for (const name of names) {
      if (/^(withdraw|dropyes)/.test(name)) continue;
      for (const arg of args) {
        const reply = await press(mallory, `${name}${arg}`);
        if (COUNCIL(name)) refused.push(`${name}${arg}: ${reply.text.slice(0, 60)}`);
        await pick(mallory, `${name}${arg}`, players[1].id).catch(() => null);
      }
    }
    await world.advance(2000);
    const now = rest(mallory);
    let at = 0;
    while (at < now.length && now[at] === before[at]) at++;
    expect(now.slice(Math.max(0, at - 80), at + 200)).toBe(before.slice(Math.max(0, at - 80), at + 200));
    expect(new Set(refused.map((r) => r.split(': ')[1])).size).toBeLessThan(8);
    expect(world.logs.error.filter((e) => !/Error handling|Received/.test(e))).toEqual([]);
  },
  120_000,
);

it('A9-A17 the commands of administrators, by a player and by a member of the council', async () => {
  await begin(6, { rated: false }, { testPlayers: true });
  const judge = appoint(world, 'judge');
  const before = rest(judge);
  const members = () => councilChannel(world).permissionOverwrites.cache.size;
  const size = members();
  for (const who of [players[0], judge]) {
    const run = (command: string, options = {}) =>
      who.trySlash(command, { in: weeklyChannel(world), options, force: true } as any);
    for (const [command, options] of [
      ['tournament_council', { subcommand: 'add', user: who.id }],
      ['tournament_test_fill', { count: 8 }],
      ['tournament_test_sim', { action: 'remove' }],
      ['tournament_start_now', { minutes: 1 }],
      ['tournament_cancel', {}],
      ['tournament_close_poll', {}],
      ['tournament_create', { start: '2026-01-18 19:30' }],
      ['match_force_result', { match: 'x', team: 'red' }],
      ['match_cancel', { match: 'x' }],
    ] as Array<[string, any]>) {
      const reply = await run(command, options).catch((e: Error) => ({ text: `thrown ${e.message}` }));
      expect(`${command}: ${reply.text}`).toMatch(/administrator|admin|permission|thrown/i);
    }
  }
  expect(rest(judge)).toBe(before);
  expect(members()).toBe(size);
  expect(Object.keys(lastTournament(world).meta.enrolments)).toHaveLength(6);
});

it('A18-A24 the vote on the maps: before check-in, without one, after taking it back, twice, proposing late', async () => {
  await begin();
  const [m, b] = players;
  await press(m, 'mpv');
  const settings = lastTournament(world);
  expect(settings.meta.phase).toBe('registration');
  const panel = await m.click(statusMessage(world), /Maps/);
  const select = panel.message!.selects[0];
  await m.select(panel.message!, select.options[0].value);
  const open = lastTournament(world).meta.mapVote!;
  expect(open.proposals).toHaveLength(1);
  // A vote before check-in.
  const names = [...(service(world) as any).actions.keys()] as string[];
  for (const name of names) await pick(m, name, open.proposals[0].map).catch(() => null);
  expect(Object.values(lastTournament(world).meta.mapVote!.votes)).toEqual([]);
  await advanceTo(world, CHECKIN_AT + TICK_MS);
  const proposals = JSON.stringify(lastTournament(world).meta.mapVote!.proposals);
  for (const name of names)
    for (const v of [open.proposals[0].map, ...select.options.map((o) => o.value)])
      await pick(b, name, v).catch(() => null);
  // `b` has not checked in; nobody can propose any more.
  expect(JSON.stringify(lastTournament(world).meta.mapVote!.proposals)).toBe(proposals);
  expect(lastTournament(world).meta.mapVote!.votes[b.id] ?? []).toEqual([]);
});

it('A25 removed, then every way back in', async () => {
  await begin();
  const judge = appoint(world, 'judge');
  const [m] = players;
  await decide(world, judge, 'Players & teams', [m.id, 'banned']);
  await press(m, 'enrol');
  await startNow(world);
  for (const a of ['enrol', 'checkin', 'uncheck', 'withdraw', 'enrol', 'checkin', `tj:p1`, 'tm']) await press(m, a);
  expect(lastTournament(world).meta.enrolments[m.id].status).toBe('removed');
  await checkIn(world, players.slice(1));
  await passStart(world);
  expect(coreState(lastTournament(world)).teams.flatMap((t) => t.players)).not.toContain(m.id);
});

it('A26 a player who withdrew does not come back through any undo', async () => {
  await begin();
  const judge = appoint(world, 'judge');
  const [m] = players;
  await decide(world, judge, 'Players & teams', [m.id, 'banned']);
  await undo(world, judge, postWith(world, /removed .* from the sign-up list/));
  await withdraw(world, m);
  const reply = await m.click(statusMessage(world), 'Withdraw').catch(() => null);
  if (reply?.message?.buttons[0]) await m.click(reply.message, reply.message.buttons[0].label);
  await undo(world, judge, postWith(world, /undid/));
  await judge.slash('tournament_undo', { in: councilChannel(world), options: { event: 'm3' } });
  expect(lastTournament(world).meta.enrolments[m.id].status).not.toBe('enrolled');
});
