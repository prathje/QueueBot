/**
 * What the council decides about the things the players vote on (the time, teams, maps, the election): undone in any
 * order, after a crash, and when Discord refuses the post. And what somebody outside the council makes of it.
 */
import { ScriptedPlayer, World } from '../emulator';
import {
  appoint,
  auditPosts,
  comparable,
  confirmMenu,
  consoleOf,
  decide,
  dismiss,
  lastPost,
  openMenu,
  postWith,
  stateOf,
  undo,
} from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  dmTexts,
  enrol,
  lastTournament,
  MINUTE,
  passStart,
  playToEnd,
  queueBlockOf,
  service,
  startNow,
  statusMessage,
  storedTournaments,
  TICK_MS,
  weeklyChannel,
  withdraw,
} from './tournament_helpers';
import {
  pick,
  pickAll,
  POLL_CLOSE,
  advanceTo,
  pollConsole,
  pollOf,
  weeklyGamemodes,
  closePoll,
  startWithOneVote,
} from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;

afterEach(() => world.dispose());

/** Holds the lock of the service until the returned function is called, as a tick that waits for Discord does. */
function holdLock(): () => Promise<void> {
  let free!: () => void;
  const held = (service(world) as any).lock.runExclusive(() => new Promise<void>((resolve) => (free = resolve)));
  return async () => {
    free();
    await held;
  };
}

describe('closing the poll early', () => {
  const CLOSED = 'closed the weekly poll early';
  beforeEach(async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    players = world.players('ann', 'bob', 'cat', 'dan');
    judge = appoint(world, 'judge');
    deputy = appoint(world, 'deputy');
    await pickAll(world, players, 1);
  });

  it('can be undone on the message of the poll when Discord refused the post, also after a crash', async () => {
    const stop = world.discord.refuse('channel.send');
    await closePoll(world);
    stop();
    expect(auditPosts(world).filter((post) => post.content.includes(CLOSED))).toEqual([]);
    await world.restartBot({ kill: true });
    await world.advance(TICK_MS + MESSAGE_UPDATE_MS);
    expect((await deputy.click(pollConsole(world), 'Undo')).content).toMatch(/^Undone/);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE, decidesAt: POLL_CLOSE });
    expect(pollConsole(world).buttons.map((button) => button.label)).toEqual(['Who may vote', 'Log']);
  });

  it('undone, closed again: the old Undo button does not open the poll a second time', async () => {
    await closePoll(world);
    const old = postWith(world, CLOSED);
    const { customId } = old.button('Undo');
    await deputy.click(old, 'Undo');
    await world.advance(MESSAGE_UPDATE_MS);
    await closePoll(world);
    const { closesAt } = pollOf(world);
    expect((await deputy.sendClick(old, customId)).content).toMatch(/undone already/);
    expect(pollOf(world).closesAt).toBe(closesAt);
  });

  it('an administrator who is none any more while the click waits closes nothing', async () => {
    const admin = world.admin();
    const panel = await admin.slash('tournament_close_poll', { in: councilChannel(world) });
    const release = holdLock();
    const click = admin.tryClick(panel.message!, 'Close the poll now');
    await world.settle();
    admin.member!.roles.cache.clear();
    await release();
    expect((await click).content).toMatch(/Only an administrator/);
    expect(pollOf(world)).toMatchObject({ closesAt: POLL_CLOSE, actions: [] });
  });

  it('counts from the moment it is carried out, not from the click', async () => {
    const release = holdLock();
    const click = closePoll(world);
    await world.settle();
    await advanceTo(world, POLL_CLOSE + 1000);
    await release();
    expect((await click).content).not.toMatch(/^The poll is closed\. /);
    expect(pollOf(world).actions).toEqual([]);
  });

  it('players: no vote after the close, votes again after the undo, and no Undo of their own', async () => {
    const mallory = world.player('mallory');
    await closePoll(world);
    await world.advance(MESSAGE_UPDATE_MS);
    const { customId } = pollConsole(world).button('Undo');
    const before = JSON.stringify(pollOf(world));
    await mallory.sendClick(statusOfPoll(), customId);
    await mallory.sendClick(statusOfPoll(), customId.replace('p1', '__proto__'));
    expect(JSON.stringify(pollOf(world))).toBe(before);
    await deputy.click(pollConsole(world), 'Undo');
    await world.advance(MESSAGE_UPDATE_MS);
    await pick(world, mallory, 2);
    expect(Object.keys(pollOf(world).votes)).toContain(mallory.id);
  });
});
const statusOfPoll = () => weeklyChannel(world).history.find((message) => message.id === pollOf(world).messageId)!;

