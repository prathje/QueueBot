/**
 * More from the eighth review: simulated players over a restart without the switch, the start of 3v3 with a slow
 * storage, a DM that hangs, and an automatic team size when the bot was down around the start.
 */
import { DEFAULT_GAMEMODE_CONFIGS } from '../../src/bot';
import { getPhase } from '../../src/tournament/queries';
import { settingsOf } from '../../src/tournament/service/render';
import { GamemodeConfig } from '../../src/types';
import { ScriptedPlayer, World } from '../emulator';
import { appoint, decide, undo, postWith, expectRatingsFollowLog } from './council_helpers';
import { slow } from './review7_support';
import { expectNoTrace, finishSolo, testFill } from './solo_helpers';
import {
  checkIn,
  CHECKIN_AT,
  coreState,
  createTournament,
  dmTexts,
  enrol,
  FIRST_MATCHES_AT,
  HOUR,
  lastTournament,
  liveMatches,
  MINUTE,
  playToEnd,
  START_AT,
  startNow,
  statusMessage,
  TICK_MS,
} from './tournament_helpers';
import { advanceTo } from './weekly_helpers';

const GCTF = DEFAULT_GAMEMODE_CONFIGS.find(({ id }) => id === 'gctf') as GamemodeConfig;
const gctf = (tournament: GamemodeConfig['tournament'] = {}): GamemodeConfig[] => [
  { ...GCTF, id: 'duel', pingRole: 'duel-lfg', tournament: { enabled: true, ...tournament } },
];
let world: World;
afterEach(() => world.dispose());
const size = () => settingsOf(lastTournament(world).record).teamSize;
const reminders = (p: ScriptedPlayer) => dmTexts(p).filter((t) => /^(⏰|🚨)/u.test(t) && !t.includes('now starts'));

it('sims: conversions, reminders, and a restart without the switch: no trace, and it is played to the end', async () => {
  world = await World.start({
    gamemodes: gctf({ teamSizeMode: 'auto' }),
    testPlayers: true,
    resultsWebhookUrl: 'https://results.example/hook',
  });
  const me = world.player('me');
  const judge = appoint(world, 'judge');
  await createTournament(world, { name: 'Trial Cup', rated: false });
  await enrol(world, [me]);
  await testFill(world, { count: 13, premade: true, game_seconds: 5 });
  await decide(world, judge, 'Team size', ['3']);
  await undo(world, judge, postWith(world, 'converted the tournament'));
  await decide(world, judge, 'Players & teams', ['sim-2', 'banned']);
  await undo(world, judge, postWith(world, 'from the sign-up list'));
  await advanceTo(world, CHECKIN_AT + 2 * TICK_MS);
  expect(size()).toBe(3);
  delete process.env.TOURNAMENT_TEST_PLAYERS;
  await world.restartBot({ kill: true });
  await advanceTo(world, START_AT);
  await checkIn(world, [me]);
  await advanceTo(world, FIRST_MATCHES_AT + 2 * TICK_MS);
  const refused = await testFill(world, { count: 1 }).catch((e: Error) => ({ content: e.message }));
  expect(refused.content).not.toContain('signed up');
  await finishSolo({ world, me, judge });
  expect(getPhase(coreState(lastTournament(world)))).toBe('completed');
  expect(reminders(me).length).toBeLessThanOrEqual(4);
  expectNoTrace(world);
  expect(world.logs.log.filter((l) => /DM sim-/.test(l))).toEqual([]);
  expect(world.logs.error).toEqual([]);
}, 120_000);

it('36 players in 3v3 with a store of 2 seconds per call: starts, once, and nobody is told twice', async () => {
  world = await World.start({ gamemodes: gctf({ teamSizeMode: 'auto' }) });
  const players = world.players(...Array.from({ length: 36 }, (_, i) => `n${i + 1}`));
  await createTournament(world, { name: 'Test Cup' });
  await enrol(world, players);
  await advanceTo(world, START_AT - 61 * MINUTE);
  const fast = slow(world, 2000, /updateMeta|appendEvents|load/);
  await advanceTo(world, CHECKIN_AT + 2 * TICK_MS);
  const acts = Promise.all(players.slice(0, 35).map((p) => p.click(statusMessage(world), 'Check in')));
  const replies = await world.drive(acts);
  expect(replies.filter((r) => !/You are checked in/.test(r.content)).map((r) => r.content)).toEqual([]);
  await advanceTo(world, FIRST_MATCHES_AT + 4 * MINUTE);
  const state = coreState(lastTournament(world));
  expect(state.teams.map((t) => t.players.length)).toEqual(Array(11).fill(3));
  expect(state.standby).toHaveLength(2);
  expect(liveMatches(world)).toHaveLength(5);
  expect(reminders(players[0])).toHaveLength(2);
  expect(reminders(players[35])).toHaveLength(6);
  fast();
  await world.advance(MINUTE);
  await playToEnd(world);
  await expectRatingsFollowLog(world);
}, 240_000);

