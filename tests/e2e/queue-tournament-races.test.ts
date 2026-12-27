/** A tournament or another match takes a player at the moment a queue has chosen them: the others go on waiting. */
import { DEFAULT_GAMEMODE_CONFIGS } from '../../src/bot';
import { GamemodeConfig } from '../../src/types';
import { ScriptedPlayer, World } from '../emulator';
import { MINUTE } from './tournament_helpers';

const GCTF = DEFAULT_GAMEMODE_CONFIGS.find(({ id }) => id === 'gctf') as GamemodeConfig;
let world: World;
afterEach(() => world.dispose());
const T = { id: 'tournament', name: 'Test Cup' };
const block = (...p: ScriptedPlayer[]) =>
  world.bot!.getTournamentBridge('gctf')!.syncQueueBlock(
    T,
    p.map((q) => q.id),
  );
const live = () => world.matches().filter((m) => !['completed', 'cancelled', 'closed'].includes(m.state));
const start = async (...names: string[]) => {
  world = await World.start({ gamemodes: [{ ...GCTF, tournament: { enabled: true } }] });
  return world.players(...names);
};
const playersOf = () => {
  const mode = (world.bot as any).gamemodes.get('gctf');
  return ([...mode.queues.values()][0] as any).playerService;
};
const queue = (n: number) => world.channel(`gctf-${n}v${n}`);

it('taken while the players are being marked: no match with them, and the others keep their places', async () => {
  const [a, b, c, d, e] = await start('a', 'b', 'c', 'd', 'e');
  for (const p of [a, b, c]) await p.clickIn(queue(2), 'Join Queue');
  const players = playersOf();
  const real = players.onPlayersFoundMatch.bind(players);
  players.onPlayersFoundMatch = async (ids: string[], id: string) => {
    players.onPlayersFoundMatch = real;
    await real(ids, id);
    await block(b);
  };
  await d.clickIn(queue(2), 'Join Queue');
  await world.advance(5000);
  expect(live()).toEqual([]);
  expect(world.playerDoc(a)?.currentMatch ?? null).toBeNull();
  await e.clickIn(queue(2), 'Join Queue');
  await world.advance(5000);
  expect(live()).toHaveLength(1);
  expect(live()[0].players).not.toContain(b.id);
});

it('taken while the match is being chosen (ratings, maps): the same', async () => {
  const [a, b, c, d, e] = await start('a', 'b', 'c', 'd', 'e');
  for (const p of [a, b, c]) await p.clickIn(queue(2), 'Join Queue');
  const service = (world.bot as any).gamemodes.get('gctf');
  const q = [...(service.queues?.values?.() ?? service.queues)].find((x: any) => x.config.id === 'gctf_2v2') as any;
  const real = q.matchmakingService.processQueue.bind(q.matchmakingService);
  q.matchmakingService.processQueue = async (data: unknown) => {
    const match = await real(data);
    if (match) await block(b);
    return match;
  };
  await d.clickIn(queue(2), 'Join Queue');
  await world.advance(5000);
  expect(live()).toEqual([]);
  await e.clickIn(queue(2), 'Join Queue');
  await world.advance(5000);
  expect(live()).toHaveLength(1);
  expect(live()[0].players).not.toContain(b.id);
});

it('who gets the places back in another queue completes it: that queue makes its match', async () => {
  const [a, b, c, d, x] = await start('a', 'b', 'c', 'd', 'x');
  await a.clickIn(queue(1), 'Join Queue');
  for (const p of [a, b, c]) await p.clickIn(queue(2), 'Join Queue');
  const players = playersOf();
  const real = players.onPlayersFoundMatch.bind(players);
  let once = true;
  players.onPlayersFoundMatch = async (ids: string[], id: string) => {
    await real(ids, id);
    if (!once) return;
    once = false;
    // While the two are being marked: a fourth player joins the other queue, and a tournament takes x.
    void d.clickIn(queue(2), 'Join Queue');
    for (let i = 0; i < 200; i++) await Promise.resolve();
    await block(x);
  };
  await x.clickIn(queue(1), 'Join Queue');
  await world.advance(10 * MINUTE);
  const waiting = [a, b, c, d]
    .filter((p) => world.playerDoc(p)?.currentQueues?.includes('gctf_2v2'))
    .map((p) => p.name);
  expect({ waiting, matches: world.matches().filter((m) => m.players.length === 4).length }).toEqual({
    waiting: [],
    matches: 1,
  });
});

it('taken by another match while the players are being marked: they stay in that one, the others keep their places', async () => {
  const [a, b, c, d, e] = await start('a', 'b', 'c', 'd', 'e');
  for (const p of [a, b, c]) await p.clickIn(queue(2), 'Join Queue');
  const players = playersOf();
  const real = players.onPlayersFoundMatch.bind(players);
  players.onPlayersFoundMatch = async (ids: string[], id: string) => {
    players.onPlayersFoundMatch = real;
    await real([b.id], 'another');
    await real(ids, id);
  };
  await d.clickIn(queue(2), 'Join Queue');
  await world.advance(5000);
  expect(live()).toEqual([]);
  expect([a, b, c, d].map((p) => world.playerDoc(p)?.currentMatch ?? null)).toEqual([null, 'another', null, null]);
  expect([a, b, c, d].map((p) => world.playerDoc(p)?.currentQueues)).toEqual([
    ['gctf_2v2'],
    [],
    ['gctf_2v2'],
    ['gctf_2v2'],
  ]);
  expect(world.logs.error.join()).toContain('MATCH DROPPED in queue gctf_2v2');
  await e.clickIn(queue(2), 'Join Queue');
  await world.advance(5000);
  expect(live()).toHaveLength(1);
  expect([...live()[0].players].sort()).toEqual([a, c, d, e].map((p) => p.id).sort());
});
