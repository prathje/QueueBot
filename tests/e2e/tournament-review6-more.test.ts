/** Review 6: old Undo buttons of the rule about who may vote. */
import { World } from '../emulator';
import { appoint, postWith } from './council_helpers';
import {
  councilChannel,
  MINUTE,
  CLOSE_MS,
  lastTournament,
  liveMatches,
  playMatch,
  playToEnd,
  runTournament,
  TICK_MS,
} from './tournament_helpers';
import { cycle, passClose, pollOf, weeklyGamemodes } from './weekly_helpers';
let world: World;
afterEach(() => world.dispose());
it('the Undo under a rule decision works after that poll is over and replaced, and after a restart', async () => {
  world = await World.start({ gamemodes: weeklyGamemodes() });
  const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
  const { id } = pollOf(world);
  const console_ = councilChannel(world).history.find((x) => x.buttons.some((b) => b.label === 'Who may vote'))!;
  const preview = await judge.submit(await judge.click(console_, 'Who may vote'), { matches: '4' });
  await judge.click(preview.message!, 'Confirm');
  await world.advance(TICK_MS);
  await passClose(world);
  expect(pollOf(world).id).not.toBe(id);
  await world.restartBot({ kill: true });
  await deputy.click(postWith(world, 'at least 4 rated'), 'Undo');
  expect((cycle(world)!.ruleActions as any)[0].undoneBy).toBeDefined();
});

it('a result whose match is gone from the database is reported once, however often it is looked for', async () => {
  world = await World.start();
  const players = world.players('p1', 'p2', 'p3', 'p4');
  await runTournament(world, players, { options: { team_size: 1 } });
  const [match] = liveMatches(world);
  await playMatch(world, match, 'red');
  await world.advance(CLOSE_MS);
  const { Match, MatchResult } = (world as any).db.models;
  await Match.deleteMany({ matchId: match.id });
  await MatchResult.deleteMany({ matchId: match.id });
  await world.restartBot();
  const find = jest.spyOn(Match, 'findOne');
  const lost = () =>
    world.channel('queuebot-alerts').history.filter(({ content }) => content.includes('RESULT LOST')).length;
  await world.advance(TICK_MS);
  expect(lost()).toBe(1);
  await playToEnd(world);
  await world.advance(5 * TICK_MS);
  expect(lastTournament(world).record.status).toBe('completed');
  expect(lost()).toBe(1);
  expect(find.mock.calls.filter(([filter]) => (filter as any)?.matchId === match.id).length).toBeLessThanOrEqual(1);
  find.mockRestore();
});
