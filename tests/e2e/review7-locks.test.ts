/**
 * What hangs or is slow in one place must not hold up another, a click counts from when it was made, and a message
 * that is gone or could not be edited comes back once. All through the real bot, with a slow storage or a slow Discord.
 */
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, consoleOf } from './council_helpers';
import {
  findMatch,
  isDead,
  joinQueue,
  mapSelectionGamemodes,
  MESSAGE_UPDATE_MS,
  startMatch,
  VOTE_POOL,
} from './helpers';
import { bad, crowd, hang, slow, slowDiscord, together } from './review7_support';
import {
  GRACE_MS,
  activeTournament,
  checkIn,
  createTournament,
  dmTexts,
  enrol,
  lastTournament,
  liveMatches,
  MINUTE,
  playMatch,
  runTournament,
  startNow,
  START_NOW_MINUTES,
  statusMessage,
  TICK_MS,
  weeklyChannel,
} from './tournament_helpers';

const N = 50;
let world: World;
afterEach(async () => world?.dispose());

const queueOf = (name: string): any => world.bot!.getGamemodes()[0].getQueueByChannelId(world.channel(name).id);
/** Everybody presses the same thing in the same instant; everybody has to be answered. */
async function all(acts: Array<() => Promise<InteractionResult>>): Promise<InteractionResult[]> {
  const { results } = await together(world, acts, 600_000);
  expect(bad(results)).toEqual([]);
  return results;
}

