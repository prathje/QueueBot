import { World } from '../emulator';
import { appoint, consoleOf, openMenu } from './council_helpers';
import { joinQueue, startMatch } from './helpers';
import { bad, crowd, slow, together, say } from './review7_support';
import {
  activeTournament,
  createTournament,
  enrol,
  liveMatches,
  MINUTE,
  runTournament,
  statusMessage,
  TICK_MS,
} from './tournament_helpers';

let world: World;
afterEach(async () => world?.dispose());

test('M1 one slow match creation does not leave clicks in another queue unanswered', async () => {
  world = await World.start();
  const [a, b, c, d] = crowd(world, 4);
  const gate = world.discord.pause('channels.create');
  await joinQueue(world.channel('duel-1v1'), [a]);
  const p = b.tryClickIn(world.channel('duel-1v1'), 'Join Queue');
  await world.settle();
  const other = world.channel('duel-2v2');
  const answers: Record<string, string> = {};
  const first = c.tryClickIn(other, 'Join Queue').then((r) => (answers.c = r.text));
  await world.settle();
  const second = d.tryClickIn(other, 'Join Queue');
  await world.advance(30_000);
  const queued = world.playerDoc(d)?.currentQueues ?? [];
  say('M1 after 30 s', { answers, queued });
  gate.release();
  await world.drive(Promise.all([p, first, second]));
  expect(queued).toEqual(['duel_2v2']);
});

test('M2 Show My Rank and the leaderboard agree on tied players', async () => {
  world = await World.start();
  const ps = crowd(world, 8);
  for (let i = 0; i < 8; i += 2) {
    const m = await startMatch(world, 'duel-1v1', [ps[i].name + 'x', ps[i + 1].name + 'x']);
    for (const p of m.players) await p.tryClickIn(m.channel, 'Red Wins').catch(() => undefined);
    await world.advance(15_000);
  }
  const board = world.channel(/leaderboard/);
  const embed = board.history[board.history.length - 1].embeds[0];
  const ranks = embed.fields[0].value.split('\n');
  const ids = embed.fields[1].value.split('\n');
  const rows: string[][] = [];
  for (const [i, id] of ids.entries()) {
    const r = await world.playerById(id.replace(/\D/g, '')).clickIn(board, /show_rank/);
    rows.push([ranks[i], r.message!.field('Rank') ?? '']);
  }
  say('M2', rows);
  expect(rows.map(([x]) => x)).toEqual(rows.map(([, y]) => y));
});

test('M3 the same click delivered twice, clicks on finished things, council spam, history spam', async () => {
  world = await World.start();
  const ps = crowd(world, 50);
  await runTournament(world, ps.slice(0, 8), { options: { team_size: 1 } });
  const member = appoint(world, 'council');
  slow(world, 30);
  const buttons = consoleOf(world).buttons;
  const spam = await together(
    world,
    Array.from(
      { length: 50 },
      (_, i) => () => member.sendClick(consoleOf(world), buttons[i % buttons.length].customId),
    ),
    300_000,
  );
  say('M3 console spam', { tookMs: spam.tookMs, bad: bad(spam.results).slice(0, 3) });
  expect(bad(spam.results)).toEqual([]);
  const match = liveMatches(world)[0];
  const outsiders = await together(
    world,
    ps.map((p) => () => p.tryClickIn(match.channel, 'Ready Up!', { force: true })),
  );
  say('M3 outsiders', {
    texts: [...new Set(outsiders.results.map((r) => r.text))],
    ready: match.doc().readyPlayers?.length,
  });
  const history = await together(
    world,
    ps.map((p) => () => p.tryClickIn(world.channel(/leaderboard/), /show_history/)),
  );
  expect(bad(history.results)).toEqual([]);
});

test('M4 clicks right after a restart and across a tick', async () => {
  world = await World.start();
  const ps = crowd(world, 20);
  await createTournament(world, { name: 'Test Cup', team_size: 2 });
  await enrol(world, ps.slice(0, 10));
  await world.restartBot({ kill: true });
  slow(world, 50);
  const acts = ps.slice(10).map((p) => () => p.tryClick(statusMessage(world), 'Enrol'));
  await world.advance(TICK_MS - 200);
  const { results, tookMs } = await together(world, acts);
  say('M4', { tookMs, enrolments: Object.keys(activeTournament(world).meta.enrolments).length });
  expect(bad(results)).toEqual([]);
  expect(Object.keys(activeTournament(world).meta.enrolments)).toHaveLength(20);
});

test('M5 a doubled pick in a council menu does not lose the menu', async () => {
  world = await World.start();
  await runTournament(world, crowd(world, 8), { options: { team_size: 2 } });
  const member = appoint(world, 'council');
  const panel = await openMenu(world, member, 'Settings');
  const menu = panel.message!.selects[0];
  slow(world, 200, /load/);
  await together(
    world,
    [0, 1].map(() => () => member.sendSelect(panel.message!, menu.customId, [menu.options[0].value])),
  );
  await world.advance(2000);
  say('M5', panel.message!.text);
  expect(panel.message!.text).toMatch(/which one/);
});

test('M6 a status, queue or leaderboard message that cannot be edited (50001, 10008, 500) leaves no unhandled error', async () => {
  world = await World.start();
  const seen: unknown[] = [];
  const on = (e: unknown) => seen.push(e);
  process.on('unhandledRejection', on);
  const ps = crowd(world, 6);
  await createTournament(world, { name: 'Test Cup', team_size: 1 });
  const stop = world.discord.refuse('message.edit');
  const stop2 = world.discord.refuse('channel.send');
  const clicks = [...(await enrol(world, ps))];
  await joinQueue(world.channel('duel-2v2'), ps.slice(0, 2));
  await world.advance(5 * MINUTE);
  stop();
  stop2();
  await world.advance(5 * MINUTE);
  process.off('unhandledRejection', on);
  say('M6', {
    unhandled: seen.length,
    status: (statusMessage(world).text.match(/<@\d+>/g) ?? []).length,
    queue: world.channel('duel-2v2').history.slice(-1)[0].field('Players in Queue'),
  });
  expect(bad(clicks)).toEqual([]);
  expect(seen).toEqual([]);
});

test('M7 the queue message shows the right number after an edit that failed', async () => {
  world = await World.start();
  const stop = world.discord.refuse('message.edit');
  const queue = world.channel('duel-2v2');
  await joinQueue(queue, crowd(world, 2));
  await world.advance(5000);
  stop();
  await world.advance(30 * MINUTE);
  expect(queue.history.slice(-1)[0].field('Players in Queue')).toBe('2/4');
});