it.each([1, 6])(
  '%i players whose DMs hang: the others hear that check-in is open',
  async (hanging) => {
    world = await World.start({ gamemodes: gctf() });
    const players = world.players(...Array.from({ length: 10 }, (_, i) => `n${i + 1}`));
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, players);
    await advanceTo(world, CHECKIN_AT - 1000);
    const target = world.discord as any;
    const run = target.rest;
    const calls = new Set<string>();
    let left = hanging;
    target.rest = async (name: string, about: unknown) => {
      calls.add(name);
      if (name === 'user.send' && left > 0) {
        left--;
        await new Promise(() => undefined);
      }
      return run.call(target, name, about);
    };
    await world.advance(5 * MINUTE);
    expect([...calls]).toContain('user.send');
    expect(
      players
        .slice(hanging)
        .filter((p) => !dmTexts(p).some((t) => t.includes('Check-in is open')))
        .map((p) => p.name),
    ).toEqual([]);
  },
  60_000,
);

it('the start is moved from tomorrow to 20 minutes from now, and by 24 hours back: no burst of reminders', async () => {
  world = await World.start({ gamemodes: gctf() });
  const players = world.players(...Array.from({ length: 10 }, (_, i) => `n${i + 1}`));
  await createTournament(world, { name: 'Test Cup' });
  await enrol(world, players);
  await startNow(world, 20);
  await undo(world, world.admin(), postWith(world, 'moved the start'));
  await world.advance(HOUR);
  expect(reminders(players[0]).length).toBeLessThanOrEqual(1);
  await advanceTo(world, FIRST_MATCHES_AT + TICK_MS);
  // The day itself: 60, 30, then -5, 0, +2, +4; the 15 is the DM about check-in.
  expect(reminders(players[0]).length).toBeLessThanOrEqual(7);
  expect(reminders(players[0]).length).toBeGreaterThanOrEqual(6);
});

it.each([
  [-20, 10],
  [-20, -3],
  [-10, 6],
  [-1, 3],
])(
  'the bot is down from %i to %i minutes around the start, automatic size: a real check-in, 3v3, nothing told twice',
  async (from, to) => {
    world = await World.start({ gamemodes: gctf({ teamSizeMode: 'auto' }) });
    const players = world.players(...Array.from({ length: 12 }, (_, i) => `n${i + 1}`));
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, players);
    const judge = appoint(world, 'judge');
    await advanceTo(world, START_AT + from * MINUTE);
    const early = lastTournament(world).meta.phase === 'checkin';
    if (early) await checkIn(world, players.slice(0, 6));
    await world.killBot();
    await world.advance(START_AT + to * MINUTE - Date.now());
    await world.boot();
    await world.advance(2 * TICK_MS);
    const { meta } = lastTournament(world);
    expect(meta.phase).toBe('checkin');
    await checkIn(world, early ? players.slice(6) : players);
    // A second crash, then a move by the council and its undo.
    await world.restartBot({ kill: true });
    await decide(world, judge, 'Move the start', ['=+10']);
    await undo(world, judge, postWith(world, /moved the start/));
    await world.restartBot({ kill: true });
    await world.advance(30 * MINUTE);
    const state = coreState(lastTournament(world));
    expect(state.teams.map((t) => t.players.length)).toEqual([3, 3, 3, 3]);
    const texts = dmTexts(players[11]).filter((t) => /^(⏰|🚨|🟡)/u.test(t));
    expect(texts.filter((t, i) => texts.indexOf(t) !== i && !/starts <t|is starting/.test(t))).toEqual([]);
    expect(world.logs.error).toEqual([]);
  },
  60_000,
);

it('the bot is back two minutes before check-in closes: the start is postponed, and the automatic size looks at the players', async () => {
  world = await World.start({ gamemodes: gctf({ teamSizeMode: 'auto' }) });
  const players = world.players(...Array.from({ length: 12 }, (_, i) => `n${i + 1}`));
  await createTournament(world, { name: 'Test Cup' });
  await enrol(world, players);
  await advanceTo(world, START_AT - 20 * MINUTE);
  await world.killBot();
  await world.advance(23 * MINUTE);
  await world.boot();
  await world.advance(3 * MINUTE);
  const { meta } = lastTournament(world);
  expect(meta.phase).toBe('checkin');
  expect(meta.startAt).toBeGreaterThan(START_AT);
  expect(size()).toBe(3);
});