describe('one match per player', () => {
  it('60 players in both queues at once, every channel takes 5 seconds: nobody is in two matches', async () => {
    world = await World.start();
    const players = crowd(world, 60);
    const names = ['duel-1v1', 'duel-2v2'];
    slow(world, 20);
    slowDiscord(world, 5000, /^channels\.create$/);
    // What everybody is in at any moment, not only at the end.
    const doubles = new Set<string>();
    const look = setInterval(() => {
      const open = world.matches().filter(({ state }) => !['completed', 'cancelled'].includes(state));
      const ids = open.flatMap((match) => match.players as string[]);
      for (const id of ids) if (ids.indexOf(id) !== ids.lastIndexOf(id)) doubles.add(id);
    }, 100);
    const { results } = await together(
      world,
      players.flatMap((player, i) =>
        [0, 1].map((k) => () => player.tryClickIn(world.channel(names[(i + k) % 2]), 'Join Queue')),
      ),
      600_000,
    );
    await world.advance(MINUTE);
    clearInterval(look);
    expect(bad(results)).toEqual([]);
    expect([...doubles]).toEqual([]);
    const inMatches = world.matches().flatMap((match) => match.players as string[]);
    expect(new Set(inMatches).size).toBe(inMatches.length);
    // Nobody is left over who could play, and nobody who plays still waits in a queue.
    const waiting = players.filter((player) => !inMatches.includes(player.id));
    expect(waiting.length).toBeLessThan(2);
    for (const id of inMatches) expect(world.playerDoc(world.playerById(id))?.currentQueues ?? []).toEqual([]);
  });

  it('a match that hangs in one queue: the other queue takes joins and leaves and makes its match', async () => {
    world = await World.start();
    const [a, b, ...others] = crowd(world, 7);
    let hung = false;
    // Only the first channel hangs.
    const release = hang(world, 'channels.create', () => !hung && (hung = true));
    const first = world.channel('duel-1v1');
    const other = world.channel('duel-2v2');
    await joinQueue(first, [a]);
    const completing = b.tryClickIn(first, 'Join Queue');
    await world.settle();
    expect(hung).toBe(true);
    const from = Date.now();
    await joinQueue(other, others.slice(0, 1));
    expect((await others[0].clickIn(other, 'Leave Queue')).acknowledged).toBe(true);
    await joinQueue(other, others.slice(1, 5));
    await world.settle();
    expect(Date.now() - from).toBeLessThan(5000);
    expect(world.matches().filter(({ queueId }) => queueId === 'duel_2v2')).toHaveLength(1);
    // The two of the match that hangs are taken: no other queue gets them.
    expect((await a.clickIn(other, 'Join Queue')).content).toBe('You are already in a match!');
    release();
    await world.drive(completing);
    await world.advance(1000);
    const ids = world.matches().flatMap((match) => match.players as string[]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(6);
  });
});

describe('slash commands', () => {
  // Every command there is, so that a new one is covered: options are filled in by their kind.
  it('are all acknowledged at once while the database hangs', async () => {
    world = await World.start();
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    const admin = world.admin();
    const [user] = crowd(world, 1);
    // As they are deployed.
    const definitions = world.discord.commands as any[];
    expect(definitions.length).toBeGreaterThan(15);
    const values = (options: any[] = []): Record<string, unknown> =>
      Object.fromEntries(
        options
          .filter(({ required }) => required)
          .map(({ name, type, choices, min_value }) => [
            name,
            type === 6 ? user.id : (choices?.[0]?.value ?? (type === 3 ? 'e1' : type === 5 ? true : (min_value ?? 1))),
          ]),
      );
    const calls = definitions.flatMap((definition) => {
      const subcommands = (definition.options ?? []).filter(({ type }: any) => type === 1);
      return subcommands.length > 0
        ? subcommands.map((sub: any) => [definition.name, { subcommand: sub.name, ...values(sub.options) }])
        : [[definition.name, values(definition.options)]];
    });
    slow(world, 5000);
    for (const [name, options] of calls) {
      const where = /^tournament/.test(name) ? weeklyChannel(world) : world.channel('duel-2v2');
      const pending = admin.trySlash(name, { in: where, options } as never);
      await world.advance(100);
      const call = `/${name} ${JSON.stringify(options)}`;
      const { results } = await together(world, [() => pending]);
      expect([call, results[0].acknowledged, results[0].thinking]).toEqual([call, true, false]);
    }
  });
});

describe('disable and enable', () => {
  it('nobody is left in a queue that is switched off and on while 50 players join', async () => {
    world = await World.start();
    const queue = world.channel('duel-2v2');
    const players = crowd(world, N);
    slow(world, 30);
    const { results } = await together(world, [
      ...players.slice(0, 25).map((p) => () => p.tryClickIn(queue, 'Join Queue')),
      () => world.admin().trySlash('queue_disable', { in: queue }),
      ...players.slice(25).map((p) => () => p.tryClickIn(queue, 'Join Queue', { force: true })),
    ]);
    await world.advance(5000);
    expect(bad(results)).toEqual([]);
    const inMatches = world.matches().flatMap((match) => match.players as string[]);
    for (const player of players)
      if (!inMatches.includes(player.id)) expect(world.playerDoc(player)?.currentQueues ?? []).toEqual([]);
  });

  it('enable() makes the match that the players in the queue are enough for', async () => {
    world = await World.start();
    const queue = queueOf('duel-1v1');
    const [a, b] = crowd(world, 2);
    for (const { id, name } of [a, b]) {
      await queue.playerService.getOrCreatePlayer(id, name);
      await queue.playerService.addPlayerToQueue(id, 'duel_1v1');
    }
    queue.disabled = true;
    await world.drive(queue.enable());
    await world.advance(1000);
    expect(world.matches()).toHaveLength(1);
  });
});

describe('a click counts from when it was made', () => {
  it('Enrol just before the sign-up closes at the start', async () => {
    world = await World.start();
    const players = crowd(world, 12);
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players.slice(0, 4));
    await startNow(world);
    await checkIn(world, players.slice(0, 4));
    await world.advance(activeTournament(world).meta.startAt - Date.now() - 1000);
    slow(world, 300, /updateMeta|load/);
    const late = players.slice(4);
    await all(late.map((p) => () => p.click(statusMessage(world), 'Enrol')));
    // In the order of the clicks, and all of them before the tournament began.
    expect(Object.keys(lastTournament(world).meta.enrolments)).toEqual(players.map(({ id }) => id));
  });

  it('Ready Up! in the last second, with an answer of the database that takes longer than that', async () => {
    world = await World.start();
    const match = await findMatch(world, 'duel-2v2', ['a', 'b', 'c', 'd']);
    await world.advance(3 * MINUTE - 1500);
    slow(world, 900, /^Match\./);
    await all(match.players.map((p) => () => p.clickIn(match.channel, 'Ready Up!')));
    await world.advance(10_000);
    expect(match.doc().state).toBe('in_progress');
  });

  it('a map vote in the last second counts', async () => {
    world = await World.start({ gamemodes: mapSelectionGamemodes() });
    const match = await startMatch(world, 'duel-1v1', ['a', 'b']);
    await world.advance(45_000 - MESSAGE_UPDATE_MS - 1500);
    slow(world, 900, /^Match\./);
    await all(match.players.map((p) => () => p.clickIn(match.channel, VOTE_POOL[2])));
    await world.advance(10_000);
    expect(match.doc().map).toBe(VOTE_POOL[2]);
  });
});