describe('teams, maps and the election', () => {
  const essence = () => {
    const { enrolments, premade, mapVote, election, startAt, phase } = activeTournament(world).meta;
    return {
      startAt,
      phase,
      teams: premade?.teams,
      maps: mapVote?.proposals,
      closed: election?.closed === true,
      barred: election?.barred ?? [],
      candidates: election?.candidates,
      list: Object.values(enrolments).map((e) => [
        e.playerId,
        e.status,
        e.seq,
        e.teamId ?? null,
        e.checkedInAt ?? null,
      ]),
    };
  };
  const signUp = async (teamSize: number): Promise<void> => {
    world = await startWithOneVote();
    players = world.players('ann', 'bob', 'cat', 'dan', 'eve', 'fay');
    judge = appoint(world, 'judge');
    deputy = appoint(world, 'deputy');
    await createTournament(world, { name: 'Test Cup', team_size: teamSize });
    await enrol(world, players);
    const [ann, bob, cat] = players;
    if (teamSize > 1) {
      const open = (who: ScriptedPlayer) => who.click(statusMessage(world), '👥 Team');
      await ann.submit(await ann.click((await open(ann)).message!, 'Make a team'), { name: 'Foxes' });
      await ann.selectUser((await open(ann)).message!, bob);
      await bob.click((await open(bob)).message!, 'Join Foxes');
    }
    await ann.select((await ann.click(statusMessage(world), '🗺️ Maps')).message!, 'ctf_one', { menu: /:mp/ });
    for (const who of [ann, cat])
      await who.click((await who.click(statusMessage(world), '🗳️ Council')).message!, 'Stand');
    await world.advance(MESSAGE_UPDATE_MS);
  };
  const DECISIONS: Array<[string, string[]]> = [
    ['Maps & election', ['Map ctf_one']],
    ['Maps & election', ['Close the election now']],
    ['Maps & election', ['ann']],
    ['Players & teams', ['Foxes']],
  ];

  it.each([
    ['oldest first', [0, 1, 2, 3, 4]],
    ['mixed', [2, 4, 0, 3, 1]],
    ['newest first', [4, 3, 2, 1, 0]],
  ])('five decisions, undone %s, leave everything as it was', async (_, order) => {
    await signUp(2);
    const before = essence();
    const posts = [];
    for (const [button, picks] of DECISIONS) {
      await decide(world, judge, button, picks);
      posts.push(lastPost(world));
    }
    await decide(world, judge, 'Players & teams', [players[1].id, 'remove']);
    posts.push(lastPost(world));
    expect(new Set(posts.map((post) => post.id)).size).toBe(5);
    expect(essence()).not.toEqual(before);
    for (const index of order) await undo(world, deputy, posts[index]);
    expect(essence()).toEqual(before);
    expect(world.logs.error).toEqual([]);
  });

  it('a decision whose post is refused, before the bot dies: it is posted after the restart, with its Undo', async () => {
    await signUp(1);
    const before = essence();
    const stop = world.discord.refuse('channel.send');
    const panel = await openMenu(world, judge, 'Maps & election', 'Map ctf_one');
    await confirmMenu(world, judge, panel);
    await world.restartBot({ kill: true });
    stop();
    await world.advance(5 * MINUTE);
    await undo(world, deputy, postWith(world, 'out of the vote'));
    expect(essence()).toEqual(before);
  });

  it('a seat that was taken is lost although Discord refuses at first and the bot dies, and given back likewise', async () => {
    await signUp(1);
    const [ann, bob, cat] = players;
    const vote = async (who: ScriptedPlayer, whom: ScriptedPlayer) =>
      who.select((await who.click(statusMessage(world), '🗳️ Council')).message!, whom.id);
    await vote(bob, ann);
    await vote(ann, cat);
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    const sees = () => ann.canSee(councilChannel(world));
    expect(sees()).toBe(true);
    let stop = world.discord.refuse('permissionOverwrites.delete');
    await decide(world, judge, 'Maps & election', ['ann']);
    await world.restartBot({ kill: true });
    stop();
    await world.advance(6 * MINUTE);
    expect(sees()).toBe(false);
    stop = world.discord.refuse('permissionOverwrites.edit');
    await undo(world, deputy, postWith(world, 'out of the council election'));
    await world.restartBot({ kill: true });
    stop();
    await world.advance(6 * MINUTE);
    expect(sees()).toBe(true);
  });
});

