import { EmulatedTextChannel, ScriptedPlayer, World } from '../emulator';
import { DEFAULT_GAMEMODE_CONFIGS } from '../../src/bot';
import { GamemodeConfig } from '../../src/types';
import { CLOSE_DELAY_MS, MESSAGE_UPDATE_MS, fields, joinQueue, staleClick, startMatch, vote } from './helpers';

describe('queue', () => {
  let world: World;
  let queue: EmulatedTextChannel;
  let alice: ScriptedPlayer;
  let bob: ScriptedPlayer;

  /** What the queue message shows once pending updates are through. */
  async function fillState(channel: EmulatedTextChannel = queue): Promise<string> {
    await world.advance(MESSAGE_UPDATE_MS);
    return fields(channel.history[0])['Players in Queue'];
  }

  beforeEach(async () => {
    world = await World.start();
    queue = world.channel('duel-2v2');
    [alice, bob] = world.players('alice', 'bob');
  });

  afterEach(() => world.dispose());

  describe('joining and leaving', () => {
    it('confirms a join privately, stores the player and shows them in the queue message', async () => {
      const reply = await alice.clickIn(queue, 'Join Queue');

      expect(reply.content).toBe('You joined the Duel 2v2 queue!');
      expect(reply.ephemeral).toBe(true);
      expect(queue.history).toHaveLength(1);
      expect(world.playerDoc(alice)).toMatchObject({
        discordId: alice.id,
        username: 'alice',
        currentQueues: ['duel_2v2'],
        currentMatch: null,
      });
      expect(await fillState()).toBe('1/4');
    });

    it('updates the queue message a moment later, not immediately', async () => {
      await alice.clickIn(queue, 'Join Queue');

      expect(fields(queue.history[0])['Players in Queue']).toBe('0/4');
      await world.advance(MESSAGE_UPDATE_MS);
      expect(fields(queue.history[0])['Players in Queue']).toBe('1/4');
    });

    it('counts every player who joined', async () => {
      await joinQueue(queue, [alice, bob, world.player('carol')]);

      expect(await fillState()).toBe('3/4');
      expect(world.matches()).toEqual([]);
    });

    it('lets a player leave', async () => {
      await joinQueue(queue, [alice, bob]);

      const reply = await alice.clickIn(queue, 'Leave Queue');

      expect(reply.content).toBe('You left the Duel 2v2 queue!');
      expect(reply.ephemeral).toBe(true);
      expect(world.playerDoc(alice)?.currentQueues).toEqual([]);
      expect(await fillState()).toBe('1/4');
    });

    it('refuses to leave a queue the player is not in', async () => {
      const reply = await alice.clickIn(queue, 'Leave Queue');

      expect(reply.content).toBe('You are not in this queue!');
      expect(world.playerDoc(alice)).toBeUndefined();
    });

    it('refuses a second join of the same queue', async () => {
      await alice.clickIn(queue, 'Join Queue');

      const reply = await alice.clickIn(queue, 'Join Queue');

      expect(reply.content).toBe('You are already in this queue!');
      expect(world.playerDoc(alice)?.currentQueues).toEqual(['duel_2v2']);
      expect(await fillState()).toBe('1/4');
    });

    it('lets a player rejoin after leaving', async () => {
      await alice.clickIn(queue, 'Join Queue');
      await alice.clickIn(queue, 'Leave Queue');

      const reply = await alice.clickIn(queue, 'Join Queue');

      expect(reply.content).toBe('You joined the Duel 2v2 queue!');
      expect(await fillState()).toBe('1/4');
    });

    it('picks up a changed username on the next click', async () => {
      await alice.clickIn(queue, 'Join Queue');
      alice.user.username = 'alice-renamed';

      await alice.clickIn(queue, 'Leave Queue');
      expect(world.playerDoc(alice)?.username).toBe('alice');

      await alice.clickIn(queue, 'Join Queue');
      expect(world.playerDoc(alice)?.username).toBe('alice-renamed');
    });

    it('has no refresh button on the queue message', () => {
      // queue.ts still has a handler for refresh_queue_<id>, but the button is commented out of the row.
      expect(queue.history[0].findButton(/refresh/i)).toBeUndefined();
    });
  });

  describe('several queues', () => {
    let duel: EmulatedTextChannel;

    beforeEach(() => {
      duel = world.channel('duel-1v1');
    });

    it('lets a player wait in two queues at once', async () => {
      await alice.clickIn(queue, 'Join Queue');
      const reply = await alice.clickIn(duel, 'Join Queue');

      expect(reply.content).toBe('You joined the Duel 1v1 queue!');
      expect(world.playerDoc(alice)?.currentQueues).toEqual(['duel_2v2', 'duel_1v1']);
      expect(await fillState(queue)).toBe('1/4');
      expect(await fillState(duel)).toBe('1/2');
    });

    it('takes a player out of every other queue when one of them finds a match', async () => {
      await alice.clickIn(queue, 'Join Queue');
      await alice.clickIn(duel, 'Join Queue');
      await bob.clickIn(queue, 'Join Queue');

      await bob.clickIn(duel, 'Join Queue');

      expect(world.matches()).toHaveLength(1);
      expect(world.matches()[0]).toMatchObject({ queueId: 'duel_1v1', state: 'ready_up' });
      expect(world.playerDoc(alice)).toMatchObject({ currentQueues: [], currentMatch: world.matches()[0].matchId });
      expect(await fillState(duel)).toBe('0/2');
      expect(await fillState(queue)).toBe('0/4');
    });

    it('refuses to join a queue while the player is in a match', async () => {
      await joinQueue(duel, [alice, bob]);

      const reply = await alice.clickIn(queue, 'Join Queue');

      expect(reply.content).toBe('You are already in a match!');
      expect(await fillState(queue)).toBe('0/4');
    });

    it('keeps the queues of different players apart', async () => {
      await alice.clickIn(queue, 'Join Queue');
      await bob.clickIn(duel, 'Join Queue');

      expect(await fillState(queue)).toBe('1/4');
      expect(await fillState(duel)).toBe('1/2');
      expect(world.matches()).toEqual([]);
    });
  });

  describe('LFG ping role', () => {
    it('gives the role with "Enable LFG" and takes it away with "Disable LFG"', async () => {
      expect(alice.hasRole('duel-lfg')).toBe(false);

      const enabled = await alice.clickIn(queue, 'Enable LFG');
      expect(enabled.content).toBe('🚀 Notifications Enabled!');
      expect(enabled.ephemeral).toBe(true);
      expect(alice.hasRole('duel-lfg')).toBe(true);
      expect(bob.hasRole('duel-lfg')).toBe(false);

      const disabled = await alice.clickIn(queue, 'Disable LFG');
      expect(disabled.content).toBe('👀 Notifications Disabled!');
      expect(alice.hasRole('duel-lfg')).toBe(false);
    });

    it('says so when there is nothing to change', async () => {
      expect((await alice.clickIn(queue, 'Disable LFG')).content).toBe("You don't have LFG notifications enabled!");

      await alice.clickIn(queue, 'Enable LFG');
      expect((await alice.clickIn(queue, 'Enable LFG')).content).toBe('You already have LFG notifications enabled!');
    });

    it('works from every queue of the gamemode and does not touch the queue', async () => {
      await alice.clickIn(world.channel('duel-1v1'), 'Enable LFG');

      expect(alice.hasRole('duel-lfg')).toBe(true);
      expect(world.playerDoc(alice)).toBeUndefined();
      expect((await alice.clickIn(queue, 'Disable LFG')).content).toBe('👀 Notifications Disabled!');
    });

    it('reports an error when the role cannot be assigned', async () => {
      world.discord.failNext('member.roles.add');

      const reply = await alice.clickIn(queue, 'Enable LFG');

      expect(reply.content).toBe('An error occurred while adding the LFG role.');
      expect(alice.hasRole('duel-lfg')).toBe(false);
    });

    it('says "Role not found!" when the role was deleted', async () => {
      const role = world.discord.guild.roles.cache.find((candidate) => candidate.name === 'duel-lfg')!;
      world.discord.guild.roles.cache.delete(role.id);

      expect((await alice.clickIn(queue, 'Enable LFG')).content).toBe('Role not found!');
    });
  });

  describe('when things go wrong', () => {
    it('reports a failed join and leaves the player out of the queue', async () => {
      world.db.failNext('Player.save');

      const reply = await alice.tryClickIn(queue, 'Join Queue');

      // The click was deferred before the database was touched; the catch block fills in the error text.
      expect(reply.errors).toEqual([]);
      expect(reply.content).toBe('An error occurred while joining the queue.');
      expect(await fillState()).toBe('0/4');
    });

    it('fails every click while the bot is down', async () => {
      await world.killBot();

      const reply = await alice.tryClickIn(queue, 'Join Queue');

      expect(reply.delivered).toBe(false);
      expect(reply.acknowledged).toBe(false);
    });

    // The click is deferred before any database work and before the queue's mutex, so neither a slow database nor a
    // match being set up for the previous click can make it miss Discord's 3 second window.
    it('acknowledges a join in time even when the database is slow', async () => {
      const gate = world.db.pause('Player.findOne');
      const click = alice.tryClickIn(queue, 'Join Queue');
      await gate.reached;
      await world.advance(4000);
      gate.release();
      const reply = await click;

      expect(reply.errors).toEqual([]);
      expect(reply.acknowledged).toBe(true);
      expect(reply.ephemeral).toBe(true);
      expect(reply.content).toBe('You joined the Duel 2v2 queue!');
      expect(world.playerDoc(alice)?.currentQueues).toEqual(['duel_2v2']);
    });

    // While a match is being set up (channel creation holds the queue's mutex), every other click on the same queue
    // waits for it - but is acknowledged first.
    it('acknowledges clicks in time while a match is being set up', async () => {
      const duel = world.channel('duel-1v1');
      await alice.clickIn(duel, 'Join Queue');
      const gate = world.discord.pause('channels.create');
      const matchFound = bob.tryClickIn(duel, 'Join Queue');
      await gate.reached;

      const click = world.player('carol').tryClickIn(duel, 'Join Queue');
      await world.advance(4000);
      gate.release();
      await matchFound;
      const reply = await click;

      expect(reply.errors).toEqual([]);
      expect(reply.acknowledged).toBe(true);
      expect(reply.ephemeral).toBe(true);
      expect(reply.content).toBe('You joined the Duel 1v1 queue!');
      expect((await matchFound).content).toBe('You joined the Duel 1v1 queue!');
    });

    it('tells the player when the join fails after the click was acknowledged late', async () => {
      const gate = world.db.pause('Player.findOne');
      world.db.failNext('Player.save');
      const click = alice.tryClickIn(queue, 'Join Queue');
      await gate.reached;
      await world.advance(4000);
      gate.release();
      const reply = await click;

      expect(reply.errors).toEqual([]);
      expect(reply.content).toBe('An error occurred while joining the queue.');
      expect(reply.ephemeral).toBe(true);
    });

    it.each([
      ['Leave Queue', 'You are not in this queue!'],
      ['Enable LFG', '🚀 Notifications Enabled!'],
      ['Disable LFG', "You don't have LFG notifications enabled!"],
    ])('acknowledges "%s" in time while a match is being set up', async (button, answer) => {
      const duel = world.channel('duel-1v1');
      await alice.clickIn(duel, 'Join Queue');
      const gate = world.discord.pause('channels.create');
      const matchFound = bob.tryClickIn(duel, 'Join Queue');
      await gate.reached;

      const click = world.player('carol').tryClickIn(duel, button);
      await world.advance(4000);
      gate.release();
      await matchFound;
      const reply = await click;

      expect(reply.errors).toEqual([]);
      expect(reply.content).toBe(answer);
      expect(reply.ephemeral).toBe(true);
    });

    it('does not let a click that cannot be answered any more reject the listener', async () => {
      world.discord.failNext('interaction.deferReply');

      const reply = await alice.tryClickIn(queue, 'Join Queue');

      // Like the match buttons: without an acknowledgement nothing is done, so the player is not added silently.
      expect(reply.errors).toEqual([]);
      expect(reply.acknowledged).toBe(false);
      expect(world.playerDoc(alice)).toBeUndefined();
    });
  });
});