describe('a message that is gone comes back, once', () => {
  const alive = (name: string | RegExp) => world.channel(name).history.filter((message) => !message.deleted);

  it('of a queue', async () => {
    world = await World.start();
    const queue = world.channel('duel-2v2');
    const [first] = alive('duel-2v2');
    world.discord.deleteMessageManually(first, { missed: true });
    const players = crowd(world, 3);
    const service = queueOf('duel-2v2');
    for (const { id, name } of players) {
      await service.playerService.getOrCreatePlayer(id, name);
      await service.playerService.addPlayerToQueue(id, 'duel_2v2');
    }
    for (let i = 0; i < 5; i++) await world.drive(service.updateQueueMessage());
    await world.advance(5 * MINUTE);
    expect(alive('duel-2v2').length).toBe(1);
    expect(alive('duel-2v2')[0].field('Players in Queue')).toBe('3/4');
    expect((await players[0].clickIn(queue, 'Leave Queue')).acknowledged).toBe(true);
  });

  it('of a match: the players can still ready up and vote', async () => {
    world = await World.start();
    const match = await findMatch(world, 'duel-1v1', ['a', 'b']);
    const withButtons = () => match.channel.history.filter((message) => !message.deleted && message.buttons.length > 0);
    const [message] = withButtons();
    await match.players[0].clickIn(match.channel, 'Ready Up!');
    world.discord.deleteMessageManually(message, { missed: true });
    await match.players[1].click(message, 'Ready Up!', { force: true }).catch(() => undefined);
    await world.advance(MINUTE);
    expect(withButtons().length).toBe(1);
    expect(
      withButtons()[0]
        .buttons.map(({ label }) => label)
        .join(),
    ).toMatch(/Red Wins/);
  });

  it('of the leaderboard', async () => {
    world = await World.start();
    const [board] = alive(/leaderboard/);
    world.discord.deleteMessageManually(board, { missed: true });
    const match = await startMatch(world, 'duel-1v1', ['a', 'b']);
    for (const p of match.players) await p.tryClickIn(match.channel, 'Red Wins');
    await world.advance(5 * MINUTE);
    expect(alive(/leaderboard/).length).toBe(1);
    expect(alive(/leaderboard/)[0].text).toContain(match.red[0].mention);
  });
});

