/** Queue matches while Discord refuses the message with the Ready button, or the results webhook does not answer. */
import { ScriptedPlayer, World, WorldOptions } from '../emulator';
import { isBlocked, joinQueue, MESSAGE_UPDATE_MS, penaltyOf, READY_TIMEOUT_MS } from './helpers';

let world: World;
let players: ScriptedPlayer[];

async function start(options: WorldOptions = {}): Promise<void> {
  world = await World.start(options);
  players = world.players('p1', 'p2');
}

afterEach(() => world.dispose());

describe('the message with the Ready button cannot be sent', () => {
  it('once: it is sent again, and the time to ready up starts only then', async () => {
    await start();
    let refused = 0;
    world.discord.refuse('channel.send', (channel) => /^match-/.test(channel.name) && refused++ < 2);
    await joinQueue(world.channel('duel-1v1'), players.slice(0, 1));
    void joinQueue(world.channel('duel-1v1'), players.slice(1));
    await world.settle();
    await world.advance(4000);
    const [match] = world.matches();
    expect(match.state).toBe('ready_up');
    await world.advance(READY_TIMEOUT_MS - 1000);
    expect(world.matches()[0].state).toBe('ready_up');
    await world.advance(1000);
    expect(world.matches()[0].state).not.toBe('ready_up');
  });

  it('in a queue match: nobody is penalised, the players are free, no channel is left', async () => {
    await start();
    const allow = world.discord.refuse('channel.send', (channel) => /^match-/.test(channel.name));
    const before = world.channels().length;
    // Not awaited: the answer to the click that completes the match comes after the attempts.
    await joinQueue(world.channel('duel-1v1'), players.slice(0, 1));
    void joinQueue(world.channel('duel-1v1'), players.slice(1));
    await world.settle();
    await world.advance(READY_TIMEOUT_MS + 10_000);
    for (const player of players) {
      expect(isBlocked(world, player)).toBe(false);
      expect(penaltyOf(world, player)).toMatchObject({ misses: 0 });
      expect(world.playerDoc(player)?.currentMatch ?? null).toBeNull();
    }
    expect(world.channels()).toHaveLength(before);
    allow();
  });
});

it('a results webhook that hangs delays neither the ratings of a queue match nor the tournament', async () => {
  await start({ resultsWebhookUrl: 'https://results.example/hook' });
  const signals: Array<AbortSignal | undefined> = [];
  (globalThis.fetch as jest.Mock).mockImplementation((_url: unknown, init: { signal?: AbortSignal }) => {
    signals.push(init.signal);
    return new Promise(() => undefined);
  });
  await joinQueue(world.channel('duel-1v1'), players);
  const match = world.matches().find((candidate) => candidate.queueId === 'duel_1v1')!;
  const channel = world.channels().find((candidate) => candidate.id === match.discordChannelId) as never;
  for (const player of players) await player.clickIn(channel, 'Ready Up!');
  await world.advance(MESSAGE_UPDATE_MS);
  for (const player of players) await player.clickIn(channel, 'Red Wins');
  await world.settle();
  expect(signals).toHaveLength(1);
  expect(signals[0]).toBeInstanceOf(AbortSignal);
  expect(world.ratings()).toHaveLength(2);
});
