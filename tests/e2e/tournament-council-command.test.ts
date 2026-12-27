/**
 * /tournament_council: administrators add and remove council members by hand, and see who is in the council and why.
 * With people who try it without being allowed to.
 */
import { PermissionFlagsBits } from 'discord.js';
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, auditPosts, decide, dismiss, lastPost, postWith, undo } from './council_helpers';
import {
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  enrol,
  HOUR,
  liveMatches,
  MINUTE,
  passStart,
  playToEnd,
  startNow,
  statusMessage,
  TICK_MS,
  weeklyChannel,
} from './tournament_helpers';
import { cycle, startWithOneVote } from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];
let admin: ScriptedPlayer;
const NAMES = ['ann', 'bob', 'cat', 'dan', 'eve'];
const VIEW = PermissionFlagsBits.ViewChannel;

afterEach(() => world?.dispose());

const council = (what: string, user?: ScriptedPlayer, by = admin, force = false): Promise<InteractionResult> =>
  by.slash('tournament_council', {
    in: councilChannel(world),
    options: { subcommand: what, ...(user ? { user: user.id } : {}) },
    ...(force ? { force } : {}),
  } as never);
const list = async (): Promise<string> => (await council('list')).content;
const inCouncil = (player: ScriptedPlayer): boolean => player.canSee(councilChannel(world));
const act = (player: ScriptedPlayer, action: string, ...values: string[]): Promise<InteractionResult> =>
  player.sendSelect(statusMessage(world), `t:${activeTournament(world).record.id}:${action}`, values);
const stand = (player: ScriptedPlayer): Promise<InteractionResult> => act(player, 'es');
const press = async (by: ScriptedPlayer, text: string): Promise<string> => {
  const { content } = await by.click(postWith(world, text), 'Undo');
  await world.advance(TICK_MS);
  return content;
};
const start = async (): Promise<void> => {
  await startNow(world);
  await checkIn(world, players);
  await passStart(world);
  await world.advance(2 * MINUTE);
};
async function begin(): Promise<void> {
  world = await startWithOneVote();
  players = world.players(...NAMES);
  admin = world.admin();
}
async function cup(votes: Array<[voter: number, candidate: number]>, options = {}): Promise<void> {
  await createTournament(world, { name: 'Test Cup', team_size: 1, ...options });
  await enrol(world, players);
  for (const candidate of new Set(votes.map(([, index]) => index))) await stand(players[candidate]);
  for (const [voter, candidate] of votes) await act(players[voter], 'ev', players[candidate].id);
}
const NEXT = { name: 'Next Cup', start: '2026-01-24 19:30' };

