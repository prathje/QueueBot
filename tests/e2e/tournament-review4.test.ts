/**
 * What an independent review of the poll, the teams, the maps and the council election found. D* were defects (or are
 * decisions, where it says so), A* are attacks that the bot held against. The answers in words are in -more.
 */
import { PermissionFlagsBits } from 'discord.js';
import { EmulatedMessage, InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, auditPosts, decide, postWith, undo } from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  drawsAt,
  activeTournament,
  checkIn,
  coreState,
  councilChannel,
  createTournament,
  dmTexts,
  enrol,
  HOUR,
  lastTournament,
  MINUTE,
  passStart,
  playToEnd,
  roster,
  startNow,
  statusMessage,
  storedTournaments,
  TICK_MS,
  weeklyChannel,
  withdraw,
} from './tournament_helpers';
import {
  advanceTo,
  FRIDAY_20,
  passClose,
  pick,
  pickAll,
  POLL_CLOSE,
  pollConsole,
  pollMessage,
  pollOf,
  weeklyGamemodes,
  weeklyTexts,
  closePoll,
  startWithOneVote,
} from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];
const NAMES = ['ann', 'bob', 'cat', 'dan', 'eve'];
const begin = async (names = NAMES, options = {}): Promise<void> => {
  world = await startWithOneVote();
  players = world.players(...names);
  await createTournament(world, { name: 'Test Cup', team_size: 1, ...options });
  await enrol(world, players);
};
const start = async (present = players): Promise<void> => {
  await startNow(world);
  await checkIn(world, present);
  await passStart(world);
};
const id = (): string => activeTournament(world).record.id;
const panelOf = async (p: ScriptedPlayer, label: string): Promise<EmulatedMessage> =>
  (await p.click(statusMessage(world), label)).message!;
const act = (p: ScriptedPlayer, action: string): Promise<InteractionResult> =>
  p.sendClick(statusMessage(world), `t:${id()}:${action}`);
const sel = (p: ScriptedPlayer, action: string, ...v: string[]): Promise<InteractionResult> =>
  p.sendSelect(statusMessage(world), `t:${id()}:${action}`, v);
const stand = (p: ScriptedPlayer) => act(p, 'es');
const elect = (v: ScriptedPlayer, c: ScriptedPlayer) => sel(v, 'ev', c.id);
const winners = (): string[] => (lastTournament(world).meta.election?.result?.winners ?? []).map((w) => w.playerId);
const inCouncil = (p: ScriptedPlayer): boolean => p.canSee(councilChannel(world));
const has = (p: ScriptedPlayer): boolean => councilChannel(world).permissionOverwrites.cache.has(p.id);
const make = (p: ScriptedPlayer, name: string) => p.sendModal(weeklyChannel(world), `t:${id()}:tn`, { name });
const inviteTo = (c: ScriptedPlayer, p: { id: string }) =>
  c.sendUserSelect(statusMessage(world), `t:${id()}:ti`, [p.id]);
const teams = () => Object.values(activeTournament(world).meta.premade?.teams ?? {});
const grant = (p: ScriptedPlayer) =>
  world.discord.setOverwriteManually(councilChannel(world), p.user, { allow: PermissionFlagsBits.ViewChannel });
const revoke = (p: ScriptedPlayer) => world.discord.removeOverwriteManually(councilChannel(world), p.user);
/** ann is elected and the tournament is played to the end. */
const annElected = async (): Promise<void> => {
  await begin();
  await stand(players[0]);
  await elect(players[1], players[0]);
  await start();
  await world.advance(2 * MINUTE);
  expect(inCouncil(players[0])).toBe(true);
};
const nextCup = async (candidate: ScriptedPlayer, voter: ScriptedPlayer): Promise<void> => {
  await createTournament(world, { name: 'Next Cup', team_size: 1, start: '2026-01-24 19:30' });
  await enrol(world, players);
  await stand(candidate);
  await elect(voter, candidate);
  await start();
  await world.advance(3 * MINUTE);
};

afterEach(() => world.dispose());

