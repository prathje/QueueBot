/** What the players vote on before the start: the map pool and the council. With the attacks on both. */
import { PermissionFlagsBits } from 'discord.js';
import { mapMenus, proposeMap, voteMaps as voteMapsPure } from '../../src/tournament/service/map_vote';
import { EmulatedMessage, InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, auditPosts, decide, postWith, undo } from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  drawsAt,
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  enrol,
  HOUR,
  lastTournament,
  liveMatches,
  MINUTE,
  passStart,
  playToEnd,
  startNow,
  statusFields,
  statusMessage,
  TICK_MS,
  weeklyChannel,
  withdraw,
} from './tournament_helpers';
import { startWithOneVote } from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];

const NAMES = ['ann', 'bob', 'cat', 'dan', 'eve'];
const begin = async (names = NAMES, options = {}, rules?: 'as they are'): Promise<void> => {
  world = await (rules ? World.start() : startWithOneVote());
  players = world.players(...names);
  await createTournament(world, { name: 'Test Cup', team_size: 1, ...options });
  await enrol(world, players);
};
/** Check-in opens, and with it the vote for the maps, for whoever is there. */
const openVoting = async (present = players): Promise<void> => {
  await startNow(world);
  await checkIn(world, present);
};
const start = async (present = players): Promise<void> => {
  await startNow(world);
  await checkIn(world, present);
  await passStart(world);
};
const openMaps = async (player: ScriptedPlayer): Promise<EmulatedMessage> =>
  (await player.click(statusMessage(world), '🗺️ Maps')).message!;
const openElection = async (player: ScriptedPlayer): Promise<EmulatedMessage> =>
  (await player.click(statusMessage(world), '🗳️ Council')).message!;
const propose = async (player: ScriptedPlayer, map: string): Promise<InteractionResult> =>
  player.select(await openMaps(player), map, { menu: /:mp/ });
const voteMaps = async (player: ScriptedPlayer, ...maps: string[]): Promise<InteractionResult> =>
  player.select(await openMaps(player), maps, { menu: /:mv/ });
const stand = async (player: ScriptedPlayer): Promise<InteractionResult> =>
  player.click(await openElection(player), 'Stand');
const elect = async (voter: ScriptedPlayer, candidate: ScriptedPlayer): Promise<InteractionResult> =>
  voter.select(await openElection(voter), candidate.id);
const id = (): string => activeTournament(world).record.id;
const pool = (): string[] | undefined => lastTournament(world).meta.run?.mapPool;
const winners = (): string[] =>
  (lastTournament(world).meta.election?.result?.winners ?? []).map((winner) => winner.playerId);
const inCouncil = (player: ScriptedPlayer): boolean => player.canSee(councilChannel(world));
const startedPost = (): string =>
  weeklyChannel(world)
    .history.map((message) => message.content)
    .filter((text) => text.includes('has started'))[0];

afterEach(() => world.dispose());

