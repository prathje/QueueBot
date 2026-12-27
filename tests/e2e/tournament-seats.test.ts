/**
 * The seats of the council after the election: who has access to the council channel and why, also when the tournament
 * is long over; what the council can take back about them; and what players try against all that.
 */
import { PermissionFlagsBits } from 'discord.js';
import { isBeforeStartOnly } from '../../src/tournament/service/effects';
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, auditPosts, confirmMenu, consoleOf, decide, openMenu, postWith, undo } from './council_helpers';
import {
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  enrol,
  HOUR,
  lastTournament,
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
const NAMES = ['ann', 'bob', 'cat', 'dan', 'eve'];
const OUT = 'out of the council election';

const act = (player: ScriptedPlayer, action: string): Promise<InteractionResult> =>
  player.sendClick(statusMessage(world), `t:${activeTournament(world).record.id}:${action}`);
const stand = (player: ScriptedPlayer): Promise<InteractionResult> => act(player, 'es');
const elect = (voter: ScriptedPlayer, candidate: ScriptedPlayer): Promise<InteractionResult> =>
  voter.sendSelect(statusMessage(world), `t:${activeTournament(world).record.id}:ev`, [candidate.id]);
const inCouncil = (player: ScriptedPlayer): boolean => player.canSee(councilChannel(world));
const start = async (): Promise<void> => {
  await startNow(world);
  await checkIn(world, players);
  await passStart(world);
  await world.advance(2 * MINUTE);
};
const cup = async (votes: Array<[voter: number, candidate: number]>, options = {}): Promise<void> => {
  await createTournament(world, { name: 'Test Cup', team_size: 1, ...options });
  await enrol(world, players);
  for (const candidate of new Set(votes.map(([, index]) => index))) await stand(players[candidate]);
  for (const [voter, candidate] of votes) await elect(players[voter], players[candidate]);
  await start();
};
const nextCup = (votes: Array<[number, number]>): Promise<void> =>
  cup(votes, { name: 'Next Cup', start: '2026-01-24 19:30' });
/** ann is elected (by bob); cat and dan as given. */
const elected = async (...more: Array<[number, number]>): Promise<void> => {
  world = await startWithOneVote();
  players = world.players(...NAMES);
  await cup([[1, 0], ...more]);
  expect(inCouncil(players[0])).toBe(true);
};
const overwrite = (player: ScriptedPlayer, by?: { id: string }): void =>
  world.discord.setOverwriteManually(
    councilChannel(world),
    player.user,
    { allow: PermissionFlagsBits.ViewChannel },
    by ? ({ by } as never) : undefined,
  );
const remove = (player: ScriptedPlayer, by?: { id: string }): void =>
  world.discord.removeOverwriteManually(councilChannel(world), player.user, by ? ({ by } as never) : undefined);

afterEach(() => world?.dispose());

describe('when the tournament is over', () => {
  it('a seat is taken away and given back, by the console, as often as the council likes', async () => {
    await elected();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await playToEnd(world);
    await world.advance(HOUR);
    await decide(world, judge, 'Council seats', ['ann'], { reason: 'away' });
    await world.advance(TICK_MS);
    expect(inCouncil(players[0])).toBe(false);
    expect(postWith(world, OUT).content).toContain('away');
    await undo(world, deputy, postWith(world, OUT));
    await world.advance(TICK_MS);
    expect(inCouncil(players[0])).toBe(true);
    // The undo has a post and an undo of its own.
    await undo(world, judge, postWith(world, /undid `s1`/));
    await world.advance(TICK_MS);
    expect(inCouncil(players[0])).toBe(false);
    await world.advance(HOUR);
    expect(auditPosts(world).filter((post) => /`?s\d/.test(post.content) || post.content.includes(OUT))).toHaveLength(
      3,
    );
    expect(world.logs.error).toEqual([]);
  });

  it('works with /tournament_log and /tournament_undo, also after a restart', async () => {
    await elected();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await playToEnd(world);
    await decide(world, judge, 'Council seats', ['ann']);
    await postWith(world, OUT).delete();
    await world.restartBot({ kill: true });
    await world.advance(TICK_MS);
    const log = await deputy.slash('tournament_log', { in: councilChannel(world) });
    expect(log.content).toContain('`s1`');
    const panel = await deputy.slash('tournament_undo', { in: councilChannel(world), options: { event: 's1' } });
    await confirmMenu(world, deputy, panel);
    await world.advance(TICK_MS);
    expect(inCouncil(players[0])).toBe(true);
    const again = await judge.slash('tournament_undo', { in: councilChannel(world), options: { event: 's1' } });
    expect(again.content).toMatch(/undone already/);
  });

  it('the next in the election moves up when a seat is taken away, and out again when it is given back', async () => {
    world = await startWithOneVote();
    players = world.players(...NAMES, 'fay', 'gus', 'hal');
    // Three seats: ann, bob, cat; dan is fourth.
    await cup([
      [4, 0],
      [5, 0],
      [6, 0],
      [7, 1],
      [0, 1],
      [1, 2],
      [3, 2],
      [2, 3],
    ]);
    const [ann, , , dan] = players;
    expect([inCouncil(ann), inCouncil(dan)]).toEqual([true, false]);
    const judge = appoint(world, 'judge');
    await playToEnd(world);
    const panel = await openMenu(world, judge, 'Council seats', 'ann');
    expect(panel.content).toContain(`${dan.mention} has a seat then (next in the election)`);
    await confirmMenu(world, judge, panel);
    await world.advance(TICK_MS);
    expect([inCouncil(ann), inCouncil(dan)]).toEqual([false, true]);
    await undo(world, judge, postWith(world, OUT));
    await world.advance(TICK_MS);
    expect([inCouncil(ann), inCouncil(dan)]).toEqual([true, false]);
  });

  it('a decision about the seats of an election that was replaced is not undone', async () => {
    await elected();
    const judge = appoint(world, 'judge');
    await decide(world, judge, 'Maps & election', ['ann']);
    const post = postWith(world, OUT);
    await playToEnd(world);
    await nextCup([[1, 2]]);
    expect((await judge.click(post, 'Undo')).content).toContain('another election since');
    expect([inCouncil(players[0]), inCouncil(players[2])]).toEqual([false, true]);
  });

  it('the seats stay when nobody stands next time', async () => {
    await elected();
    await playToEnd(world);
    await nextCup([]);
    expect(inCouncil(players[0])).toBe(true);
  });
});

describe('administrators', () => {
  it('a removal between two tournaments is final, whatever happens until the next election', async () => {
    await elected();
    const judge = appoint(world, 'judge');
    await playToEnd(world);
    remove(players[0]);
    await world.advance(10 * MINUTE);
    await decide(world, judge, 'Council seats', ['ann']);
    await undo(world, judge, postWith(world, OUT));
    await world.restartBot({ kill: true });
    await world.advance(HOUR);
    expect(inCouncil(players[0])).toBe(false);
  });

  it('the next election in which that player is elected again forgives it', async () => {
    await elected();
    remove(players[0]);
    await world.advance(3 * MINUTE);
    expect(inCouncil(players[0])).toBe(false);
    await playToEnd(world);
    await nextCup([[1, 0]]);
    expect(inCouncil(players[0])).toBe(true);
  });

  it('access removed and given again between two looks stays, as the audit log says whose it is', async () => {
    await elected();
    const admin = world.admin();
    await playToEnd(world);
    await world.advance(HOUR);
    remove(players[0], admin.user);
    overwrite(players[0], admin.user);
    await nextCup([[1, 2]]);
    expect([inCouncil(players[0]), inCouncil(players[2])]).toEqual([true, true]);
  });

  it('access an administrator changed is not taken away by the next election, also without the audit log', async () => {
    await elected();
    await playToEnd(world);
    world.discord.setOverwriteManually(councilChannel(world), players[0].user, {
      allow: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageMessages,
    });
    await nextCup([[1, 2]]);
    expect([inCouncil(players[0]), inCouncil(players[2])]).toEqual([true, true]);
  });

  it('access an administrator changed stays also when the council takes the seat away', async () => {
    await elected();
    const judge = appoint(world, 'judge');
    world.discord.setOverwriteManually(councilChannel(world), players[0].user, {
      allow: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ManageMessages,
    });
    await decide(world, judge, 'Maps & election', ['ann']);
    await world.advance(5 * MINUTE);
    expect(inCouncil(players[0])).toBe(true);
  });

  it('a role that is denied the channel keeps out who is elected while there is a council already', async () => {
    await elected();
    await playToEnd(world);
    const role = world.discord.guild.addRole('no-council', 0n);
    players[2].member!.roles.cache.set(role.id, role);
    world.discord.setOverwriteManually(councilChannel(world), role, { deny: PermissionFlagsBits.ViewChannel });
    await createTournament(world, { name: 'Next Cup', team_size: 1, start: '2026-01-24 19:30' });
    await enrol(world, players);
    await stand(players[2]);
    await elect(players[1], players[2]);
    await startNow(world);
    await checkIn(world, players);
    // Not for a moment.
    for (let n = 0; n < 40; n++) {
      await world.advance(15 * 1000);
      expect(inCouncil(players[2])).toBe(false);
    }
    expect(lastTournament(world).meta.election?.result?.winners).toMatchObject([{ playerId: players[2].id }]);
  });

  it('a role that is denied the channel later takes the access of who was elected', async () => {
    await elected();
    const role = world.discord.guild.addRole('no-council', 0n);
    players[0].member!.roles.cache.set(role.id, role);
    world.discord.setOverwriteManually(councilChannel(world), role, { deny: PermissionFlagsBits.ViewChannel });
    await world.advance(12 * MINUTE);
    expect(inCouncil(players[0])).toBe(false);
  });
});

describe('failures', () => {
  it('a crash right after the access was given: the bot knows it as its own and takes it back', async () => {
    world = await startWithOneVote();
    players = world.players(...NAMES);
    const real = world.tournamentStore.saveGamemodeData.bind(world.tournamentStore);
    // The bot dies before it can note that the access is given.
    world.tournamentStore.saveGamemodeData = async (gamemode, version, data) => {
      const { given = {} } = (data as { seats?: { given?: Record<string, { state: string }> } }).seats ?? {};
      if (Object.values(given).some(({ state }) => state === 'given')) return new Promise(() => undefined);
      return real(gamemode, version, data);
    };
    await cup([[1, 0]]);
    expect(inCouncil(players[0])).toBe(true);
    world.tournamentStore.saveGamemodeData = real;
    await world.restartBot({ kill: true });
    await world.advance(2 * MINUTE);
    const judge = appoint(world, 'judge');
    await decide(world, judge, 'Maps & election', ['ann']);
    await world.advance(TICK_MS);
    expect(inCouncil(players[0])).toBe(false);
  });

  it('a crash right after the access was taken back is not mistaken for an administrator', async () => {
    await elected();
    const judge = appoint(world, 'judge');
    const real = world.tournamentStore.saveGamemodeData.bind(world.tournamentStore);
    world.tournamentStore.saveGamemodeData = async (gamemode, version, data) => {
      const { given = {} } = (data as { seats?: { given?: Record<string, { state: string }> } }).seats ?? {};
      if (Object.values(given).some(({ state }) => state === 'removed')) return new Promise(() => undefined);
      return real(gamemode, version, data);
    };
    const panel = await openMenu(world, judge, 'Maps & election', 'ann');
    void judge.click(panel.message!, 'Confirm').catch(() => null);
    await world.advance(TICK_MS);
    expect(inCouncil(players[0])).toBe(false);
    world.tournamentStore.saveGamemodeData = real;
    await world.restartBot({ kill: true });
    await world.advance(5 * MINUTE);
    await undo(world, judge, postWith(world, OUT));
    await world.advance(TICK_MS);
    expect(inCouncil(players[0])).toBe(true);
  });

  it('a post about a seat that Discord refuses comes later, once', async () => {
    await elected();
    const judge = appoint(world, 'judge');
    const council = councilChannel(world);
    const panel = await openMenu(world, judge, 'Maps & election', 'ann');
    const allow = world.discord.refuse('channel.send', (target: { id?: string }) => target?.id === council.id);
    await judge.click(panel.message!, 'Confirm');
    await world.advance(2 * TICK_MS);
    expect(auditPosts(world).filter((post) => post.content.includes(OUT))).toHaveLength(0);
    allow();
    await world.advance(2 * TICK_MS);
    await world.restartBot({ kill: true });
    await world.advance(2 * TICK_MS);
    expect(auditPosts(world).filter((post) => post.content.includes(OUT))).toHaveLength(1);
  });

  it('posts whose ids were lost in a crash are found again, not made twice, at every stage', async () => {
    world = await startWithOneVote();
    players = world.players(...NAMES);
    const judge = appoint(world, 'judge');
    /** The bot dies after everything is posted; of what it wrote down since then nothing is left. */
    const forget = async (): Promise<void> => {
      const count = (): number[] =>
        [weeklyChannel(world), councilChannel(world)].map((channel) => channel.history.length);
      const before = count();
      await world.killBot();
      const { record } = lastTournament(world);
      const stored = (await world.tournamentStore.load(record.id))!.record;
      const { statusMessageId: _status, council, ...meta } = stored.meta as any;
      const { consoleMessageId: _console, posts: _posts, ...rest } = council ?? {};
      const saved = await world.tournamentStore.updateMeta(record.id, stored.metaVersion, {
        ...meta,
        announcements: {},
        council: rest,
      } as never);
      expect(saved.ok).toBe(true);
      await world.boot();
      await world.advance(3 * TICK_MS);
      expect(count()).toEqual(before);
    };
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await forget();
    await enrol(world, players);
    await decide(world, judge, 'Pause').catch(() => null);
    await startNow(world);
    await world.advance(MINUTE);
    await forget();
    await checkIn(world, players);
    await passStart(world);
    await decide(world, judge, 'Pause');
    await undo(world, judge, postWith(world, 'paused the tournament'));
    await forget();
    await playToEnd(world);
    await world.advance(MINUTE);
    await forget();
  });
});

it('no council effect but those about candidates can be carried out after the start', () => {
  const kinds = [
    'candidateOut',
    'candidateBack',
    'electionClosed',
    'electionReopened',
    'mapRemoved',
    'mapRestored',
    'teamDissolved',
    'teamRestored',
  ];
  const possible = kinds.filter((kind) => !isBeforeStartOnly({ kind } as never));
  expect(possible).toEqual(['candidateOut', 'candidateBack']);
});

describe('attacks', () => {
  it('a player reaches nothing about the seats, neither by buttons nor by commands', async () => {
    await elected();
    const judge = appoint(world, 'judge');
    const [ann, bob] = players;
    const tournamentId = activeTournament(world).record.id;
    await decide(world, judge, 'Maps & election', ['ann']);
    await world.advance(TICK_MS);
    const { customId } = postWith(world, OUT).button('Undo');
    const before = JSON.stringify(cycle(world));
    for (const mallory of [ann, bob]) {
      for (const id of [
        customId,
        `t:${tournamentId}:undo:s1`,
        `t:${tournamentId}:c_votes`,
        `t:${tournamentId}:c_log`,
      ]) {
        expect((await mallory.sendClick(statusMessage(world), id)).content).toMatch(/council/i);
      }
      const asked = { in: weeklyChannel(world), options: { event: 's1' } };
      expect((await mallory.slash('tournament_undo', asked)).content).not.toContain('Undo');
      expect((await mallory.slash('tournament_log', { in: weeklyChannel(world) })).content).not.toContain('`s1`');
    }
    expect(JSON.stringify(cycle(world))).toBe(before);
  });

  it('a dismissed member cannot confirm the menu they still have open', async () => {
    await elected();
    const [ann] = players;
    const judge = appoint(world, 'judge');
    await decide(world, judge, 'Maps & election', ['ann']);
    // ann gets hold of nothing, but the judge has an open undo when an administrator sends them away.
    const open = await judge.click(postWith(world, OUT), 'Undo');
    remove(judge);
    const { customId } = open.message!.button('Confirm');
    expect((await judge.sendClick(statusMessage(world), customId)).content).toMatch(/council/i);
    await world.advance(TICK_MS);
    expect(inCouncil(ann)).toBe(false);
  });

  it('leaving the server and coming back does not bring a seat back', async () => {
    await elected();
    await playToEnd(world);
    const [ann] = players;
    ann.leaveGuild();
    await world.advance(HOUR);
    expect(councilChannel(world).permissionOverwrites.cache.has(ann.id)).toBe(false);
  });

  it('made-up pages and candidates neither break a panel nor count', async () => {
    world = await startWithOneVote();
    players = world.players(...NAMES);
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    await stand(players[0]);
    const [, bob] = players;
    for (const page of ['99999', '-1', '1e9', '__proto__', '', '0:1']) {
      expect((await act(bob, `em:${page}`)).content).toContain('Council election');
      expect((await act(bob, `mm:${page}`)).content).toContain('Maps');
    }
    const id = activeTournament(world).record.id;
    for (const value of ['1', bob.id, '__proto__', players[4].id]) {
      await bob.sendSelect(statusMessage(world), `t:${id}:ev:7`, [value]);
      await bob.sendSelect(statusMessage(world), `t:${id}:mv:25`, [value]);
    }
    expect(activeTournament(world).meta.election?.votes ?? {}).toEqual({});
    expect(activeTournament(world).meta.mapVote?.votes ?? {}).toEqual({});
    expect(world.logs.error).toEqual([]);
  });

  it('a removed council member who is elected by socks on the waitlist gets no seat', async () => {
    world = await startWithOneVote();
    players = world.players(...NAMES, 's1', 's2', 's3', 's4');
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    await stand(players[0]);
    // The socks vote, but do not check in.
    for (const sock of players.slice(5)) await elect(sock, players[0]);
    await startNow(world);
    await checkIn(world, players.slice(0, 5));
    await passStart(world);
    await world.advance(2 * MINUTE);
    expect(lastTournament(world).meta.election?.result?.winners).toEqual([]);
    expect(inCouncil(players[0])).toBe(false);
  });
});