describe('/tournament_council', () => {
  beforeEach(begin);

  it('add and remove, with a post each that an administrator can undo, in any order, also the undo', async () => {
    const [ann] = players;
    await cup([]);
    expect(await list()).toContain('Nobody was elected or added');
    expect((await council('add', ann)).content).toContain('is in the council now');
    expect(inCouncil(ann)).toBe(true);
    expect(await list()).toContain(`${ann.mention}: added by ${admin.mention}`);
    expect((await council('add', ann)).content).toContain('already');
    await council('remove', ann);
    expect(inCouncil(ann)).toBe(false);
    expect((await council('remove', ann)).content).toContain('is not in the council');
    await world.advance(TICK_MS);
    const [added, removed] = [`added ${ann.mention}`, `removed ${ann.mention}`];

    // The older one first: the newer one still counts.
    expect(await press(admin, added)).toContain('Undone');
    expect(inCouncil(ann)).toBe(false);
    await press(admin, removed);
    expect(inCouncil(ann)).toBe(false);
    await press(admin, 'undid `a2`');
    expect(inCouncil(ann)).toBe(false);
    await press(admin, 'undid `a1`');
    expect(inCouncil(ann)).toBe(false);
    // a2 (remove) is undone by the command: a1 (add) counts.
    const panel = await admin.slash('tournament_undo', { in: councilChannel(world), options: { event: 'a2' } });
    await admin.click(panel.message!, 'Undo');
    await world.advance(TICK_MS);
    expect(inCouncil(ann)).toBe(true);
    await world.restartBot({ kill: true });
    await world.advance(TICK_MS);
    expect(inCouncil(ann)).toBe(true);
    expect(world.logs.error).toEqual([]);
  });

  it('works without a tournament and in a gamemode without any, and with the match channels within a tick', async () => {
    const [ann] = players;
    expect((await council('add', ann)).content).toContain('is in the council now');
    await world.advance(TICK_MS);
    expect(auditPosts(world).filter(({ content }) => content.includes(`added ${ann.mention}`))).toHaveLength(1);
    expect(await list()).toContain(ann.mention);
    await council('remove', ann);
    players = [...players.slice(1), world.player('fay')];
    await cup([]);
    await start();
    const [match] = liveMatches(world);
    const cat = world.player('gus');
    await council('add', cat);
    await world.advance(TICK_MS);
    expect(cat.canSee(match.channel)).toBe(true);
    await council('remove', cat);
    await world.advance(TICK_MS);
    expect(await list()).not.toContain(cat.mention);
    expect(councilChannel(world).permissionOverwrites.cache.has(cat.id)).toBe(false);
  });

  it('who was added stays, whoever is elected; who was elected and removed comes back with a later election', async () => {
    const [ann, bob, cat] = players;
    await cup([
      [1, 0],
      [0, 1],
    ]);
    await council('add', cat);
    await start();
    expect([ann, bob, cat].map(inCouncil)).toEqual([true, true, true]);
    expect(await list()).toContain(`${ann.mention}: elected in **Test Cup**`);
    await council('remove', ann);
    expect(inCouncil(ann)).toBe(false);
    // Not by the bot, not by the council, not by a restart.
    const judge = appoint(world, 'judge');
    await decide(world, judge, 'Maps & election', [`seat:${ann.id}`]);
    await undo(world, judge, lastPost(world));
    await world.advance(2 * MINUTE);
    expect(inCouncil(ann)).toBe(false);
    await world.restartBot({ kill: true });
    await world.advance(HOUR);
    await playToEnd(world);
    expect(inCouncil(ann)).toBe(false);
    expect(await list()).not.toContain(ann.mention);
    await cup([[2, 0]], NEXT);
    await start();
    expect([ann, bob, cat].map(inCouncil)).toEqual([true, false, true]);
  });

  it('the undo of a removal gives an elected member the seat back as it was: the next election ends it', async () => {
    const [ann, bob] = players;
    await cup([[1, 0]]);
    await start();
    await council('remove', ann);
    await world.advance(TICK_MS);
    await press(admin, `removed ${ann.mention}`);
    await world.advance(2 * MINUTE);
    expect(inCouncil(ann)).toBe(true);
    expect(await list()).toContain(`${ann.mention}: elected`);
    await playToEnd(world);
    await cup([[2, 1]], NEXT);
    await start();
    expect([ann, bob].map(inCouncil)).toEqual([false, true]);
  });

  it('an elected member who is added keeps the access without the seat; undone, it goes with the seat again', async () => {
    const [ann, bob] = players;
    await cup([[1, 0]]);
    await start();
    expect((await council('add', ann)).content).toContain('had a seat by the election');
    await playToEnd(world);
    await cup([[2, 1]], NEXT);
    await start();
    expect([ann, bob].map(inCouncil)).toEqual([true, true]);
    await press(admin, `added ${ann.mention}`);
    await world.advance(2 * MINUTE);
    expect([ann, bob].map(inCouncil)).toEqual([false, true]);
  });

  it('a role: who is let in by one is kept out on their own; who is kept out by one is let in on their own', async () => {
    const [ann, bob] = players;
    const channel = councilChannel(world);
    const [lets, bars] = ['helpers', 'muted'].map((name) => world.discord.guild.addRole(name, 0n));
    world.discord.setOverwriteManually(channel, lets, { allow: VIEW });
    world.discord.setOverwriteManually(channel, bars, { deny: VIEW });
    ann.member!.roles.cache.set(lets.id, lets);
    bob.member!.roles.cache.set(bars.id, bars);
    expect((await council('add', ann)).content).toContain('through the role');
    expect((await council('remove', ann)).content).toContain('kept out on their own');
    expect(inCouncil(ann)).toBe(false);
    expect(await list()).toContain('Kept out by an administrator');
    expect((await council('add', bob)).content).toContain('this counts more');
    expect(inCouncil(bob)).toBe(true);
    await world.advance(TICK_MS);
    await press(admin, `removed ${ann.mention}`);
    await press(admin, `added ${bob.mention}`);
    expect([ann, bob].map(inCouncil)).toEqual([true, false]);
    expect([ann, bob].map(({ id }) => channel.permissionOverwrites.cache.has(id))).toEqual([false, false]);
  });

  it('says what it does not do: administrators, bots, who left the server', async () => {
    const [ann] = players;
    expect((await council('remove', admin)).content).toContain('always in the council');
    expect((await council('add', admin)).content).toContain('always in the council');
    expect((await council('add', { id: world.discord.botUser.id } as ScriptedPlayer)).content).toContain(
      'A bot cannot',
    );
    ann.leaveGuild();
    expect((await council('add', ann)).content).toContain('not a member of this server');
    expect(cycle(world)?.accessActions ?? []).toEqual([]);
  });

  it('Discord fails, or the bot dies in between: it is done with the next tick', async () => {
    const [ann, bob] = players;
    const back = world.discord.refuse('permissionOverwrites.edit');
    expect((await council('add', ann)).content).toContain('tries again');
    expect(inCouncil(ann)).toBe(false);
    back();
    await world.advance(5 * MINUTE);
    expect(inCouncil(ann)).toBe(true);
    world.discord.failNext('permissionOverwrites.edit', new Error('away'));
    await council('add', bob);
    await world.restartBot({ kill: true });
    await world.advance(TICK_MS);
    expect(inCouncil(bob)).toBe(true);
  });
});

