/** Premade teams: the panel behind the Team button, invitations, the start, the council, and who tries to abuse it. */
import { PermissionFlagsBits } from 'discord.js';
import { ordinal } from 'openskill';
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, decide, postWith, undo } from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  activeTournament,
  checkIn,
  coreState,
  createTournament,
  dmTexts,
  enrol,
  lastTournament,
  MINUTE,
  passStart,
  roster,
  startNow,
  statusFields,
  statusMessage,
  weeklyChannel,
} from './tournament_helpers';

let world: World;
let players: ScriptedPlayer[];

const begin = async (names: string[], options = {}, gamemodes = TEST_GAMEMODES): Promise<void> => {
  world = await World.start({ gamemodes });
  players = world.players(...names);
  await createTournament(world, { name: 'Test Cup', team_size: 2, ...options });
  await enrol(world, players);
};
const open = (player: ScriptedPlayer): Promise<InteractionResult> => player.click(statusMessage(world), '👥 Team');
const make = async (player: ScriptedPlayer, name: string): Promise<InteractionResult> =>
  player.submit(await player.click((await open(player)).message!, 'Make a team'), { name });
const inviteTo = async (captain: ScriptedPlayer, player: ScriptedPlayer): Promise<InteractionResult> =>
  captain.selectUser((await open(captain)).message!, player);
const join = async (player: ScriptedPlayer, name: string): Promise<InteractionResult> =>
  player.click((await open(player)).message!, `Join ${name}`);
const pairUp = async (captain: ScriptedPlayer, player: ScriptedPlayer, name: string): Promise<void> => {
  await make(captain, name);
  await inviteTo(captain, player);
  await join(player, name);
};
const teams = () => Object.values(activeTournament(world).meta.premade?.teams ?? {});

afterEach(() => world.dispose());

it('a player makes a team, invites somebody who is not signed up, and they join by button', async () => {
  await begin(['ann', 'bob']);
  const [ann] = players;
  const gus = world.player('gus');
  expect((await make(ann, 'Night Shift')).content).toContain('Your team **Night Shift** is there');
  expect((await inviteTo(ann, gus)).content).toContain(`${gus.mention} is invited.`);
  expect(dmTexts(gus)).toHaveLength(1);
  expect(dmTexts(gus)[0]).toContain('invites you to the team **Night Shift**');
  expect((await join(gus, 'Night Shift')).content).toContain('You are in **Night Shift**');
  expect(roster(world).in).toEqual(['ann', 'gus']);
  expect(dmTexts(ann).join()).toContain(`${gus.mention} joined your team`);
  await world.advance(MESSAGE_UPDATE_MS);
  expect(statusFields(statusMessage(world))['Premade teams']).toBe(
    `👥 **Night Shift** (2/2): ${ann.mention} ${gus.mention}`,
  );
  expect(world.logs.error).toEqual([]);
});

it('the panel is edited in place, and nobody else sees it', async () => {
  await begin(['ann', 'bob']);
  const panel = await open(players[0]);
  expect(panel.message!.ephemeral).toBe(true);
  await players[0].submit(await players[0].click(panel.message!, 'Make a team'), { name: 'A' });
  expect(panel.message!.content).toContain('Your team: **A** (1/2)');
  await players[0].click(panel.message!, 'Disband the team');
  expect(panel.message!.content).toContain('**A** is disbanded');
  expect(teams()).toEqual([]);
  expect(roster(world).in).toEqual(['ann', 'bob']);
});

