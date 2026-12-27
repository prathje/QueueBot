/** Review 6: a player without council rights against everything new. */
import { ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import {
  appoint,
  confirmMenu,
  consoleOf,
  decide,
  dismiss,
  openMenu,
  placeQuestion,
  postWith,
  stateOf,
  undo,
} from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  activeTournament,
  checkIn,
  CLOSE_MS,
  councilChannel,
  createTournament,
  enrol,
  liveMatches,
  liveMatchOf,
  MINUTE,
  playMatch,
  queueBlockOf,
  readyMatch,
  runTournament,
  startNow,
  statusMessage,
  TICK_MS,
} from './tournament_helpers';
import { closePoll, cycle, pollMessage, pollOf, pick, weeklyGamemodes } from './weekly_helpers';

let world: World;
afterEach(() => world.dispose());
const names = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);
const snap = () => JSON.stringify([stateOf(world), activeTournament(world).meta.council, cycle(world)]);

it('during the rounds: 40 forged buttons, menus and forms of a player and of an outsider change nothing', async () => {
  world = await World.start({
    gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxTeams: 4 } } } }],
  });
  const players = world.players(...names(10));
  await runTournament(world, players, { options: { rated: false } });
  const judge = appoint(world, 'judge');
  const [m, n] = liveMatches(world);
  await playMatch(world, n, 'red');
  const w = await m.red[0].click(statusMessage(world), 'Withdraw');
  await m.red[0].click(w.message!, w.message!.buttons[0].label);
  await world.advance(TICK_MS);
  const id = activeTournament(world).record.id;
  const question = placeQuestion(world);
  const replaceIds = question.buttons.map((b) => b.customId);
  const preview = await judge.click(question, 'Replace with p9');
  const confirmIds = preview.message!.buttons.map((b) => b.customId);
  const team = stateOf(world).teams[0].id;
  const outsider = world.player('mallory');
  const before = snap();
  const ids = [
    ...replaceIds,
    ...confirmIds,
    ...[
      'c_people',
      'c_matches',
      'c_settings',
      'c_settings:base',
      'c_cancel',
      'c_pause',
      'c_log',
      'undo:e1',
      'undo:m1',
      'undo:s1',
      'undo:q1',
      'undo:p1',
      'cf:x:ok:1',
      'cf',
      'c_place',
      `c_place:${team}`,
      'qs',
      'qv',
      'qc:0.0',
      'qu:q1',
      'pc',
      'pu',
      'pu:p1',
      'px',
    ].map((a) => `t:${id}:${a}`),
  ];
  for (const player of [players[9], m.red[1], outsider]) {
    for (const customId of ids) {
      for (const r of [
        await player.sendClick(statusMessage(world), customId),
        await player.sendSelect(statusMessage(world), customId, [team]),
        await player.sendModal(statusMessage(world).channel as any, customId, {
          value: '1',
          matches: '1',
          reason: 'x',
          note: 'x',
          a: '9',
          b: '0',
        }),
      ])
        expect(r.content.startsWith('✅')).toBe(false);
    }
  }
  expect(ids.length).toBeGreaterThan(25);
  expect(snap()).toBe(before);
  // The match channels: an outsider and a standby neither see nor score.
  for (const player of [outsider, players[9]]) expect(player.canSee(n.channel)).toBe(false);
  expect(judge.canSee(n.channel)).toBe(true);
  // Slash commands.
  for (const cmd of ['tournament_undo', 'tournament_log', 'tournament_close_poll', 'tournament_council']) {
    const r = await outsider
      .slash(cmd, { in: councilChannel(world), options: { event: 'e1' } } as any)
      .catch((e) => ({ content: `refused by Discord: ${e.message}` }));
  }
  expect(snap()).toBe(before);
  // Council spectators do not vote or ready up for the players.
  for (const label of ['Red Wins', 'Blue Wins', 'Cancel Match', 'Ready Up!'])
    await judge.clickIn(n.channel, label).catch(() => null);
  dismiss(world, judge);
  await world.advance(TICK_MS);
  expect(judge.canSee(n.channel)).toBe(false);
  expect((await judge.sendClick(statusMessage(world), confirmIds[0])).content.startsWith('✅')).toBe(false);
  // Only that they are no member any more.
  expect(snap()).toBe(before.replace(/"members":\["member:\d+"\]/, '"members":[]'));
});

it('the poll: council members cannot close it; a stolen confirm button of the administrator does nothing', async () => {
  world = await World.start({ gamemodes: weeklyGamemodes() });
  const players = world.players(...names(5));
  const judge = appoint(world, 'judge');
  for (const p of players) await pick(world, p, 1);
  const { id } = pollOf(world);
  const panel = await world.admin().slash('tournament_close_poll', { in: councilChannel(world) });
  const { customId } = panel.message!.button('Close the poll now');
  for (const p of [judge, players[0]]) {
    await p.sendClick(pollMessage(world), customId);
    await p.slash('tournament_close_poll', { in: councilChannel(world) }).catch(() => null);
  }
  await world.advance(12 * MINUTE);
  expect(pollOf(world)).toMatchObject({ id, state: 'open' });
});

it('the council kills the poll all the same: nobody is eligible any more', async () => {
  world = await World.start({ gamemodes: weeklyGamemodes() });
  const players = world.players(...names(6));
  const judge = appoint(world, 'judge');
  for (const p of players) await pick(world, p, 1);
  const { id } = pollOf(world);
  const console_ = councilChannel(world).history.find((x) => x.buttons.some((b) => b.label === 'Who may vote'))!;
  const preview = await judge.submit(await judge.click(console_, 'Who may vote'), { matches: '1000' });
  await judge.click(preview.message!, 'Confirm');
  await world.advance(pollOf(world).decidesAt - Date.now() + 2 * MINUTE);
  expect(world.tournamentData.tournaments.size).toBe(1);
});

it('an undone rule can be brought back by undoing the undo', async () => {
  world = await World.start({ gamemodes: weeklyGamemodes() });
  const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
  const console_ = councilChannel(world).history.find((x) => x.buttons.some((b) => b.label === 'Who may vote'))!;
  const preview = await judge.submit(await judge.click(console_, 'Who may vote'), { matches: '4' });
  await judge.click(preview.message!, 'Confirm');
  await world.advance(TICK_MS);
  await deputy.click(postWith(world, 'at least 4 rated'), 'Undo');
  await world.advance(TICK_MS);
  const undone = postWith(world, 'undid `q');
  expect(undone.buttons.map((b) => b.label)).toContain('Undo');
});

it('a spectating council member cannot vote or ready up in a running game', async () => {
  world = await World.start({ gamemodes: [{ ...TEST_GAMEMODES[0], tournament: {} }] });
  const players = world.players(...names(8));
  const judge = appoint(world, 'judge');
  await runTournament(world, players, { options: { rated: false } });
  const [m] = liveMatches(world);
  expect(judge.canSee(m.channel)).toBe(true);
  await judge.clickIn(m.channel, 'Ready Up!');
  await readyMatch(world, m);
  await m.red[0].clickIn(m.channel, 'Red Wins');
  await m.red[1].clickIn(m.channel, 'Red Wins');
  const r = await judge.clickIn(m.channel, 'Red Wins');
  await world.advance(TICK_MS);
  expect(stateOf(world).encounters[m.encounterId].games.some((g) => g.result)).toBe(false);
  expect(m.doc().state).toBe('in_progress');
});