describe('the maps', () => {
  it('are proposed and voted by the players, and the best are played', async () => {
    await begin(NAMES);
    const [ann, bob, cat, dan] = players;
    const judge = appoint(world, 'judge');
    await decide(world, judge, 'Settings', ['whole tournament', 'maps in the chosen pool', '3']);
    expect((await propose(ann, 'ctf_one')).content).toContain('You proposed ctf');
    await propose(bob, 'dm_two');
    await propose(cat, 'ctf_three');
    await propose(dan, 'dm_one');
    await openVoting();
    await voteMaps(ann, 'dm_one', 'dm_two');
    await voteMaps(bob, 'dm_one', 'dm_two', 'ctf_three');
    await voteMaps(cat, 'dm_one', 'ctf_three');
    await voteMaps(dan, 'dm_one');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(
      statusFields(statusMessage(world))
        .Maps.split('\n')
        .slice(1)
        .map((line) => line.replace(/\\/g, '')),
    ).toEqual(['` 4` dm_one', '` 2` dm_two', '` 2` ctf_three', '` 0` ctf_one']);
    await passStart(world);
    expect(pool()).toEqual(['dm_one', 'dm_two', 'ctf_three']);
    expect(startedPost()).toMatch(/Maps, by vote: dm/);
    for (const match of liveMatches(world))
      expect(JSON.stringify(match.channel.history.map((message) => message.content))).not.toContain('ctf_one');
    expect(world.logs.error).toEqual([]);
  });

  it('are those of the queue when too few were proposed', async () => {
    await begin();
    await propose(players[0], 'ctf_one');
    await propose(players[1], 'ctf_two');
    await openVoting();
    await voteMaps(players[2], 'ctf_one', 'ctf_two');
    await passStart(world);
    expect(pool()).toBeUndefined();
    expect(startedPost()).not.toContain('Maps');
  });

  it('a map the council took out is not played, until another member undoes that', async () => {
    await begin();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await propose(players[0], 'ctf_one');
    await decide(world, judge, 'Maps & election', ['Map ctf_one']);
    expect((await players[1].sendSelect(await openMaps(players[1]), `t:${id()}:mp`, ['ctf_one'])).content).toMatch(
      /council has taken this map out/,
    );
    await undo(world, deputy, postWith(world, 'out of the vote'));
    await world.advance(MESSAGE_UPDATE_MS);
    expect(statusFields(statusMessage(world)).Maps).toContain('• ctf');
  });

  describe('attacks', () => {
    it('one proposal each, of a map that exists, and never the same map twice', async () => {
      await begin();
      const [ann, bob] = players;
      await propose(ann, 'ctf_one');
      const panel = await openMaps(bob);
      for (const map of ['@everyone', 'x'.repeat(100), '\u200b', '__proto__', 'CTF_ONE']) {
        expect((await bob.sendSelect(panel, `t:${id()}:mp`, [map])).content).toContain('not a map of this gamemode');
      }
      expect((await bob.sendSelect(panel, `t:${id()}:mp`, ['ctf_one'])).content).toContain('proposed already');
      expect((await ann.sendSelect(panel, `t:${id()}:mp`, ['ctf_two'])).content).toContain('You have proposed');
      await openVoting([bob]);
      expect((await bob.sendSelect(panel, `t:${id()}:mv`, ['ctf_one', 'ctf_one', 'ctf_one'])).message).not.toBeNull();
      expect((await bob.sendSelect(panel, `t:${id()}:mv`, ['ctf_two'])).content).toContain('not in the vote');
      expect(activeTournament(world).meta.mapVote).toMatchObject({
        proposals: [{ map: 'ctf_one', by: ann.id }],
        votes: { [bob.id]: ['ctf_one'] },
      });
    });

    it('signing up again gives no second proposal and no second vote; the map of who withdrew stays, their vote does not', async () => {
      await begin();
      const [ann, bob] = players;
      await propose(ann, 'ctf_one');
      const panel = await openMaps(ann);
      await withdraw(world, ann);
      expect((await ann.sendSelect(panel, `t:${id()}:mv`, [])).content).toContain('Enrol first');
      expect((await ann.sendSelect(panel, `t:${id()}:mp`, ['ctf_two'])).content).toContain('Enrol first');
      await world.advance(MESSAGE_UPDATE_MS);
      expect(statusFields(statusMessage(world)).Maps).toContain('• ctf');
      await enrol(world, [ann]);
      expect((await ann.sendSelect(panel, `t:${id()}:mp`, ['ctf_two'])).content).toContain('You have proposed');
      await openVoting([ann, bob]);
      await voteMaps(ann, 'ctf_one');
      await voteMaps(bob, 'ctf_one');
      await world.advance(MESSAGE_UPDATE_MS);
      expect(statusFields(statusMessage(world)).Maps).toContain('` 2` ctf');
      await withdraw(world, ann);
      await enrol(world, [ann]);
      expect((await ann.sendSelect(panel, `t:${id()}:mv`, ['ctf_one'])).content).toContain('Check in first');
      await world.advance(MESSAGE_UPDATE_MS);
      expect(statusFields(statusMessage(world)).Maps).toContain('` 1` ctf');
    });

    it('sock puppets that voted, withdrew and left the server do not count, nor do those the council removed', async () => {
      const socks = ['s1', 's2', 's3', 's4'];
      await begin([...NAMES, ...socks]);
      const judge = appoint(world, 'judge');
      await decide(world, judge, 'Settings', ['whole tournament', 'maps in the chosen pool', '3']);
      await propose(players[0], 'ctf_one');
      await propose(players[1], 'ctf_two');
      await propose(players[2], 'ctf_three');
      await propose(players[5], 'dm_one');
      const [, ...puppets] = players.slice(5);
      await openVoting();
      for (const player of players.slice(0, 3)) await voteMaps(player, 'ctf_one', 'ctf_two', 'ctf_three');
      for (const puppet of puppets) await voteMaps(puppet, 'dm_one');
      for (const puppet of [players[5], ...puppets.slice(0, 2)]) {
        await withdraw(world, puppet);
        puppet.leaveGuild();
      }
      await decide(world, judge, 'Players & teams', ['s4', 'Remove: banned']);
      await passStart(world);
      expect(pool()).toEqual(['ctf_one', 'ctf_two', 'ctf_three']);
    });

    it('nothing counts once check-in is over, not even in the seconds before the tick closes it', async () => {
      await begin();
      await propose(players[0], 'ctf_one');
      const panel = await openMaps(players[1]);
      await startNow(world);
      await checkIn(world, players);
      await world.advance(drawsAt(world) - Date.now());
      const late = await Promise.all([
        players[1].sendSelect(panel, `t:${id()}:mv`, ['ctf_one']),
        players[1].sendSelect(panel, `t:${id()}:mp`, ['ctf_two']),
        players[2].sendClick(panel, `t:${id()}:es`),
      ]);
      for (const answer of late) expect(answer.content).toMatch(/cannot be changed any more|Enrolled|over/);
      expect(activeTournament(world).meta.election?.candidates ?? {}).toEqual({});
      expect(activeTournament(world).meta.mapVote?.proposals).toHaveLength(1);
    });
  });
});