it('complete checked-in teams stay together at the start, everybody else is drafted', async () => {
  await begin(['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal']);
  const [ann, bob, cat, dan, eve, fay] = players;
  await pairUp(ann, fay, 'Night Shift');
  await pairUp(bob, cat, 'Slackers');
  await make(dan, 'Alone');
  await inviteTo(dan, eve);
  await startNow(world);
  // One of the Slackers does not come; the other one is not lost.
  await checkIn(
    world,
    players.filter((player) => player !== cat),
  );
  await passStart(world);
  const state = coreState(lastTournament(world));
  // 7 checked in: one team of 2 stays, 5 others give two teams and one on standby, which is too few of 4.
  expect(state.teams).toEqual([]);
  expect(lastTournament(world).meta.cancellation?.reason).toMatch(/3 teams/);
  await world.dispose();

  await begin(['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal', 'ida', 'jon']);
  await pairUp(players[0], players[9], 'Night Shift');
  await pairUp(players[1], players[2], 'Slackers');
  await startNow(world);
  await checkIn(
    world,
    players.filter((player) => player.name !== 'cat'),
  );
  await passStart(world);
  const started = coreState(lastTournament(world));
  const named = started.teams.find((team) => team.name === 'Night Shift');
  expect(named?.players.sort()).toEqual([players[0].id, players[9].id].sort());
  expect(started.teams.some((team) => team.name === 'Slackers')).toBe(false);
  expect(started.teams).toHaveLength(4);
  expect(started.teams.flatMap((team) => team.players)).toContain(players[1].id);
  // Never torn apart although jon signed up last: the odd one out is somebody without a team.
  expect(started.standby).toEqual([players[8].id]);
});

it('the council dissolves a team, another member undoes that, and that can be undone, too', async () => {
  await begin(['ann', 'bob']);
  const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
  await pairUp(players[0], players[1], 'Rude Name');
  await decide(world, judge, 'Players & teams', ['Team Rude Name']);
  expect(teams()).toEqual([]);
  expect(roster(world).in).toEqual(['ann', 'bob']);
  const post = postWith(world, 'dissolved the team **Rude Name**');
  await undo(world, deputy, post);
  expect(teams()).toMatchObject([{ name: 'Rude Name', captain: players[0].id }]);
  await undo(world, judge, postWith(world, /undid `m1`/));
  expect(teams()).toEqual([]);
});

it('a removed player gets the team back when the removal is undone', async () => {
  await begin(['ann', 'bob']);
  const judge = appoint(world, 'judge');
  await pairUp(players[0], players[1], 'Night Shift');
  await decide(world, judge, 'Players & teams', ['ann', 'Remove: banned']);
  expect(teams()).toMatchObject([{ captain: players[1].id }]);
  await undo(world, judge, postWith(world, 'removed'));
  expect(teams()).toMatchObject([{ captain: players[0].id }]);
});

it('the council switches premade teams off before the start: the button goes and everybody is drafted', async () => {
  await begin(['ann', 'bob']);
  const judge = appoint(world, 'judge');
  const panel = await open(players[0]);
  await decide(world, judge, 'Settings', ['whole tournament', 'premade teams', 'off']);
  await world.advance(MESSAGE_UPDATE_MS);
  expect(statusMessage(world).findButton('👥 Team')).toBeUndefined();
  const form = await players[0].click(panel.message!, 'Make a team');
  expect((await players[0].submit(form, { name: 'A' })).content).toMatch(/switched off/);
  expect(teams()).toEqual([]);
});

