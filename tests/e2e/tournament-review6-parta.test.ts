/** Review 6: the third fix round, tried again in other orders. */
import { ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, decide, expectRatingsFollowLog, postWith, ratingRows, stateOf, undo } from './council_helpers';
import {
  CLOSE_MS,
  councilChannel,
  lastTournament,
  liveMatches,
  MINUTE,
  playMatch,
  playToEnd,
  queueBlockOf,
  runTournament,
  statusMessage,
  TICK_MS,
  weeklyChannel,
} from './tournament_helpers';
let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;
afterEach(() => world.dispose());
async function run(count: number, options: Record<string, number | boolean> = {}) {
  world = await World.start({
    gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxTeams: 4 } } } }],
  });
  players = world.players(...Array.from({ length: count }, (_, i) => `p${i + 1}`));
  await runTournament(world, players, { options });
  judge = appoint(world, 'judge');
  deputy = appoint(world, 'deputy');
}
const OLD = 'Corrected ranking';
const corrected = () =>
  weeklyChannel(world)
    .history.filter((m) => m.content.includes(OLD))
    .map((m) => m.content);

it.each([0, 1, 2, 3, 4, 5])(
  'lost result, crash, the result is changed by the council, second crash after %i saves',
  async (n) => {
    await run(4, { team_size: 1 });
    const [m] = liveMatches(world);
    world.db.failNext('MatchResult.save');
    const real = world.tournamentStore.appendEvents.bind(world.tournamentStore);
    (world.tournamentStore as any).appendEvents = async (...a: any[]) => {
      const r = await (real as any)(...a);
      return JSON.stringify(a).includes('gameReported') ? new Promise(() => undefined) : r;
    };
    await playMatch(world, m, 'red').catch(() => undefined);
    await world.advance(2000);
    (world.tournamentStore as any).appendEvents = real;
    await world.restartBot({ kill: true });
    for (let i = 0; i < n; i++) await world.advance(100);
    await decide(world, judge, 'Matches & results', ['R1 M1', 'over:1:B']);
    await world.restartBot({ kill: true });
    await world.advance(5 * TICK_MS);
    expect(world.results({ matchId: m.id })).toHaveLength(1);
    await expectRatingsFollowLog(world);
    await undo(world, deputy, postWith(world, 'changed the result'));
    await world.restartBot({ kill: true });
    await world.advance(5 * TICK_MS);
    await expectRatingsFollowLog(world);
  },
);

it('the newest corrected ranking is the true one after changes, restarts, an undo and its undo', async () => {
  await run(4, { team_size: 1 });
  await playToEnd(world);
  await world.advance(3 * MINUTE);
  const final = stateOf(world).final!.encounterId;
  const games = stateOf(world).encounters[final].games.length;
  const ranking = () => {
    const e = stateOf(world).encounters[final];
    const wins = (t: 'A' | 'B') => e.games.filter((g) => g.result?.winner === t).length;
    const w = wins('A') > wins('B') ? e.teamA : e.teamB!;
    return stateOf(world).teams.find((t) => t.id === w)!.players[0];
  };
  const shown = () => {
    const all = corrected();
    return all[all.length - 1]?.match(/🥇.*<@(\d+)>/)?.[1];
  };
  const first = ranking();
  const winner = stateOf(world).encounters[final].games[0].result!.winner === 'A' ? 'B' : 'A';
  await decide(world, judge, 'Matches & results', [final, `forfeit:${winner === 'A' ? 'B' : 'A'}`]).catch(async () =>
    decide(world, judge, 'Matches & results', [final, `over:1:${winner}`]),
  );
  await world.advance(TICK_MS);
  const post = postWith(world, /<@.*(changed the result|forfeit|lose)/);
  await undo(world, deputy, post);
  await world.advance(TICK_MS);
  expect(shown()).toBe(first);
  await world.restartBot({ kill: true });
  await world.advance(TICK_MS);
  const before = corrected().length;
  await undo(world, judge, postWith(world, 'undid `'));
  await world.advance(TICK_MS);
  expect(shown()).not.toBe(first);
  await world.restartBot({ kill: true });
  await world.advance(5 * MINUTE);
  expect(corrected().length).toBe(before + 1);
  await expectRatingsFollowLog(world);
});

it('manual lock and release undone in all orders, with kills; ends with the tournament', async () => {
  await run(9, { rated: false });
  const p = players[8];
  const pick = (what: string) => decide(world, judge, 'Players & teams', ['queues', p.id, what]);
  await pick('release');
  const a = postWith(world, 'released <@');
  await pick('lock');
  const b = postWith(world, 'locked <@');
  await undo(world, deputy, b);
  expect(queueBlockOf(world, p)).toBeNull();
  await world.restartBot({ kill: true });
  await world.advance(TICK_MS);
  await undo(world, deputy, a);
  expect(queueBlockOf(world, p)).not.toBeNull();
  await undo(world, judge, postWith(world, 'undid `'));
  expect(queueBlockOf(world, p)).toBeNull();
  await world.restartBot({ kill: true });
  await world.advance(TICK_MS);
  expect(queueBlockOf(world, p)).toBeNull();
  await pick('lock');
  await playToEnd(world);
  await world.advance(3 * MINUTE);
  for (const x of players) expect(queueBlockOf(world, x)).toBeNull();
});

it('two council members change results in random orders and undo them: ratings follow the log', async () => {
  await run(4, { team_size: 1 });
  for (const m of liveMatches(world)) await playMatch(world, m, 'red');
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 25; i++) {
    const who = [judge, deputy][rnd(2)];
    const enc = ['R1 M1', 'R1 M2'][rnd(2)];
    const kind = rnd(4);
    try {
      if (kind === 0) await decide(world, who, 'Matches & results', [enc, `over:1:${'AB'[rnd(2)]}`]);
      else if (kind === 1) await decide(world, who, 'Matches & results', [enc, 'score:1', ['=10:3', '=3:10'][rnd(2)]]);
      else {
        const posts = councilChannel(world).history.filter((x) => x.buttons.some((y) => y.label === 'Undo'));
        await undo(world, who, posts[rnd(posts.length)]);
      }
    } catch {
      /* refused */
    }
    if (rnd(8) === 0) await world.restartBot({ kill: true });
    await expectRatingsFollowLog(world);
  }
});