describe('the maps needed for a chosen pool', () => {
  it('are three; the council changes that until the start, and it is undone by another member', async () => {
    await begin(NAMES);
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    const [ann, bob] = players;
    await propose(ann, 'ctf_one');
    await propose(bob, 'dm_two');
    expect((await openMaps(ann)).content).toContain('With fewer than 3 it is the usual pool');
    await decide(world, judge, 'Settings', ['base', 'minVotedMaps', '=2']);
    expect((await openMaps(ann)).content).toContain('With fewer than 2 it is the usual pool');
    await undo(world, deputy, postWith(world, 'maps with votes needed for a chosen pool: 2'));
    expect((await openMaps(ann)).content).toContain('With fewer than 3 it is the usual pool');
    await decide(world, judge, 'Settings', ['base', 'minVotedMaps', '=2']);
    await openVoting();
    await voteMaps(ann, 'ctf_one', 'dm_two');
    await passStart(world);
    expect(pool()).toEqual(['ctf_one', 'dm_two']);
  });

  it('without a change two maps are not enough', async () => {
    await begin(NAMES);
    await propose(players[0], 'ctf_one');
    await propose(players[1], 'dm_two');
    await openVoting();
    await voteMaps(players[0], 'ctf_one', 'dm_two');
    await passStart(world);
    expect(pool()).toBeUndefined();
  });
});