describe('attacks', () => {
  it('names with mentions, markdown, links or tricks do no harm; those that show nothing are refused', async () => {
    await begin(['ann', 'bob']);
    const [ann, bob] = players;
    expect((await make(ann, '\u200b\u2060 \u202e')).content).toContain('at least one letter');
    expect(
      (
        await ann.sendModal(weeklyChannel(world), `t:${activeTournament(world).record.id}:tn`, {
          name: 'x'.repeat(500),
        })
      ).content,
    ).toContain('at most 32');
    await make(ann, '@everyone **[x](//a.b)`');
    await world.advance(MESSAGE_UPDATE_MS);
    const field = statusFields(statusMessage(world))['Premade teams'];
    expect(field).not.toMatch(/@everyone|[^\\]\*\*\[|a\.b/);
    await inviteTo(ann, bob);
    expect(dmTexts(bob).join()).not.toMatch(/@everyone|a\.b/);
  });

  it('bots, strangers, members who cannot see the channel, and nonsense are not invited', async () => {
    await begin(['ann', 'bob']);
    const [ann] = players;
    await make(ann, 'A');
    const panel = (await open(ann)).message!;
    expect((await ann.selectUser(panel, world.player('robot', { bot: true }))).content).toMatch(/is a bot/);
    const gone = world.player('gone');
    gone.leaveGuild();
    expect((await ann.selectUser(panel, gone)).content).toMatch(/not in the server/);
    const blind = world.player('blind');
    world.discord.setOverwriteManually(weeklyChannel(world), blind.user, { deny: PermissionFlagsBits.ViewChannel });
    expect((await ann.selectUser(panel, blind)).content).toMatch(/cannot see the channel/);
    const id = activeTournament(world).record.id;
    for (const values of [[], ['__proto__'], ['1'.repeat(200)]]) {
      expect((await ann.sendUserSelect(panel, `t:${id}:ti`, values)).content).toMatch(/could not be looked up/);
    }
    expect(teams()).toMatchObject([{ invites: {} }]);
    expect(dmTexts(blind)).toEqual([]);
  });

  it('nobody joins without an invitation, acts for a team they do not lead, or uses an old button', async () => {
    await begin(['ann', 'bob', 'mallory']);
    const [ann, bob, mallory] = players;
    await pairUp(ann, bob, 'A');
    const id = activeTournament(world).record.id;
    const status = statusMessage(world);
    const before = JSON.stringify(activeTournament(world).meta.premade);
    for (const [action, answer] of [
      ['ta:p1', /not open any more/],
      ['ta:p99', /not open any more/],
      ['ta', /not open any more/],
      ['td:p1', /not open any more/],
      [`tk:${bob.id}`, /in no team/],
      ['tx', /in no team/],
      ['tl', /in no team/],
    ] as const) {
      expect((await mallory.sendClick(status, `t:${id}:${action}`)).content).toMatch(answer);
    }
    expect((await bob.sendClick(status, `t:${id}:tk:${ann.id}`)).content).toMatch(/Only the captain/);
    expect((await mallory.sendUserSelect(status, `t:${id}:ti`, [ann.id])).content).toMatch(/Only the captain/);
    expect(JSON.stringify(activeTournament(world).meta.premade)).toBe(before);

    // The panel of last week's tournament.
    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'x' } });
    expect((await ann.sendClick(status, `t:${id}:tm`)).content).toMatch(/cancelled/);
    await createTournament(world, { name: 'Next Cup' });
    expect((await ann.sendClick(status, `t:${id}:tl`)).content).toMatch(/cancelled/);
    expect((await ann.sendClick(status, `t:${id}:tc`)).modal).toBeNull();
  });

  it('two invited players race for the last place: one gets it, the other is not signed up by accident', async () => {
    await begin(['ann']);
    const [bob, cat] = world.players('bob', 'cat');
    await make(players[0], 'A');
    await inviteTo(players[0], bob);
    await inviteTo(players[0], cat);
    const [one, two] = [(await open(bob)).message!, (await open(cat)).message!];
    const answers = await Promise.all([bob.click(one, 'Join A'), cat.click(two, 'Join A')]);
    expect(answers.filter((answer) => answer.content.includes('You are in **A**'))).toHaveLength(1);
    expect(Object.keys(activeTournament(world).meta.enrolments)).toHaveLength(2);
  });

  it('a member who never checks in is taken out by the captain, who fills the place in time', async () => {
    await begin(['ann', 'troll', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal']);
    const [ann, troll, cat] = players;
    await pairUp(ann, troll, 'A');
    await startNow(world);
    await ann.click((await open(ann)).message!, 'Take out troll');
    await inviteTo(ann, cat);
    await join(cat, 'A');
    await withoutTroll();
    async function withoutTroll(): Promise<void> {
      await world.player('ida').click(statusMessage(world), 'Enrol');
      await checkIn(world, [...players.filter((player) => player !== troll), world.player('ida')]);
      await passStart(world);
    }
    const team = coreState(lastTournament(world)).teams.find((candidate) => candidate.name === 'A');
    expect(team?.players.sort()).toEqual([ann.id, cat.id].sort());
  });

  it('nothing can be changed after check-in closed, and a restart loses nothing before', async () => {
    await begin(['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal']);
    await make(players[0], 'A');
    await inviteTo(players[0], players[1]);
    const panel = (await open(players[1])).message!;
    await world.restartBot({ kill: true });
    expect((await players[1].click(panel, 'Join A')).content).toContain('You are in **A**');
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    expect((await players[1].click(panel, 'Leave the team', { force: true })).content).toMatch(/cannot be changed/);
    expect(coreState(lastTournament(world)).teams.map((team) => team.name)).toContain('A');
  });
});

