/** Review 6: old Undo buttons of the rule about who may vote. */
import { World } from '../emulator';
import { appoint, postWith } from './council_helpers';
import { councilChannel, MINUTE, TICK_MS } from './tournament_helpers';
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
  const r = await deputy.click(postWith(world, 'at least 4 rated'), 'Undo');
  expect((cycle(world)!.ruleActions as any)[0].undoneBy).toBeDefined();
});