describe('the council election', () => {
  it('gives the winners the council channel at the start, and says who they are', async () => {
    await begin();
    const [ann, bob, cat, dan, eve] = players;
    for (const candidate of [ann, bob, cat, dan]) await stand(candidate);
    await elect(eve, dan);
    await elect(ann, dan);
    await elect(bob, cat);
    await elect(cat, bob);
    await elect(dan, ann);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(statusFields(statusMessage(world))['Council election'].split('\n')[0]).toBe(`\` 2\` ${dan.mention}`);
    await start();
    // Three seats; ann, bob and cat are equal and stood in this order.
    expect(winners()).toEqual([dan.id, ann.id, bob.id]);
    expect(players.filter(inCouncil)).toEqual([ann, bob, dan]);
    // Whoever was elected sees every match, also those that were made in the same moment.
    await world.advance(TICK_MS);
    expect(liveMatches(world).length).toBeGreaterThan(0);
    for (const match of liveMatches(world)) {
      for (const member of [dan, ann, bob]) expect(member.canSee(match.channel)).toBe(true);
    }
    expect(startedPost()).toContain(`Elected into the council: ${dan.mention} ${ann.mention} ${bob.mention}`);
    // They really are the council.
    await decide(world, dan, 'Pause');
    await undo(world, ann, postWith(world, /paused/i));
    expect(world.logs.error).toEqual([]);
  });

  describe('the votes needed for a seat', () => {
    const NINE = [...NAMES, 'fay', 'gus', 'hal', 'ida'];

    it('are three, their own included: who has fewer gets none, and the seat stays empty', async () => {
      await begin(NINE, {}, 'as they are');
      const [ann, bob, cat, dan, eve, fay] = players;
      for (const candidate of [ann, bob]) await stand(candidate);
      for (const voter of [ann, cat, dan]) await elect(voter, ann);
      for (const voter of [bob, eve]) await elect(voter, bob);
      expect((await openElection(fay)).content).toContain('at least 3 votes');
      await world.advance(MESSAGE_UPDATE_MS);
      expect(JSON.stringify(statusMessage(world).embed)).toContain('3 seats, 3 votes needed');
      await start();
      expect(winners()).toEqual([ann.id]);
      expect(players.filter(inCouncil)).toEqual([ann]);
      // Nobody moves up without enough votes.
      const judge = appoint(world, 'judge');
      await decide(world, judge, 'Maps & election', ['ann']);
      await world.advance(TICK_MS);
      expect(players.filter(inCouncil)).toEqual([]);
    });

    it('when nobody has enough, the seats of the last election go on; one who has enough replaces them all', async () => {
      await begin(NINE, {}, 'as they are');
      const [ann, bob, cat, dan] = players;
      for (const candidate of [ann, bob]) await stand(candidate);
      for (const voter of players.slice(0, 3)) await elect(voter, ann);
      for (const voter of players.slice(3, 6)) await elect(voter, bob);
      await start();
      await playToEnd(world);
      expect(players.filter(inCouncil)).toEqual([ann, bob]);

      await createTournament(world, { name: 'Next Cup', team_size: 1, start: '2026-01-24 19:30' });
      await enrol(world, players);
      await stand(cat);
      for (const voter of [cat, dan]) await elect(voter, cat);
      await start();
      expect(startedPost()).toBeDefined();
      expect(winners()).toEqual([]);
      expect(players.filter(inCouncil)).toEqual([ann, bob]);
      await playToEnd(world);

      await createTournament(world, { name: 'Third Cup', team_size: 1, start: '2026-01-31 19:30' });
      await enrol(world, players);
      await stand(cat);
      for (const voter of [bob, cat, dan]) await elect(voter, cat);
      await start();
      expect(players.filter(inCouncil)).toEqual([cat]);
    });

    it('are changed by the council until the votes are counted, and changed back by another member', async () => {
      await begin(NINE, {}, 'as they are');
      const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
      const [ann, bob, cat] = players;
      await stand(ann);
      for (const voter of [bob, cat]) await elect(voter, ann);
      await decide(world, judge, 'Settings', ['base', 'councilMinVotes', '=2']);
      expect((await openElection(bob)).content).toContain('at least 2 votes');
      await undo(world, deputy, postWith(world, 'votes needed for a seat: 2'));
      expect((await openElection(bob)).content).toContain('at least 3 votes');
      await decide(world, judge, 'Settings', ['base', 'councilMinVotes', '=2']);
      await start();
      expect(winners()).toEqual([ann.id]);
      await expect(decide(world, judge, 'Settings', ['base', 'councilMinVotes', '=1'])).rejects.toThrow();
      expect(winners()).toEqual([ann.id]);
    });
  });

  it('replaces the elected ones next time, but never who an administrator let in', async () => {
    await begin();
    const [ann, bob, cat] = players;
    appoint(world, 'cat');
    for (const candidate of [ann, bob, cat]) await stand(candidate);
    await elect(ann, bob);
    await elect(bob, ann);
    await elect(players[3], cat);
    await start();
    expect(players.filter(inCouncil)).toEqual([ann, bob, cat]);
    await playToEnd(world);
    // The seat lasts beyond the tournament, until the next election.
    expect(players.filter(inCouncil)).toEqual([ann, bob, cat]);

    await createTournament(world, { name: 'Next Cup', team_size: 1, start: '2026-01-24 19:30' });
    await enrol(world, players);
    await stand(ann);
    await elect(bob, ann);
    expect(inCouncil(bob)).toBe(true);
    await start();
    expect(players.filter(inCouncil)).toEqual([ann, cat]);
  });

  it('changes nothing without candidates, and says so', async () => {
    await begin();
    appoint(world, 'judge');
    expect(statusFields(statusMessage(world))['Council election']).toMatch(/the council does not change/);
    await start();
    expect(inCouncil(world.player('judge'))).toBe(true);
    expect(startedPost()).toContain('Nobody stood for the council: it stays as it is.');
  });

  it('is closed by the council, and opened again by another member', async () => {
    await begin();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await stand(players[0]);
    const panel = await openElection(players[1]);
    await decide(world, judge, 'Maps & election', ['Close the election now']);
    expect((await players[1].select(panel, players[0].id, { force: true })).content).toContain('closed the election');
    await undo(world, deputy, postWith(world, 'closed the council election early'));
    expect((await elect(players[1], players[0])).content).toContain('Your vote is stored');
  });

  it('a seat is taken by the council and given back by another member', async () => {
    await begin();
    const [ann, bob] = players;
    const judge = appoint(world, 'judge');
    await stand(ann);
    await stand(bob);
    await elect(bob, ann);
    await elect(ann, bob);
    await start();
    await decide(world, bob, 'Maps & election', ['ann']);
    await world.advance(TICK_MS);
    expect(inCouncil(ann)).toBe(false);
    await undo(world, judge, postWith(world, 'out of the council election'));
    await world.advance(TICK_MS);
    expect(inCouncil(ann)).toBe(true);
  });

  it('an administrator has the last word: access they take is not given again, access they change stays', async () => {
    await begin();
    const [ann, bob] = players;
    await stand(ann);
    await stand(bob);
    await elect(bob, ann);
    await elect(ann, bob);
    await start();
    await world.advance(2 * MINUTE);
    world.discord.removeOverwriteManually(councilChannel(world), ann.user);
    world.discord.setOverwriteManually(councilChannel(world), bob.user, {
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
    });
    await world.advance(5 * MINUTE);
    expect(inCouncil(ann)).toBe(false);
    await playToEnd(world);
    await createTournament(world, { name: 'Next Cup', team_size: 1, start: '2026-01-24 19:30' });
    await enrol(world, players);
    await stand(players[2]);
    await elect(ann, players[2]);
    await start();
    expect(players.filter(inCouncil)).toEqual([bob, players[2]]);
  });

  describe('attacks', () => {
    it('one vote each, for a candidate, whatever is sent; signing up again adds none', async () => {
      await begin();
      const [ann, bob, cat] = players;
      await stand(ann);
      await stand(bob);
      const panel = await openElection(cat);
      const send = async (...values: string[]): Promise<string> =>
        (await cat.sendSelect(panel, `t:${id()}:ev`, values)).content;
      expect(await send(ann.id, bob.id)).toMatch(/not|unknown/i);
      expect(await send(cat.id)).toContain('does not stand');
      expect(await send('__proto__')).toContain('does not stand');
      await send(ann.id);
      await withdraw(world, cat);
      expect(await send(bob.id)).toContain('Enrol first');
      await enrol(world, [cat]);
      await send(bob.id);
      expect(activeTournament(world).meta.election?.votes).toEqual({ [cat.id]: bob.id });
    });

    it('sock puppets that do not play, and a vote for oneself, win nothing', async () => {
      await begin([...NAMES, 'mallory', 's1', 's2', 's3'], {}, 'as they are');
      const [ann, bob, cat, dan] = players;
      const [mallory, ...socks] = players.slice(5);
      await stand(mallory);
      await elect(mallory, mallory);
      for (const sock of socks) await elect(sock, mallory);
      await stand(ann);
      for (const voter of [bob, cat, dan]) await elect(voter, ann);
      await start(players.slice(0, 6));
      expect(winners()).toEqual([ann.id]);
      expect(inCouncil(mallory)).toBe(false);
    });

    it('standing again and again keeps no votes and gains no place', async () => {
      await begin();
      const [ann, bob, cat] = players;
      await stand(ann);
      await elect(bob, ann);
      await ann.click(await openElection(ann), 'Do not stand any more');
      await stand(cat);
      await stand(ann);
      expect(activeTournament(world).meta.election).toMatchObject({ votes: {} });
      await elect(bob, ann);
      await elect(ann, cat);
      await start();
      expect(winners()).toEqual([cat.id, ann.id]);
    });

    it('who is elected and then withdraws or leaves the server loses the seat', async () => {
      await begin([...NAMES, 'fay', 'gus']);
      const [ann, bob, cat] = players;
      for (const candidate of [ann, bob, cat]) await stand(candidate);
      await elect(ann, bob);
      await elect(bob, ann);
      await elect(cat, cat);
      await elect(players[3], cat);
      await start();
      expect(players.filter(inCouncil)).toEqual([ann, bob, cat]);
      const withdrawal = await ann.click(statusMessage(world), 'Withdraw');
      await ann.click(withdrawal.message!, /withdraw/i);
      bob.leaveGuild();
      await world.advance(6 * MINUTE);
      expect(councilChannel(world).permissionOverwrites.cache.has(ann.id)).toBe(false);
      expect(councilChannel(world).permissionOverwrites.cache.has(bob.id)).toBe(false);
      expect(inCouncil(cat)).toBe(true);
    });

    it('old buttons, of a tournament that is over, do nothing', async () => {
      await begin();
      const panel = await openElection(players[0]);
      const old = id();
      await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'x' } });
      await createTournament(world, { name: 'Next Cup', team_size: 1 });
      await enrol(world, players);
      for (const action of ['es', 'ew', 'em', 'mm', 'ev', 'mp', 'mv']) {
        expect((await players[0].sendClick(panel, `t:${old}:${action}`)).content).toContain(
          'Test Cup** is over (cancelled)',
        );
        expect((await players[0].sendSelect(panel, `t:${old}:${action}`, ['x'])).content).toContain(
          'Test Cup** is over (cancelled)',
        );
      }
      expect(activeTournament(world).meta.election).toBeUndefined();
    });

    it('a player cannot reach the tools of the council', async () => {
      await begin();
      await stand(players[0]);
      const answer = await players[1].sendClick(statusMessage(world), `t:${id()}:c_votes`);
      expect(answer.content).toMatch(/council/i);
      expect(auditPosts(world)).toEqual([]);
    });
  });

  it('a restart at any moment loses no vote and gives every seat exactly once', async () => {
    await begin();
    const [ann, bob] = players;
    await stand(ann);
    await world.restartBot({ kill: true });
    await elect(bob, ann);
    await startNow(world);
    await checkIn(world, players);
    // Discord refuses the overwrite at first; the bot dies before it works.
    const allow = world.discord.refuse('permissionOverwrites.edit');
    await passStart(world);
    expect(inCouncil(ann)).toBe(false);
    allow();
    await world.restartBot({ kill: true });
    await world.advance(TICK_MS + MINUTE);
    expect(inCouncil(ann)).toBe(true);
    expect(winners()).toEqual([ann.id]);
  });
});