describe('invitations', () => {
  it('who declines can be invited again, and the captain takes an open one back', async () => {
    await begin(['ann', 'bob']);
    const [ann] = players;
    const [gus, hal, ida] = world.players('gus', 'hal', 'ida');
    await make(ann, 'Night Shift');
    await inviteTo(ann, gus);
    await gus.click((await open(gus)).message!, 'Decline Night Shift');
    expect((await inviteTo(ann, gus)).content).toContain(`${gus.mention} is invited.`);
    expect(dmTexts(gus)).toHaveLength(2);
    await inviteTo(ann, hal);
    const refused = await inviteTo(ann, ida);
    expect(refused.content).toContain('as many open invitations as a team has players');
    expect(dmTexts(ida)).toEqual([]);

    const stale = await open(hal);
    const revoked = await ann.click((await open(ann)).message!, /Take back.*hal/);
    expect(revoked.content).toContain(`The invitation of ${hal.mention} is taken back`);
    expect((await hal.click(stale.message!, 'Join Night Shift')).content).toContain('not open any more');
    expect((await inviteTo(ann, ida)).content).toContain('is invited');
    expect((await join(gus, 'Night Shift')).content).toContain('You are in **Night Shift**');
    expect(world.logs.error).toEqual([]);
  });

  it('attack: inviting and taking back without end reaches nobody more than three times', async () => {
    await begin(['mallory', 'bob']);
    const [mallory] = players;
    const target = world.player('target');
    await make(mallory, 'Spam');
    for (let n = 0; n < 6; n++) {
      await inviteTo(mallory, target);
      await mallory.sendClick(statusMessage(world), `t:${activeTournament(world).record.id}:tr:${target.id}`);
    }
    expect(dmTexts(target)).toHaveLength(3);
    expect((await inviteTo(mallory, target)).content).toContain('3 times');
  });

  it('attack: nobody but the captain takes an invitation back, whatever they send', async () => {
    await begin(['ann', 'bob', 'mallory']);
    const [ann, bob, mallory] = players;
    await make(ann, 'Night Shift');
    await inviteTo(ann, bob);
    await make(mallory, 'Other');
    const forged = `t:${activeTournament(world).record.id}:tr:${bob.id}`;
    for (const player of [mallory, bob]) await player.sendClick(statusMessage(world), forged);
    for (const arg of ['', ':__proto__', ':p1']) {
      await ann.sendClick(statusMessage(world), `t:${activeTournament(world).record.id}:tr${arg}`);
    }
    expect(Object.keys(teams()[0].invites)).toEqual([bob.id]);
  });
});