/**
 * Normally a match is made the moment the queue is full, so nobody is left over. More players than a match needs
 * only wait when making a match failed (here: the database, when the map is picked); then the order matters.
 */
describe('first come, first served', () => {
  let world: World;

  afterEach(() => world.dispose());

  const queuesOf = (player: ScriptedPlayer) => world.playerDoc(player)?.currentQueues;

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('matches the players who joined first (random seed %i)', async (seed) => {
    world = await World.start({ seed });
    const duel = world.channel('duel-1v1');
    const [first, second, third] = world.players('first', 'second', 'third');
    await first.clickIn(duel, 'Join Queue');
    world.db.failNext('MatchResult.aggregate');
    await second.clickIn(duel, 'Join Queue');
    expect(world.matches()).toEqual([]);

    await third.clickIn(duel, 'Join Queue');

    expect(world.matches()).toHaveLength(1);
    expect([...world.matches()[0].players].sort()).toEqual([first.id, second.id].sort());
    expect(queuesOf(third)).toEqual(['duel_1v1']);
    expect(world.playerDoc(third)?.currentMatch).toBeNull();
  });

  it('is not disturbed by other players leaving and rejoining: who rejoins goes to the end', async () => {
    world = await World.start();
    const queue = world.channel('duel-2v2');
    const [a, b, c, d, e, f] = world.players('a', 'b', 'c', 'd', 'e', 'f');
    await joinQueue(queue, [a, b, c]);
    // Three times the queue is full and no match can be made.
    for (let i = 0; i < 3; i++) world.db.failNext('MatchResult.aggregate');
    await joinQueue(queue, [d, e]);
    await b.clickIn(queue, 'Leave Queue');
    await b.clickIn(queue, 'Join Queue');
    expect(world.matches()).toEqual([]);

    await f.clickIn(queue, 'Join Queue');

    // Waiting, in order: a, c, d, e, b, f.
    expect(world.matches()).toHaveLength(1);
    expect([...world.matches()[0].players].sort()).toEqual([a.id, c.id, d.id, e.id].sort());
    expect(queuesOf(b)).toEqual(['duel_2v2']);
    expect(queuesOf(f)).toEqual(['duel_2v2']);
  });

  it('goes by the time of joining each queue for a player who waits in two', async () => {
    world = await World.start();
    const duel = world.channel('duel-1v1');
    const queue = world.channel('duel-2v2');
    const [a, b, c] = world.players('a', 'b', 'c');
    // b is first in the 1v1 queue although a was there first in the 2v2 queue.
    await a.clickIn(queue, 'Join Queue');
    await b.clickIn(duel, 'Join Queue');
    world.db.failNext('MatchResult.aggregate');
    await a.clickIn(duel, 'Join Queue');
    world.db.failNext('MatchResult.aggregate');
    await a.clickIn(duel, 'Leave Queue');
    await c.clickIn(duel, 'Join Queue');
    world.db.failNext('MatchResult.aggregate');
    await a.clickIn(duel, 'Join Queue');

    await world.player('d').clickIn(queue, 'Join Queue'); // changes nothing in the 1v1 queue
    await world.player('e').clickIn(duel, 'Join Queue');

    // 1v1 queue, in order: b, c, a, e.
    expect(world.matches()).toHaveLength(1);
    expect([...world.matches()[0].players].sort()).toEqual([b.id, c.id].sort());
    expect(queuesOf(a)).toEqual(['duel_2v2', 'duel_1v1']);
  });

  it('puts the players who auto-join after a match behind those who were already waiting', async () => {
    world = await World.start();
    const queue = world.channel('duel-2v2');
    const played = await startMatch(world, 'duel-2v2', ['p1', 'p2', 'p3', 'p4']);
    await vote(played, played.players.slice(0, 3), 'Red Wins');
    await world.advance(MESSAGE_UPDATE_MS);
    for (const player of played.players) await player.clickIn(played.channel, 'Auto-join');
    const [w1, w2] = world.players('w1', 'w2');
    await joinQueue(queue, [w1, w2]);

    await world.advance(CLOSE_DELAY_MS);

    // The two who were waiting play with the first two of the four who come back; the other two wait.
    const next = world.matches().find((match) => match.matchId !== played.id)!;
    expect(next.players).toEqual(expect.arrayContaining([w1.id, w2.id]));
    const back = played.players.filter((player) => queuesOf(player)?.includes('duel_2v2'));
    expect(back).toHaveLength(2);
    expect(world.matches()).toHaveLength(2);
  });

  it('starts every queue empty after a restart: the order begins anew', async () => {
    world = await World.start();
    const duel = world.channel('duel-1v1');
    const [a, b, c] = world.players('a', 'b', 'c');
    await a.clickIn(duel, 'Join Queue');

    await world.restartBot();
    await world.advance(MESSAGE_UPDATE_MS);
    await b.clickIn(world.channel('duel-1v1'), 'Join Queue');
    world.db.failNext('MatchResult.aggregate');
    await c.clickIn(world.channel('duel-1v1'), 'Join Queue');
    await a.clickIn(world.channel('duel-1v1'), 'Join Queue');

    expect([...world.matches()[0].players].sort()).toEqual([b.id, c.id].sort());
    expect(queuesOf(a)).toEqual(['duel_1v1']);
  });
});