it('the status message stays within the limits of Discord with everything on it', async () => {
  world = await startWithOneVote();
  players = world.players(...Array.from({ length: 60 }, (_, n) => `player-with-a-long-name-${n}`));
  await createTournament(world, { name: 'Test Cup', team_size: 2 });
  await enrol(world, players);
  for (let n = 0; n < 25; n++) {
    const form = await players[n].click(
      (await players[n].click(statusMessage(world), '👥 Team')).message!,
      'Make a team',
    );
    await players[n].submit(form, { name: `**${n}**`.padEnd(32, '_') });
    await stand(players[n]);
  }
  for (const [n, map] of ['dm_one', 'dm_two', 'ctf_one', 'ctf_two', 'ctf_three'].entries())
    await propose(players[n], map);
  // The emulator refuses what is over a limit.
  await world.advance(HOUR);
  expect(world.logs.error).toEqual([]);
  expect(statusFields(statusMessage(world))['Premade teams']).toMatch(/more/);
  // More than one menu holds: the others are on the next page.
  await stand(players[30]);
  const first = (await players[31].click(statusMessage(world), '🗳️ Council')).message!;
  expect(first.select().options).toHaveLength(25);
  const second = (await players[31].click(first, /More candidates/)).message!;
  expect(second.select().options.map((option) => option.value)).toEqual([players[30].id]);
  expect((await players[31].select(second, players[30].id)).content).toContain('Your vote is stored');
});