describe('the tournament while Discord hangs', () => {
  const start = async (players: ScriptedPlayer[]) => {
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
  };

  it('clicks are answered, the matches are there once Discord answers again, each once', async () => {
    world = await World.start();
    const players = crowd(world, 8);
    await start(players);
    const gate = world.discord.pause('channels.create');
    await world.advance(START_NOW_MINUTES * MINUTE + GRACE_MS + TICK_MS);
    const from = Date.now();
    await all(players.map((p) => () => p.tryClick(statusMessage(world), '🔄 Refresh')));
    expect(Date.now() - from).toBeLessThan(30_000);
    await world.advance(3 * MINUTE);
    gate.release();
    // The attempts that failed meanwhile have made the next one wait, two minutes by now.
    await world.advance(3 * MINUTE);
    const live = liveMatches(world);
    expect(live.length).toBe(4);
    expect(new Set(live.flatMap((match) => match.players.map(({ id }) => id))).size).toBe(8);
    expect(world.textChannels(/-r1-m/).length).toBe(4);
  });

  it.each(['cancelled', 'stopped'])(
    'a match whose set-up succeeds after the tournament was %s ends at once',
    async (how) => {
      world = await World.start();
      const players = crowd(world, 4);
      await start(players);
      // The channels are there, the first message in them hangs.
      const release = hang(world, 'channel.send', ({ name }) => /-r1-m/.test(name));
      await world.advance(START_NOW_MINUTES * MINUTE + GRACE_MS + TICK_MS);
      expect(world.textChannels(/-r1-m/).length).toBe(2);
      const bridge = world.bot!.getTournamentBridge('duel')!;
      const before = players.map((player) => dmTexts(player).length);
      if (how === 'cancelled') {
        const asked = await world.drive(
          world.admin().trySlash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'test' } }),
        );
        if (asked.message?.buttons.length) await world.drive(world.admin().click(asked.message, /cancel/i));
        expect(lastTournament(world).record.status).toBe('cancelled');
        release();
        await world.advance(10_000);
      } else {
        const stopping = world.shutdownBot();
        await world.advance(1000);
        release();
        await stopping;
      }
      expect(players.map((player) => bridge.isInMatch(player.id))).toEqual([false, false, false, false]);
      // Nobody is sent to a match that is over.
      const told = players.flatMap((player, index) => dmTexts(player).slice(before[index]));
      expect(told.filter((text) => text.includes('Your match'))).toEqual([]);
    },
  );

  it('a match that is ready only after the tournament was cancelled is closed again', async () => {
    world = await World.start();
    const players = crowd(world, 4);
    await start(players);
    const release = hang(world, 'channels.create', ({ name }) => /-r1-m/.test(name));
    await world.advance(START_NOW_MINUTES * MINUTE + GRACE_MS + TICK_MS);
    expect(world.textChannels(/-r1-m/).length).toBe(0);
    const asked = await world.drive(
      world.admin().trySlash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'test' } }),
    );
    if (asked.message?.buttons.length) await world.drive(world.admin().click(asked.message, /cancel/i));
    expect(lastTournament(world).record.status).toBe('cancelled');
    await world.advance(MINUTE);
    const made = () => world.discord.calls.filter((call) => call === 'channels.create').length;
    const before = made();
    release();
    // Discord makes the channel after all, and the bot takes it away again.
    await world.advance(5 * MINUTE);
    expect(made()).toBeGreaterThan(before);
    expect(world.textChannels(/-r1-m/).length).toBe(0);
    for (const player of players) expect(world.bot!.getTournamentBridge('duel')!.isInMatch(player.id)).toBe(false);
  });
});