describe('D seats', () => {
  it('D1 access an admin gives back by hand between two tournaments survives the next election', async () => {
    await annElected();
    await playToEnd(world);
    revoke(players[0]);
    await world.advance(HOUR);
    grant(players[0]);
    await world.advance(HOUR);
    await nextCup(players[2], players[1]);
    expect(winners()).toEqual([players[2].id]);
    expect(inCouncil(players[0])).toBe(true);
  });
  it('D2 who lost the seat to an admin after the final and is elected again gets access', async () => {
    await annElected();
    await playToEnd(world);
    revoke(players[0]);
    await world.advance(HOUR);
    await nextCup(players[0], players[1]);
    expect(winners()).toEqual([players[0].id]);
    expect(inCouncil(players[0])).toBe(true);
  });
  it('D3 an elected member who leaves the server after the final and returns has no access', async () => {
    await annElected();
    await playToEnd(world);
    players[0].leaveGuild();
    await world.advance(24 * HOUR);
    expect(has(players[0])).toBe(false);
  });
  it('D4 a council member cannot give back a seat that an admin took', async () => {
    await annElected();
    const judge = appoint(world, 'judge');
    revoke(players[0]);
    await world.advance(3 * MINUTE);
    expect(inCouncil(players[0])).toBe(false);
    await decide(world, judge, 'Maps & election', ['ann']);
    await world.advance(TICK_MS);
    await undo(world, judge, postWith(world, 'out of the council election'));
    await world.advance(2 * MINUTE);
    expect(inCouncil(players[0])).toBe(false);
  });
  it('D5 hand-given access an admin takes from a winner during the tournament is not given again by the bot', async () => {
    await begin();
    grant(players[0]);
    await stand(players[0]);
    await elect(players[1], players[0]);
    await start();
    await world.advance(2 * MINUTE);
    revoke(players[0]);
    await world.advance(3 * MINUTE);
    expect(inCouncil(players[0])).toBe(false);
  });
  it('D6 a role that is kept out of the council channel keeps an elected player out', async () => {
    await begin();
    const role = world.discord.guild.addRole('no-council', 0n);
    players[0].member!.roles.cache.set(role.id, role);
    world.discord.setOverwriteManually(councilChannel(world), role, { deny: PermissionFlagsBits.ViewChannel });
    await stand(players[0]);
    await elect(players[1], players[0]);
    await start();
    await world.advance(2 * MINUTE);
    expect(inCouncil(players[0])).toBe(false);
  });
  it('D7 undoing the cancellation of an older tournament does not unseat the newer council', async () => {
    await annElected();
    appoint(world, 'judge');
    const old = lastTournament(world).record.id;
    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'x' } });
    await world.advance(5 * MINUTE);
    const post = auditPosts(world)
      .filter((m) => m.findButton('Undo') && /cancelled/.test(m.content))
      .pop()!;
    await nextCup(players[2], players[1]);
    await playToEnd(world);
    expect([inCouncil(players[0]), inCouncil(players[2])]).toEqual([false, true]);
    await undo(world, world.player('judge'), post);
    await world.advance(3 * MINUTE);
    expect(activeTournament(world).record.id).toBe(old);
    expect([inCouncil(players[0]), inCouncil(players[2])]).toEqual([false, true]);
  });
});

describe('D undo', () => {
  it('D8 a candidate taken out just before the start is seated when that is undone after it', async () => {
    await begin();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await stand(players[0]);
    await elect(players[1], players[0]);
    await elect(players[2], players[0]);
    await startNow(world);
    await checkIn(world, players);
    await decide(world, judge, 'Maps & election', ['ann']);
    await passStart(world);
    await undo(world, deputy, postWith(world, 'out of the council election'));
    await world.advance(2 * MINUTE);
    expect(inCouncil(players[0])).toBe(true);
  });
  it('D9 taking an elected member out can be undone after the tournament is over', async () => {
    await annElected();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await decide(world, judge, 'Maps & election', ['ann']);
    await world.advance(TICK_MS);
    await playToEnd(world);
    await world.advance(5 * MINUTE);
    await undo(world, deputy, postWith(world, 'out of the council election'));
    await world.advance(5 * MINUTE);
    expect(inCouncil(players[0])).toBe(true);
  });
  it('D10 a candidate who steps down on an old panel does not make the council decision final', async () => {
    await begin();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await stand(players[0]);
    await decide(world, judge, 'Maps & election', ['ann']);
    await act(players[0], 'ew');
    await undo(world, deputy, postWith(world, 'out of the council election'));
    expect((await stand(players[0])).content).toContain('You stand for the council');
  });
  it('D11 a poll closed early can be taken back when the audit post failed', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    const judge = appoint(world, 'judge');
    const council = councilChannel(world);
    const allow = world.discord.refuse('channel.send', (target: { id?: string }) => target?.id === council.id);
    await closePoll(world);
    allow();
    await world.advance(3 * MINUTE);
    expect(pollOf(world).closesAt).toBeLessThan(POLL_CLOSE);
    expect(council.history.some((m) => m.findButton('Undo'))).toBe(true);
  });
  it('D12 a dissolved team that comes back does not have the name of another one', async () => {
    await begin(['ann', 'bob', 'cat'], { team_size: 2 });
    const judge = appoint(world, 'judge');
    await make(players[0], 'Night Shift');
    await decide(world, judge, 'Players & teams', ['Team Night Shift']);
    // Not even its old members can make it again as if nothing had happened.
    expect((await make(players[1], 'night  shift')).content).toMatch(/name/);
    expect((await make(players[0], 'Night Shift')).content).toMatch(/name/);
    // When the decision is taken back and somebody has the name anyway, the team that comes back gets a number.
    await undo(world, judge, postWith(world, 'dissolved the team'));
    expect(teams().map((t) => t.name)).toEqual(['Night Shift']);
    expect((await make(players[1], 'Night Shift')).content).toMatch(/name/);
  });
});

