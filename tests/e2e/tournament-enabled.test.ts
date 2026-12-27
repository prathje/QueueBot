/** Tournaments are switched on per gamemode: what is there without them, and what happens when that changes. */
import { TEST_GAMEMODES, World } from '../emulator';
import { IDLE_CHANNELS, isDead, joinQueue, TOURNAMENT_CHANNELS } from './helpers';
import {
  activeTournament,
  createTournament,
  enrol,
  MINUTE,
  runTournament,
  service,
  statusMessage,
  storedTournaments,
  weeklyChannel,
} from './tournament_helpers';
import { pollMessage, weeklyGamemodes } from './weekly_helpers';

const OFF = 'Tournaments are not enabled for Duel Arena.';
let world: World;
afterEach(() => world.dispose());

const configs = (enabled: boolean | undefined, modes = TEST_GAMEMODES) =>
  modes.map((mode) => ({ ...mode, tournament: { ...mode.tournament, enabled } }));
/** The next start of the bot has another config. */
async function restartWith(enabled: boolean, modes = TEST_GAMEMODES): Promise<void> {
  await world.shutdownBot();
  (world as any).gamemodes = configs(enabled, modes);
  await world.boot();
}
const alerts = (): string =>
  world
    .channel('queuebot-alerts')
    .history.map(({ content }) => content)
    .join('\n');

it('in production only gCTF has them', async () => {
  world = await World.start({ gamemodes: 'default' });
  const weekly = world.channels().filter(({ name }) => /weekly/i.test(name));
  expect(weekly.map(({ name }) => name)).toEqual([
    'gctf-weekly',
    'gctf-weekly-council',
    'Weekly Lounge',
    'Weekly Council',
  ]);
  expect(new Set(weekly.map(({ parentId }) => parentId)).size).toBe(1);
  expect(
    world
      .bot!.getTournaments()!
      .getServices()
      .map(({ gamemodeId }) => gamemodeId),
  ).toEqual(['gctf']);
  const reply = await world.admin().slash('tournament_info', { in: world.channel('dm-1v1') });
  expect(reply.content).toBe('Tournaments are not enabled for Vanilla DM.');
  expect(reply.ephemeral).toBe(true);
});

it.each([undefined, false])(
  'enabled %p: no channels, no work, the commands say so; the queues run',
  async (enabled) => {
    world = await World.start({ gamemodes: configs(enabled) });
    await world.advance(30 * MINUTE);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS - TOURNAMENT_CHANNELS.length);
    expect(world.channels().filter(({ name }) => /weekly/i.test(name)).length).toBe(0);
    expect(world.bot!.getTournaments()!.getServices()).toEqual([]);
    const queue = world.channel('duel-1v1');
    for (const [name, options] of [
      ['tournament_create', { start: '2026-01-17 19:30' }],
      ['tournament_info', {}],
      ['tournament_council', { subcommand: 'list' }],
      ['tournament_close_poll', {}],
    ] as const) {
      const reply = await world.admin().slash(name, { in: queue, options } as never);
      expect([reply.content, reply.ephemeral]).toEqual([OFF, true]);
    }
    const lfg = world.channel(/lfg/);
    const named = await world.admin().slash('tournament_info', { in: lfg, options: { gamemode: 'duel' } });
    expect(named.content).toBe(OFF);
    await joinQueue(queue, world.players('a', 'b'));
    expect(world.matches()).toHaveLength(1);
    expect(storedTournaments(world)).toEqual([]);
  },
);

it('weekly without tournaments does nothing, and the administrators are told once', async () => {
  world = await World.start({ gamemodes: configs(false, weeklyGamemodes()) });
  await world.advance(60 * MINUTE);
  expect(alerts().match(/weekly\.enabled needs tournament\.enabled/g)).toHaveLength(1);
  expect(world.tournamentData.gamemodes.size).toBe(0);
});

it('off after a trial: nothing is touched, old buttons are answered; on again: it goes on', async () => {
  world = await World.start();
  const players = world.players('a', 'b', 'c', 'd', 'e');
  await createTournament(world, { name: 'Test Cup', team_size: 1 });
  await enrol(world, players.slice(0, 4));
  await world.advance(MINUTE);
  const message = statusMessage(world);
  const channels = () => world.channels().map(({ id, name }) => `${id} ${name}`);
  const posts = () => weeklyChannel(world).history.map(({ id, text }) => `${id} ${text}`);
  const before = [channels(), storedTournaments(world)];

  await restartWith(false);
  const shown = posts();
  await world.advance(24 * 60 * MINUTE);
  expect([channels(), storedTournaments(world)]).toEqual(before);
  expect(posts()).toEqual(shown);
  for (const { customId } of message.buttons) {
    const reply = await players[4].sendClick(message, customId);
    expect([reply.content, reply.ephemeral]).toEqual([OFF, true]);
  }
  expect(isDead(await players[4].sendClick(message, 'nobody_knows_this'))).toBe(true);

  await restartWith(true);
  expect(Object.keys(activeTournament(world).meta.enrolments)).toEqual(players.slice(0, 4).map(({ id }) => id));
  expect(statusMessage(world).id).toBe(message.id);
  expect((await enrol(world, [players[4]]))[0].content).not.toBe(OFF);
  expect(Object.keys(activeTournament(world).meta.enrolments)).toHaveLength(5);
  expect(service(world).getActive()).not.toBeNull();
  expect(world.channels().filter(({ name }) => name === 'duel-weekly').length).toBe(1);
});

it('off while a tournament is being played: its players can use the queues', async () => {
  world = await World.start();
  const players = world.players('a', 'b', 'c', 'd');
  await runTournament(world, players, { options: { team_size: 1 } });
  await restartWith(false);
  await world.advance(1000);
  const reply = await players[0].clickIn(world.channel('duel-1v1'), 'Join Queue');
  expect(reply.content).toContain('You joined');
});

it('off with an open poll: its menu is answered, too', async () => {
  world = await World.start({ gamemodes: weeklyGamemodes() });
  const message = pollMessage(world);
  const [ann] = world.players('ann');
  await restartWith(false, weeklyGamemodes());
  const reply = await ann.select(message, ['1']);
  expect([reply.content, reply.ephemeral]).toEqual([OFF, true]);
});