describe('50 clicks in the same instant, every storage call takes 30 ms', () => {
  it('Leave Queue, LFG', async () => {
    world = await World.start({
      gamemodes: TEST_GAMEMODES.map((mode) => ({
        ...mode,
        queues: mode.queues.map((queue) => ({ ...queue, playerCount: 60 })),
      })),
    });
    const queue = world.channel('duel-2v2');
    const players = crowd(world, N);
    slow(world, 30);
    await all(players.map((p) => () => p.clickIn(queue, 'Join Queue')));
    expect(players.every((p) => world.playerDoc(p)?.currentQueues.length === 1)).toBe(true);
    await all(players.map((p) => () => p.clickIn(queue, /ping_role_add/)));
    expect(players.every((p) => p.hasRole('duel-lfg'))).toBe(true);
    await all(players.map((p) => () => p.clickIn(queue, 'Leave Queue')));
    expect(players.every((p) => world.playerDoc(p)?.currentQueues.length === 0)).toBe(true);
    await world.advance(5000);
    expect(queue.history[queue.history.length - 1].field('Players in Queue')).toBe('0/60');
  });

  it('a match of 50: Ready Up!, map vote, result', async () => {
    const [mode] = mapSelectionGamemodes();
    world = await World.start({
      gamemodes: [{ ...mode, queues: [{ ...mode.queues[0], playerCount: N }, mode.queues[1]] }],
    });
    const names = Array.from({ length: N }, (_, i) => `p${i + 1}`);
    const match = await findMatch(world, 'duel-1v1', names);
    slow(world, 30);
    await all(match.players.map((p) => () => p.clickIn(match.channel, 'Ready Up!')));
    await world.advance(MESSAGE_UPDATE_MS);
    const votes = await together(
      world,
      match.players.map((p) => () => p.tryClickIn(match.channel, VOTE_POOL[1])),
    );
    // The vote may be over before the last ones: those are told so.
    expect(bad(votes.results)).toEqual([]);
    await world.advance(MINUTE);
    expect(match.doc()).toMatchObject({ state: 'in_progress', map: VOTE_POOL[1] });
    const won = await together(
      world,
      match.players.map((p) => () => p.tryClickIn(match.channel, 'Blue Wins')),
    );
    expect(bad(won.results)).toEqual([]);
    await world.advance(20_000);
    expect(world.results()).toHaveLength(1);
  });

  it('leaderboard', async () => {
    world = await World.start();
    const match = await startMatch(world, 'duel-1v1', ['a', 'b']);
    for (const p of match.players) await p.tryClickIn(match.channel, 'Red Wins');
    await world.advance(15_000);
    const fast = slow(world, 30);
    const board = world.channel(/leaderboard/);
    const players = [...match.players, ...crowd(world, N - 2)];
    for (const button of [/show_rank/, /show_tierlist/]) {
      await all(players.map((p) => () => p.tryClickIn(board, button)));
    }
    // One and the same player: one chart at a time.
    const charts = await all(Array.from({ length: N }, () => () => match.red[0].tryClickIn(board, /show_history/)));
    expect(charts.filter(({ text }) => text === 'Your history is on its way already.').length).toBe(N - 1);
    fast();
    expect((await match.red[0].tryClickIn(board, /show_history/)).text).not.toContain('already');
  });

  it('Team, Enter the score, the console of the council, and buttons of nobody', async () => {
    world = await World.start();
    const players = crowd(world, N);
    await runTournament(world, players.slice(0, 8), { options: { team_size: 1 } });
    const member = appoint(world, 'council');
    const [match] = liveMatches(world);
    await playMatch(world, match, 'red');
    slow(world, 30);
    const [one, two] = match.players;
    const forms = await all([one, two].map((p) => () => p.clickIn(match.channel, 'Enter the score')));
    const scores = await all(
      Array.from({ length: N }, (_, i) => () => (i % 2 ? two : one).trySubmit(forms[i % 2], { a: '10', b: '7' })),
    );
    expect(scores.some(({ content }) => content.startsWith('Thanks'))).toBe(true);
    expect(lastTournament(world).events.filter(({ type }) => type === 'scoreEntered')).toHaveLength(1);
    const [first] = consoleOf(world).buttons;
    await all(Array.from({ length: N }, () => () => member.sendClick(consoleOf(world), first.customId)));
    const dead = await all(players.map((p) => () => p.sendClick(statusMessage(world), 'nobody_knows_this')));
    expect(dead.every(isDead)).toBe(true);
  });

  it('Enrol: first come, first served', async () => {
    world = await World.start();
    const players = crowd(world, N);
    await createTournament(world, { name: 'Test Cup', team_size: 2 });
    slow(world, 30);
    await all(players.map((p) => () => p.click(statusMessage(world), 'Enrol')));
    expect(Object.keys(activeTournament(world).meta.enrolments)).toEqual(players.map(({ id }) => id));
  });
});

it('the reason of an administrator reaches the players, and the administrator hears who it did not reach', async () => {
  world = await World.start();
  const match = await startMatch(world, 'duel-1v1', ['a', 'b']);
  world.discord.refuse('user.send', () => true);
  const reply = await world
    .admin()
    .slash('match_cancel', { in: world.channel('duel-1v1'), options: { match: match.id, reason: 'server down' } });
  const reached = match.players.filter((p) => dmTexts(p).some((text) => text.includes('server down'))).length;
  expect(reply.text).toMatch(reached === 2 ? /got the reason by DM/ : new RegExp(`${reached} of 2 players`));
});