describe('D panels and limits', () => {
  const crowd = Array.from({ length: 27 }, (_, n) => `p${n}`);
  it('D13 a 26th candidate through withdraw and enrol does not break the election panel', async () => {
    await begin(crowd);
    for (const p of players.slice(0, 25)) await stand(p);
    await withdraw(world, players[0]);
    expect((await stand(players[25])).content).toContain('You stand');
    await enrol(world, [players[0]]);
    expect((await act(players[26], 'em')).message?.components.length).toBeGreaterThan(0);
  });
  it('D14 undoing that a candidate was taken out does not break the election panel', async () => {
    await begin(crowd);
    const judge = appoint(world, 'judge');
    for (const p of players.slice(0, 25)) await stand(p);
    await decide(world, judge, 'Maps & election', ['p3']);
    await stand(players[25]);
    await undo(world, judge, postWith(world, 'out of the council election'));
    expect((await act(players[26], 'em')).message?.components.length).toBeGreaterThan(0);
  });
  it('D15 the announcement of the start of a large tournament names the elected council', async () => {
    await begin(
      Array.from({ length: 64 }, (_, n) => `player-number-${n}`),
      { team_size: 2 },
    );
    await stand(players[0]);
    await elect(players[1], players[0]);
    await start();
    expect(winners()).toEqual([players[0].id]);
    expect(weeklyTexts(world).find((t) => t.includes('has started'))).toContain('Elected into the council');
  });
});

describe('D crash between post and store', () => {
  /** From now on the first save that matches is never answered (nor stored). */
  const hang = (match: (data: any) => boolean): void => {
    const real = world.tournamentStore.saveGamemodeData.bind(world.tournamentStore);
    world.tournamentStore.saveGamemodeData = async (g, v, data) =>
      match(data) ? new Promise(() => undefined) : real(g, v, data);
  };
  it('D16 one post about a skipped week', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    await advanceTo(world, POLL_CLOSE - MINUTE);
    hang((d) => d.poll?.told?.channel === true);
    await world.advance(2 * MINUTE);
    await world.restartBot({ kill: true });
    await world.advance(5 * MINUTE);
    expect(weeklyTexts(world).filter((t) => t.includes('No Duel weekly this week'))).toHaveLength(1);
  });
  it('D17 one message with a live menu per poll', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    await advanceTo(world, POLL_CLOSE - MINUTE);
    const first = pollOf(world).id;
    hang((d) => d.poll?.id !== first && d.poll?.messageId);
    await world.advance(5 * MINUTE);
    await world.restartBot({ kill: true });
    await world.advance(5 * MINUTE);
    expect(weeklyChannel(world).history.filter((m) => m.components.length > 0)).toHaveLength(1);
  });
});