describe('queue of a gamemode whose ping role is not "<id>-lfg"', () => {
  let world: World;

  afterEach(() => world.dispose());

  const arena = (pingRole: string | null): GamemodeConfig[] => [
    {
      id: 'arena',
      pingRole,
      displayName: 'Arena',
      queues: [
        {
          id: 'arena_1v1',
          displayName: 'Arena 1v1',
          mapPool: ['m'],
          playerCount: 2,
          matchmakingAlgorithm: 'random teams',
        },
      ],
    },
  ];

  it('assigns the configured ping role', async () => {
    world = await World.start({ gamemodes: arena('arena-pings') });
    const alice = world.player('alice');

    const reply = await alice.clickIn(world.channel('arena-1v1'), 'Enable LFG');

    expect(reply.content).toBe('🚀 Notifications Enabled!');
    expect(alice.hasRole('arena-pings')).toBe(true);
    expect(alice.hasRole('arena-lfg')).toBe(false);
    expect((await alice.clickIn(world.channel('arena-1v1'), 'Disable LFG')).content).toBe('👀 Notifications Disabled!');
    expect(alice.hasRole('arena-pings')).toBe(false);
  });

  it('keeps the name "<id>-lfg" for the LFG channel and creates no role of that name', async () => {
    world = await World.start({ gamemodes: arena('arena-pings') });

    expect(world.channel('arena-lfg', 'Arena')).toBeDefined();
    expect(world.discord.guild.roles.cache.some((role) => role.name === 'arena-lfg')).toBe(false);
  });

  it('shows no LFG buttons when the gamemode has no ping role', async () => {
    world = await World.start({ gamemodes: arena(null) });
    const queue = world.channel('arena-1v1');
    const alice = world.player('alice');

    expect(queue.history[0].buttons.map((button) => button.label)).toEqual(['Join Queue', 'Leave Queue']);
    // The row is rebuilt on every update of the message.
    await alice.clickIn(queue, 'Join Queue');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(queue.history[0].buttons.map((button) => button.label)).toEqual(['Join Queue', 'Leave Queue']);
    // A crafted click on the button that is not there is answered, and gives no role.
    const rolesBefore = alice.member!.roles.cache.map((role) => role.name);
    const reply = await staleClick(world, alice, queue.history[0], 'ping_role_add_arena_1v1');
    expect(reply.content).toBe('No role defined');
    expect(alice.member!.roles.cache.map((role) => role.name)).toEqual(rolesBefore);
    expect(world.discord.guild.roles.cache.some((role) => role.name === 'arena-lfg')).toBe(false);
  });

  it('does not change production: every default gamemode has the ping role "<id>-lfg"', () => {
    expect(DEFAULT_GAMEMODE_CONFIGS.map((gamemode) => gamemode.pingRole)).toEqual(
      DEFAULT_GAMEMODE_CONFIGS.map((gamemode) => `${gamemode.id}-lfg`),
    );
  });
});