it('proposals of players who withdrew (and took their vote back) leave room for others', async () => {
  world = await startWithOneVote();
  const maps = Array.from({ length: 30 }, (_, n) => `map_${n}`);
  const meta = {
    phase: 'registration',
    startAt: 100,
    checkinOpensAt: 50,
    enrolments: Object.fromEntries(
      Array.from({ length: 30 }, (_, n) => [
        `p${n}`,
        { playerId: `p${n}`, status: n < 25 ? 'withdrawn' : 'enrolled', checkedInAt: 1 },
      ]),
    ),
    mapVote: { proposals: maps.slice(0, 25).map((map, n) => ({ map, by: `p${n}`, at: n })), votes: {} },
  } as never;
  const result = proposeMap(meta, 'p25', 'map_25', maps, 1);
  expect(result.ok).toBe(true);
  // As long as somebody votes for them they count, whoever proposed them.
  const votes = { p26: maps.slice(0, 25) };
  const full = { ...(meta as object), mapVote: { ...(meta as any).mapVote, votes } } as never;
  expect(proposeMap(full, 'p25', 'map_25', maps, 1)).toEqual({ ok: false, refusal: 'tooMany' });
  // A menu changes only the votes for the maps it offers.
  const more = {
    ...(full as any),
    phase: 'checkin',
    mapVote: { proposals: maps.map((map, n) => ({ map, by: `p${n}`, at: n })), votes },
  };
  expect(mapMenus(more).map(({ from, maps: offered }) => [from, offered.length])).toEqual([
    [0, 25],
    [25, 5],
  ]);
  const voted = voteMapsPure(more, 'p26', ['map_27'], 60, mapMenus(more)[1].maps);
  expect(voted.ok && voted.meta.mapVote!.votes.p26).toEqual([...maps.slice(0, 25), 'map_27']);
});