describe('standby players brought in, and players who make trouble', () => {
  let banned: ScriptedPlayer;
  const run = async (): Promise<void> => {
    world = await startWithOneVote();
    players = world.players(...Array.from({ length: 9 }, (_, index) => `p${index + 1}`));
    judge = appoint(world, 'judge');
    deputy = appoint(world, 'deputy');
    await createTournament(world, { name: 'Test Cup', rated: false });
    await enrol(world, players);
    banned = players[8];
    await decide(world, judge, 'Players & teams', [banned.id, 'banned']);
    await startNow(world);
    await checkIn(world, players.slice(0, 8));
    await passStart(world);
    await world.advance(TICK_MS);
  };
  const admit = () => decide(world, judge, 'Players & teams', ['Standby', `admit:${banned.id}`], { reason: 'SECRET' });

  it('the alternative works: brought in, told, kept out of the queue, substituted, and all of it undone', async () => {
    await run();
    const before = comparable(stateOf(world));
    await admit();
    expect(stateOf(world).standby).toEqual([banned.id]);
    await world.advance(2 * MINUTE);
    expect(dmTexts(banned).join('\n')).toMatch(/standby/i);
    expect(dmTexts(banned).join('\n')).not.toContain('SECRET');
    expect(queueBlockOf(world, banned)).toBeTruthy();
    const post = postWith(world, 'SECRET');
    await undo(world, deputy, post);
    expect(comparable(stateOf(world))).toEqual(before);
    expect(queueBlockOf(world, banned)).toBeFalsy();
  });

  it('a private reason is in no public channel, match channel or DM', async () => {
    await run();
    await admit();
    const [team] = stateOf(world).teams;
    await decide(world, judge, 'Players & teams', [team.id, `p:${team.players[0]}`, 'remove:banned'], {
      reason: 'SECRET',
    });
    await decide(world, judge, 'Pause', [], { reason: 'SECRET' });
    await undo(world, deputy, lastPost(world), { reason: 'SECRET' });
    await world.advance(5 * MINUTE);
    const all = [...world.discord.guild.channels.cache.values()].filter(
      (channel: any) => channel.history && channel.id !== councilChannel(world).id,
    );
    expect(all.length).toBeGreaterThan(1);
    for (const channel of all as any[]) {
      expect(JSON.stringify(channel.history.map((m: any) => [m.content, m.embed?.data]))).not.toContain('SECRET');
    }
    for (const player of players) expect(dmTexts(player).join()).not.toContain('SECRET');
  });

  it('a removed player cannot bring themselves in, by any made-up button or menu', async () => {
    await run();
    const { id } = lastTournament(world).record;
    const before = JSON.stringify(lastTournament(world).events);
    const panel = await openMenu(world, judge, 'Players & teams', 'Standby');
    const { customId } = panel.message!.selects[0];
    for (const action of [`admit:${banned.id}`, 'c_people', 'enrol', 'checkin', `undo:m1`]) {
      await banned.sendClick(statusMessage(world), `t:${id}:${action}`);
    }
    await banned.sendSelect(panel.message!, customId, [`admit:${banned.id}`]);
    await banned.sendSelect(statusMessage(world), customId, [`admit:${banned.id}`]);
    expect(JSON.stringify(lastTournament(world).events)).toBe(before);
    expect(stateOf(world).standby).toEqual([]);
  });

  it('who is brought in, leaves by themselves, and is taken back by an undo stays out', async () => {
    await run();
    await admit();
    const post = postWith(world, 'SECRET');
    const asked = await withdraw(world, banned);
    await banned.click(asked.message!, 'Yes, withdraw me');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(stateOf(world).standby).toEqual([]);
    await undo(world, deputy, post);
    expect(stateOf(world).standby).toEqual([]);
    await undo(world, judge, lastPost(world));
    expect(stateOf(world).standby).toEqual([]);
    expect(world.logs.error).toEqual([]);
  });

  it('who is brought in and leaves the server does not stop the tournament', async () => {
    await run();
    await admit();
    banned.leaveGuild();
    await world.advance(MINUTE);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    expect(storedTournaments(world)).toHaveLength(1);
    expect(consoleOf(world)).toBeDefined();
    expect(world.logs.error).toEqual([]);
  });
});