describe('strength and places', () => {
  /** The newest rating of a player as the queue has stored it. */
  const rate = (player: ScriptedPlayer, mu: number, sigma: number, { gamemode = 'duel', daysAgo = 0 } = {}) => {
    const value = { mu, sigma };
    const rows = [
      {
        player: player.id,
        gamemode,
        matchId: `${gamemode}-${player.id}`,
        date: new Date(Date.now() - daysAgo * 24 * 60 * MINUTE),
        before: value,
        after: value,
        ordinalBefore: ordinal(value),
        ordinalAfter: ordinal(value),
        ordinalDiff: 0,
      },
    ];
    return world.drive((world as any).db.models.Rating.insertMany(rows));
  };

  it('all teams are seeded by the ratings the queue matchmaking uses now, premade and drafted alike', async () => {
    await begin(['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal']);
    const [ann, bob, cat, dan, eve, fay, gus, hal] = players;
    await pairUp(ann, bob, 'Strong');
    await pairUp(cat, dan, 'Weak');
    await rate(ann, 40, 2);
    await rate(bob, 38, 2);
    await rate(cat, 12, 3);
    await rate(dan, 11, 3);
    // Away for half a year: what counts is the rating after the decay, as in the queue.
    await rate(eve, 30, 2, { daysAgo: 180 });
    await rate(fay, 28, 2);
    await rate(gus, 26, 2);
    // Good in another gamemode, new in this one: a newcomer.
    await rate(hal, 45, 1, { gamemode: 'arena' });
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);

    // The same class, made for the same gamemode, as the one that builds the teams of a queue match.
    const queue = (world.bot!.getTournamentBridge('duel') as any).options.ratingService;
    const current = new Map<string, number>();
    for (const { id } of players) current.set(id, ordinal(await world.drive(queue.getPlayerRating(id))));
    expect(current.get(hal.id)).toBeCloseTo(0);
    expect(current.get(eve.id)).toBeLessThan(ordinal({ mu: 30, sigma: 2 }));
    const { teams: started } = coreState(lastTournament(world));
    expect(started).toHaveLength(4);
    for (const team of started) {
      expect(team.rating).toBeCloseTo(team.players.reduce((sum, id) => sum + current.get(id)!, 0));
    }
    const bySeed = [...started].sort((a, b) => a.seed - b.seed);
    expect(bySeed.map(({ rating }) => rating)).toEqual(started.map(({ rating }) => rating).sort((a, b) => b! - a!));
    expect(bySeed[0].name).toBe('Strong');
    expect(bySeed[3].name).toBe('Weak');
  });

  it('who finds no place in a team is on standby, in the order of the sign-ups, with or without a team of one', async () => {
    const names = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal', 'ida', 'jon', 'kim'];
    await begin(names, {}, [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxTeams: 4 } } } }]);
    // The last two are a team: they stay together, so two others are left over.
    await pairUp(players[9], players[10], 'Late Pair');
    await make(players[8], 'Alone');
    await startNow(world);
    // The order of the check-ins does not matter.
    await checkIn(world, [...players].reverse());
    await passStart(world);
    const state = coreState(lastTournament(world));
    const playing = new Set(state.teams.flatMap((team) => team.players));
    const left = players.filter(({ id }) => !playing.has(id)).map(({ id }) => id);
    expect(state.teams).toHaveLength(4);
    expect(left).toHaveLength(3);
    expect(state.standby).toEqual(left);
    for (const [index, id] of left.entries()) {
      expect(dmTexts(world.playerById(id)).some((text) => text.includes(`**standby** (place ${index + 1})`))).toBe(
        true,
      );
    }
  });
});

it('a team of 8: every invitation and every member can be reached by its captain', async () => {
  const names = Array.from({ length: 8 }, (_, index) => `p${index + 1}`);
  await begin(names, { team_size: 8 });
  const [ann, ...others] = players;
  await make(ann, 'Night Shift');
  for (const other of others) await inviteTo(ann, other);
  const menu = async (action: RegExp) => {
    const { message } = await open(ann);
    const found = message!.selects.find(({ customId }) => action.test(customId))!;
    return { message: message!, found, labels: found.options.map(({ label }) => label) };
  };
  const invitations = await menu(/:tr$/);
  expect(invitations.labels).toEqual(others.map(({ name }) => `Take back: invitation of ${name}`));
  await ann.sendSelect(invitations.message, invitations.found.customId, [others[6].id]);
  expect((await menu(/:tr$/)).labels).toHaveLength(6);
  await inviteTo(ann, others[6]);
  for (const other of others) await join(other, 'Night Shift');
  const members = await menu(/:tk$/);
  expect(members.labels).toEqual(others.map(({ name }) => `Take out ${name}`));
  await ann.sendSelect(members.message, members.found.customId, [others[6].id]);
  expect((await open(ann)).content).toContain('(7/8)');
  expect((await open(ann)).content).not.toContain(others[6].mention);
});