describe('D poll', () => {
  it('D18 a typo in the config at a restart does not throw the votes away', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    await pickAll(world, world.players(...NAMES), 1);
    const before = pollOf(world).id;
    await world.killBot();
    (world as any).gamemodes = weeklyGamemodes({ timezone: 'Europe/Berln' });
    await world.boot();
    await world.killBot();
    (world as any).gamemodes = weeklyGamemodes();
    await world.boot();
    expect(pollOf(world).id).toBe(before);
  });
  // Product owner's decision: see `minRatedMatchesToVote` for what can be switched on against it.
  it('D19 five accounts that never come take the week from the four honest players', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    const honest = world.players('ann', 'bob', 'cat', 'dan');
    await pickAll(world, world.players('m1', 'm2', 'm3', 'm4', 'm5'), 1);
    await pickAll(world, honest, 4);
    await passClose(world);
    await advanceTo(world, FRIDAY_20 + 5 * MINUTE);
    expect(storedTournaments(world).map((t) => t.record.status)).toEqual(['cancelled']);
    // The honest ones are not signed up for anything, and vote again in the next poll, which is open already.
    await world.advance(10 * MINUTE);
    expect(pollOf(world)).toMatchObject({ state: 'open', votes: {} });
  });
  // With the old votes the tournament that was just cancelled would be there again at the next close, unasked. Who
  // wants it back undoes the cancellation.
  it('D20 early close, decision, cancellation: the next poll starts without votes', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    const judge = appoint(world, 'judge');
    await pickAll(world, world.players(...NAMES), 1);
    await closePoll(world);
    await world.advance(12 * MINUTE);
    const first = pollOf(world).id;
    await world
      .admin()
      .slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'closed too early' } });
    await world.advance(5 * MINUTE);
    expect(pollOf(world)).toMatchObject({ state: 'open', votes: {}, closesAt: POLL_CLOSE });
    expect(pollOf(world).id).not.toBe(first);
    await undo(world, judge, postWith(world, 'cancelled'));
    expect(activeTournament(world).record.name).toBe('Duel Weekly #1');
  });
});

describe('D election', () => {
  it('D21 accounts on the waitlist that check in and never play do not elect the council', async () => {
    world = await startWithOneVote({
      gamemodes: weeklyGamemodes({ enabled: false }, { teamSize: 1, settings: { base: { maxTeams: 4 } } }),
    });
    players = world.players('ann', 'bob', 'cat', 'dan', 'mallory', 's1', 's2', 's3', 's4');
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    const [ann, bob, cat, , mallory, ...socks] = players;
    await stand(ann);
    await elect(bob, ann);
    await elect(cat, ann);
    await stand(mallory);
    for (const s of socks) await elect(s, mallory);
    await start();
    expect(coreState(lastTournament(world)).standby).toContain(mallory.id);
    expect(winners()[0]).toBe(ann.id);
  });
});