describe('an access that was changed since', () => {
  beforeEach(begin);

  it('by hand: the undo of the older decision leaves it alone', async () => {
    const [ann, bob] = players;
    const channel = councilChannel(world);
    await council('add', ann);
    await council('add', bob);
    await council('remove', bob);
    await world.advance(2 * MINUTE);
    world.discord.removeOverwriteManually(channel, ann.user, { by: admin.user });
    world.discord.setOverwriteManually(channel, bob.user, { allow: VIEW }, { by: admin.user });
    expect(await press(admin, `added ${ann.mention}`)).toContain('changed since');
    expect(await press(admin, `removed ${bob.mention}`)).toContain('changed since');
    await world.advance(2 * MINUTE);
    expect([ann, bob].map(inCouncil)).toEqual([false, true]);
  });

  it('by a later election: the undo of the older removal does not cost the new seat', async () => {
    const [ann] = players;
    await cup([[1, 0]]);
    await start();
    await council('remove', ann);
    await playToEnd(world);
    await cup([[2, 0]], NEXT);
    await start();
    expect(inCouncil(ann)).toBe(true);
    await press(admin, `removed ${ann.mention}`);
    await world.advance(2 * MINUTE);
    expect(inCouncil(ann)).toBe(true);
    expect(await list()).toContain(`${ann.mention}: elected in **Next Cup**`);
  });
});

describe('attacks on /tournament_council', () => {
  beforeEach(begin);

  it('players and council members can neither use it nor undo it, whatever they send', async () => {
    const [mallory, ann] = players;
    await cup([]);
    const judge = appoint(world, 'judge');
    await council('add', ann);
    await world.advance(TICK_MS);
    const id = activeTournament(world).record.id;
    const before = JSON.stringify([cycle(world)?.accessActions, inCouncil(ann), inCouncil(mallory)]);
    for (const by of [mallory, judge, ann]) {
      for (const what of ['add', 'remove', 'list']) {
        // Discord hides the command; the bot does not rely on it.
        const answer = await by.slash('tournament_council', {
          in: weeklyChannel(world),
          options: { subcommand: what, user: what === 'remove' ? judge.id : mallory.id },
          force: true,
        });
        expect(answer.content).toContain('need to be an administrator');
      }
      for (const action of ['au:a1', 'au', 'au:__proto__', 'au:a99', 'undo:a1', 'qu:a1']) {
        for (const answer of [
          await by.sendClick(statusMessage(world), `t:${id}:${action}`),
          await by.sendSelect(statusMessage(world), `t:${id}:${action}`, ['a1']),
        ]) {
          expect(answer.content).not.toMatch(/✅|Undone/);
          const confirm = answer.message?.buttons.find(({ label }) => label === 'Confirm');
          if (confirm) expect((await by.click(answer.message!, 'Confirm')).content).not.toContain('✅');
        }
      }
    }
    const undone = await judge.slash('tournament_undo', { in: councilChannel(world), options: { event: 'a1' } });
    expect(undone.content).toContain('Only administrators');
    expect((await judge.click(postWith(world, `added ${ann.mention}`), 'Undo')).content).toContain(
      'Only administrators',
    );
    expect(JSON.stringify([cycle(world)?.accessActions, inCouncil(ann), inCouncil(mallory)])).toBe(before);
    expect(inCouncil(judge)).toBe(true);
    dismiss(world, judge);
  });

  it('add, remove and undo at the moment the election is counted', async () => {
    const [ann, bob, cat] = players;
    await cup([
      [1, 0],
      [0, 1],
    ]);
    await startNow(world);
    await checkIn(world, players);
    const toStart = activeTournament(world).meta.startAt - Date.now();
    await world.advance(Math.max(0, toStart - 1000));
    await Promise.all([
      world.advance(TICK_MS + 1000),
      council('add', ann),
      council('add', cat),
      council('remove', cat),
    ]);
    await world.advance(3 * MINUTE);
    expect([ann, bob, cat].map(inCouncil)).toEqual([true, true, false]);
    await playToEnd(world);
    await cup([[0, 2]], NEXT);
    await start();
    // ann by the administrator, cat by the election; bob's seat is over.
    expect([ann, bob, cat].map(inCouncil)).toEqual([true, false, true]);
  });

  it('two administrators undo the same decision at once: it is undone once', async () => {
    const [ann] = players;
    await cup([]);
    await council('add', ann);
    await world.advance(TICK_MS);
    const post = postWith(world, `added ${ann.mention}`);
    const { customId } = post.button('Undo');
    const answers = await Promise.all([admin.sendClick(post, customId), admin.sendClick(post, customId)]);
    expect(answers.filter(({ content }) => content.includes('✅'))).toHaveLength(1);
    expect(inCouncil(ann)).toBe(false);
    expect(cycle(world)?.accessActions).toHaveLength(2);
  });
});