describe('A attacks', () => {
  it('A1 a poll id with tournament actions, a tournament id with poll actions', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    const [m] = world.players('mallory');
    const poll = pollOf(world);
    const before = JSON.stringify(pollOf(world));
    for (const a of ['enrol', 'checkin', 'tn', 'es', 'mv', 'c_votes', 'cf:x:ok:1', 'pc', 'pu:p1'])
      expect((await m.sendSelect(pollMessage(world), `t:${poll.id}:${a}`, ['0'])).content).not.toMatch(
        /^✅|closed\. The/,
      );
    expect((await m.sendSelect(pollMessage(world), `t:${poll.tournamentId}:pv`, ['1'])).content).not.toMatch(
      /Your picks/,
    );
    expect(JSON.stringify(pollOf(world))).toBe(before);
  });
  it('A2 a vote exactly at the close', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes({ lockDelayMinutes: 30 }) });
    const [m] = world.players('mallory');
    await advanceTo(world, POLL_CLOSE);
    expect((await m.sendSelect(pollMessage(world), `t:${pollOf(world).id}:pv`, ['1'])).content).toMatch(/closed/);
  });
  it('A3 100 votes at once are one ballot each', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    const [m] = world.players('mallory');
    const msg = pollMessage(world);
    await Promise.all(
      Array.from({ length: 100 }, (_, n) => m.sendSelect(msg, `t:${pollOf(world).id}:pv`, [String(n % 9)])),
    );
    expect(Object.values(pollOf(world).votes)).toHaveLength(1);
    expect(Object.keys(Object.values(pollOf(world).votes)[0])).toHaveLength(1);
  });
  it('A4 a departed voter is not enrolled', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    players = world.players(...NAMES);
    await pickAll(world, players, 1);
    players[0].leaveGuild();
    await passClose(world);
    expect(roster(world).in).toEqual(NAMES.slice(1));
  });
  it('A5 an invite link as team name is not a link anywhere the bot writes', async () => {
    await begin(['ann', 'bob'], { team_size: 2 });
    await make(players[0], 'discord.gg/evil');
    await inviteTo(players[0], players[1]);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(dmTexts(players[1]).join() + statusMessage(world).text).not.toMatch(/discord\.gg\/evil/);
  });
  it('A6 invitations and re-invites over several teams: limits hold, three DMs', async () => {
    await begin(['ann'], { team_size: 2 });
    const t = world.player('target');
    for (let n = 0; n < 5; n++) {
      await make(players[0], `T${n}`);
      await inviteTo(players[0], t);
      await inviteTo(players[0], t);
      await act(players[0], 'tx');
    }
    expect((await make(players[0], 'T9')).content).toMatch(/limit/);
    expect(dmTexts(t)).toHaveLength(3);
  });
  it('A7 an invitation does not get anybody past a full list', async () => {
    world = await startWithOneVote({
      gamemodes: weeklyGamemodes({ enabled: false }, { teamSize: 2, settings: { base: { maxTeams: 4 } } }),
    });
    players = world.players('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'w');
    await createTournament(world, { name: 'Test Cup', team_size: 2 });
    await enrol(world, players);
    await make(players[0], 'A');
    const late = world.player('late');
    await inviteTo(players[0], late);
    expect((await act(late, 'ta:p1')).content).toMatch(/full/);
    await inviteTo(players[0], players[8]);
    await act(players[8], 'ta:p1');
    expect(roster(world).waiting).toEqual(['w']);
  });
  it('A8 a late join at or after the draw is refused', async () => {
    await begin(['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal', 'ida'], { team_size: 2 });
    await make(players[0], 'A');
    const late = world.player('late');
    await inviteTo(players[0], late);
    await startNow(world);
    await checkIn(world, players);
    const button = `t:${id()}:ta:p1`;
    await world.advance(drawsAt(world) - Date.now());
    expect((await late.sendClick(statusMessage(world), button)).content).toMatch(/cannot be changed/i);
    await world.advance(TICK_MS);
    expect((await late.sendClick(statusMessage(world), button)).content).toMatch(/cannot be changed/i);
    expect(lastTournament(world).meta.enrolments[late.id]).toBeUndefined();
  });
  it('A9 a withdrawn captain and a removed player can do nothing with the team', async () => {
    await begin(['ann', 'bob', 'cat'], { team_size: 2 });
    const judge = appoint(world, 'judge');
    await make(players[0], 'A');
    await inviteTo(players[0], players[1]);
    await decide(world, judge, 'Players & teams', ['bob', 'Remove: banned']);
    expect((await act(players[1], 'ta:p1')).content).toMatch(/cannot take part/);
    await withdraw(world, players[0]);
    expect((await inviteTo(players[0], players[2])).content).toMatch(/Only the captain/);
    expect(teams()).toEqual([]);
  });
  it('A10 withdrawn and departed players cannot stand, vote or propose', async () => {
    await begin();
    await withdraw(world, players[0]);
    for (const r of [
      await stand(players[0]),
      await sel(players[0], 'mp', 'dm_one'),
      await sel(players[0], 'ev', players[1].id),
    ])
      expect(r.content).toMatch(/Enrol first/);
  });
  it('A11 a vote at the instant of the draw does not count', async () => {
    await begin();
    await stand(players[0]);
    await startNow(world);
    await checkIn(world, players);
    await world.advance(drawsAt(world) - Date.now());
    expect((await elect(players[1], players[0])).content).toMatch(/cannot be changed/);
    await world.advance(TICK_MS);
    expect(winners()).toEqual([]);
  });
  it('A12 a barred candidate cannot come back by stepping down or signing up again', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    await stand(players[0]);
    await elect(players[1], players[0]);
    await decide(world, judge, 'Maps & election', ['ann']);
    await act(players[0], 'ew');
    await withdraw(world, players[0]);
    await enrol(world, [players[0]]);
    expect((await stand(players[0])).content).toMatch(/taken you out/);
    expect((await elect(players[1], players[0])).content).toMatch(/does not stand/);
  });
  it('A13 the undo button of a council post pressed by a player', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    await stand(players[0]);
    await decide(world, judge, 'Maps & election', ['ann']);
    const customId = postWith(world, 'out of the council').buttons.find((b) => b.label === 'Undo')!.customId!;
    const before = JSON.stringify(activeTournament(world).meta.election);
    expect((await players[0].sendClick(statusMessage(world), customId)).content).toMatch(/council/i);
    expect(JSON.stringify(activeTournament(world).meta.election)).toBe(before);
  });
  it('A14 socks that proposed and withdrew pick no pool: only who is checked in votes, their proposals stay on the list', async () => {
    await begin([...NAMES, 's1', 's2', 's3']);
    const socks = players.slice(5);
    for (const [n, m] of ['dm_one', 'dm_two', 'ctf_one'].entries()) await sel(socks[n], 'mp', m);
    for (const s of socks) await withdraw(world, s);
    await startNow(world);
    await checkIn(world, players.slice(0, 5));
    for (const s of socks) expect((await sel(s, 'mv', 'dm_one')).content).toMatch(/Enrol first/);
    await passStart(world);
    expect(lastTournament(world).meta.run?.mapPool).toBeUndefined();
    expect(lastTournament(world).meta.mapVote?.proposals).toHaveLength(3);
  });
  it('A15 dismissing, disbanding and leaving in parallel leaves no half team', async () => {
    await begin(['ann', 'bob', 'cat'], { team_size: 2 });
    await make(players[0], 'A');
    await inviteTo(players[0], players[1]);
    await act(players[1], 'ta:p1');
    await Promise.all([
      act(players[0], 'tx'),
      act(players[1], 'tl'),
      act(players[0], `tk:${players[1].id}`),
      withdraw(world, players[0]),
    ]);
    expect(teams()).toEqual([]);
    expect(Object.values(activeTournament(world).meta.enrolments).some((e) => e.teamId)).toBe(false);
  });
  it('A16 a hostile display name in the election and team menus', async () => {
    await begin(['ann', '\u200b\u202e@everyone `x` ' + 'y'.repeat(80)]);
    await stand(players[1]);
    const panel = await panelOf(players[0], '🗳️ Council');
    expect(panel.select().options[0].label).not.toMatch(/[\u200b\u202e]/);
  });
  it('A17 an old panel of a cancelled weekly acts on nothing', async () => {
    await begin();
    const old = id();
    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'x' } });
    await createTournament(world, { name: 'Next Cup', team_size: 2 });
    await enrol(world, players);
    for (const a of ['tl', 'tx', 'ta:p1', 'es', 'ew'])
      await players[0].sendClick(statusMessage(world), `t:${old}:${a}`);
    await players[0].sendModal(weeklyChannel(world), `t:${old}:tn`, { name: 'A' });
    expect(activeTournament(world).meta.premade).toBeUndefined();
    expect(activeTournament(world).meta.election).toBeUndefined();
  });
  it('A18 a forged early close and undo by a player, also with the real action id', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    const judge = appoint(world, 'judge');
    const [m] = world.players('mallory');
    const pid = pollOf(world).id;
    await m.sendClick(pollMessage(world), `t:${pid}:pc`);
    expect(pollOf(world).actions).toEqual([]);
    await closePoll(world);
    await m.sendClick(pollMessage(world), `t:${pid}:pu:p1`);
    expect(pollOf(world).actions[0].undoneBy).toBeUndefined();
  });
  it('A19 custom ids of the longest arguments stay under 100', async () => {
    await begin(['ann', 'bob'], { team_size: 2 });
    expect(`t:${id()}:tk:${'9'.repeat(20)}`.length).toBeLessThanOrEqual(100);
    await make(players[0], 'x'.repeat(32));
    await inviteTo(players[0], players[1]);
    expect((await panelOf(players[1], '👥 Team')).components.length).toBeGreaterThan(0);
  });
  it('A20 a click during a restart with the election panel is never half stored', async () => {
    await begin();
    await stand(players[0]);
    const panel = await panelOf(players[1], '🗳️ Council');
    const customId = panel.select().customId;
    const restart = world.restartBot({ kill: true });
    const during = await players[1].sendSelect(panel, customId, [players[0].id]).catch(() => null);
    await restart;
    const stored = activeTournament(world).meta.election?.votes[players[1].id] === players[0].id;
    expect(stored).toBe(during?.content.includes('Your vote is stored') === true);
  });
  it('A21 elected and withdrawn: no access and no council buttons any more', async () => {
    await begin([...NAMES, 'fay']);
    await stand(players[0]);
    await elect(players[1], players[0]);
    await start();
    await act(players[0], 'dropyes');
    await world.advance(TICK_MS * 2);
    expect(inCouncil(players[0])).toBe(false);
    expect((await players[0].sendClick(statusMessage(world), `t:${id()}:c_pause`)).content).toMatch(/council/i);
  });
  it('A22 25 slots with long names fit', async () => {
    const days = ['tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
    const slots = days.flatMap((weekday) =>
      ['17:00', '18:00', '19:00', '20:00', '21:00'].map((time) => ({ weekday, time })),
    );
    world = await startWithOneVote({ gamemodes: weeklyGamemodes({ slots }) });
    const [ann] = world.players('ann');
    expect((await pick(world, ann, ...slots.keys())).content.match(/<t:/g)!.length).toBe(26);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(world.logs.error).toEqual([]);
  });
});
