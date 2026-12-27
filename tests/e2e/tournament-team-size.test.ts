/**
 * Another team size before the start: by hand from the console, or by the number of players when check-in opens. With the
 * queues of the production gCTF (1v1, 2v2 and 3v3, each with its own maps).
 */
import { writeFileSync } from 'node:fs';
import { DEFAULT_GAMEMODE_CONFIGS } from '../../src/bot';
import { tournamentImagesAvailable } from '../../src/tournament/image';
import { getFinalRanking } from '../../src/tournament/queries';
import { capacityRulesOf, settingsOf } from '../../src/tournament/service/render';
import { mapPoolFor } from '../../src/tournament/service/running';
import { GamemodeConfig } from '../../src/types';
import { CommandOptions, InteractionResult, ScriptedPlayer, World } from '../emulator';
import {
  appoint,
  auditPosts,
  consoleOf,
  decide,
  fillOpenPlace,
  openMenu,
  postWith,
  stateOf,
  undo,
} from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import { finishSolo, testFill } from './solo_helpers';
import {
  activeTournament,
  checkIn,
  CHECKIN_AT,
  createTournament,
  dmTexts,
  enrol,
  FIRST_MATCHES_AT,
  lastTournament,
  liveMatches,
  MINUTE,
  passStart,
  playMatch,
  playToEnd,
  startNow,
  START_AT,
  statusFields,
  statusMessage,
  TICK_MS,
  weeklyChannel,
  withdraw,
} from './tournament_helpers';
import { advanceTo, passClose, pickAll, pollMessage } from './weekly_helpers';

const GCTF = DEFAULT_GAMEMODE_CONFIGS.find(({ id }) => id === 'gctf') as GamemodeConfig;
const [POOL_2, POOL_3] = [mapPoolFor(GCTF, 2), mapPoolFor(GCTF, 3)];
/** The queues of the production gCTF under the name the helpers know. */
const gctf = (tournament: GamemodeConfig['tournament'] = {}): GamemodeConfig[] => [
  { ...GCTF, id: 'duel', pingRole: 'duel-lfg', tournament: { enabled: true, ...tournament } },
];

let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
const NAMES = Array.from({ length: 20 }, (_, index) => `n${String(index + 1).padStart(2, '0')}`);

const begin = async (
  count: number,
  options: CommandOptions = {},
  tournament: GamemodeConfig['tournament'] = {},
  extra: Partial<Parameters<typeof World.start>[0]> = {},
): Promise<void> => {
  world = await World.start({ gamemodes: gctf(tournament), ...extra });
  players = world.players(...NAMES.slice(0, count));
  await createTournament(world, { name: 'Test Cup', ...options });
  await enrol(world, players);
  judge = appoint(world, 'judge');
};
const open = (player: ScriptedPlayer): Promise<InteractionResult> => player.click(statusMessage(world), '👥 Team');
const make = async (player: ScriptedPlayer, name: string): Promise<InteractionResult> =>
  player.submit(await player.click((await open(player)).message!, 'Make a team'), { name });
const inviteTo = async (captain: ScriptedPlayer, player: ScriptedPlayer): Promise<InteractionResult> =>
  captain.selectUser((await open(captain)).message!, player);
const join = async (player: ScriptedPlayer, name: string): Promise<InteractionResult> =>
  player.click((await open(player)).message!, `Join ${name}`);
const teamUp = async (name: string, captain: ScriptedPlayer, ...mates: ScriptedPlayer[]): Promise<void> => {
  await make(captain, name);
  for (const mate of mates) {
    await inviteTo(captain, mate);
    await join(mate, name);
  }
};
const record = () => activeTournament(world).record;
const meta = () => lastTournament(world).meta;
const size = (): number => settingsOf(record()).teamSize;
const teamOf = (player: ScriptedPlayer): string | null => {
  const id = meta().enrolments[player.id]?.teamId;
  return id ? (meta().premade?.teams[id]?.name ?? null) : null;
};
const conversions = (): string[] =>
  weeklyChannel(world)
    .history.map(({ content }) => content)
    .filter((text) => text.startsWith('🔁'));
const id = (): string => activeTournament(world).record.id;

afterEach(() => world.dispose());

describe('by hand', () => {
  it('converts, says what follows, tells everybody, and Undo brings all of it back', async () => {
    await begin(13);
    await teamUp('Foxes', players[0], players[1]);
    await make(players[2], 'Solo');
    await inviteTo(players[2], players[3]);
    const before = JSON.stringify(meta().premade);
    expect([size(), settingsOf(record()).mapSelection.mode]).toEqual([2, 'ban']);

    const menu = await openMenu(world, judge, 'Team size');
    expect(menu.text).toContain('teams of 2, fixed');
    const panel = await openMenu(world, judge, 'Team size', '3');
    expect(panel.text).toContain('13 players signed up: 6 teams of 2, 4 teams of 3');
    expect(panel.text).toMatch(/Schedule: 4 teams/);
    // The bot falls back to teams of two only when it is automatic.
    expect(panel.text).toContain('**If fewer than 12 check in** (4 teams of 3), the tournament is cancelled');
    expect(panel.text).toContain('Only **Automatic** goes back to teams of 2');
    expect((await openMenu(world, judge, 'Team size', 'auto')).text).not.toContain('is cancelled when check-in closes');
    expect(panel.text).toContain('stay, with a free place: **Foxes**, **Solo**');
    expect(size()).toBe(2);
    await decide(world, judge, 'Team size', ['3']);

    expect(size()).toBe(3);
    expect(teamOf(players[1])).toBe('Foxes');
    expect(meta().premade!.teams.p2.invites).toHaveProperty(players[3].id);
    expect(conversions()).toHaveLength(1);
    expect(conversions()[0]).toContain('teams of 3** now (before: teams of 2)');
    await world.advance(TICK_MS);
    for (const mate of players.slice(0, 2)) {
      expect(dmTexts(mate).at(-1)).toMatch(/stays together and has 1 free place/);
    }
    expect(dmTexts(players[5]).join()).not.toContain('🔁');
    const panelText = (await open(players[0])).text;
    expect(panelText).toContain('Teams have **3 players**');
    expect(panelText).toContain('**Foxes** (2/3)');
    expect(panelText).toContain('The premade teams were kept');
    expect(statusFields(statusMessage(world)).Format).toContain('Teams of 3');
    expect(statusMessage(world).text).toContain('had teams of 2 before');
    expect((await join(players[3], 'Solo')).content).toContain('You are in **Solo**');

    // Another member of the council takes it back.
    const second = appoint(world, 'second');
    await undo(world, second, postWith(world, 'converted the tournament'));
    expect(size()).toBe(2);
    expect(conversions()).toHaveLength(2);
    expect(teamOf(players[3])).toBe('Solo');
    expect(JSON.parse(before).teams.p1).toEqual(meta().premade!.teams.p1);
    // The undo of the undo.
    await undo(world, judge, postWith(world, 'undid `m1`'));
    expect(size()).toBe(3);
    expect(world.logs.error).toEqual([]);
  });

  it('back to teams of two: the confirm step names the teams that are dissolved, and Undo brings them back', async () => {
    await begin(12, { team_size: 3 });
    await teamUp('Trio', players[0], players[1], players[2]);
    await teamUp('Duo', players[3], players[4]);
    const panel = await openMenu(world, judge, 'Team size', '2');
    expect(panel.text).toMatch(/dissolved\*\* \(more than 2 players\): \*\*Trio\*\*/);
    await decide(world, judge, 'Team size', ['2']);
    expect(players.slice(0, 5).map(teamOf)).toEqual([null, null, null, 'Duo', 'Duo']);
    await world.advance(TICK_MS);
    expect(dmTexts(players[1]).at(-1)).toMatch(/\*\*Trio\*\* had more players and was dissolved.*still signed up/);
    expect((await open(players[1])).text).toContain('1 premade team had too many players');
    // One of them finds another team, one leaves the tournament.
    await teamUp('New', players[1], players[6]);
    await withdraw(world, players[2]);
    const back = await undo(world, judge, postWith(world, 'converted the tournament'));
    expect(back.content).toContain('✅');
    expect(size()).toBe(3);
    expect([players[0], players[1], players[3], players[4]].map(teamOf)).toEqual(['Trio', 'New', 'Duo', 'Duo']);
    expect(meta().enrolments[players[2].id].status).toBe('withdrawn');
  });

  it('pool, selection and capacity follow the size both ways, up to the maps that are played', async () => {
    await begin(13);
    await decide(world, judge, 'Team size', ['3']);
    expect(settingsOf(record()).mapSelection).toEqual(GCTF.queues[2].mapSelection);
    expect(capacityRulesOf(record()).teamSize).toBe(3);
    expect(Object.values(meta().enrolments).filter(({ status }) => status === 'waitlisted')).toHaveLength(1);
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    expect(stateOf(world).teams.map((team) => team.players.length)).toEqual([3, 3, 3, 3]);
    expect(stateOf(world).standby).toHaveLength(1);
    const [match] = liveMatches(world);
    expect([match.red.length, match.blue.length]).toEqual([3, 3]);
    await playMatch(world, match, 'red');
    expect(POOL_3).toContain(match.doc().map);
    // The size is in the log now, and what the record says is the same.
    expect(stateOf(world).settings.base?.teamSize).toBe(3);
    expect(size()).toBe(3);
    const late = await judge.click(consoleOf(world), 'Settings');
    expect(late.text).not.toContain('Team size');
  });

  it('after an undo the maps are those of teams of two again', async () => {
    await begin(12);
    await decide(world, judge, 'Team size', ['3']);
    await undo(world, judge, postWith(world, 'converted the tournament'));
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    expect(stateOf(world).teams).toHaveLength(6);
    for (const match of liveMatches(world)) {
      await playMatch(world, match, 'red');
      expect(POOL_2).toContain(match.doc().map);
    }
  });

  it('a map selection the council chose stays with a conversion, and the undo of either leaves the other', async () => {
    await begin(12);
    await decide(world, judge, 'Settings', ['base', 'mapSelection', 'vote']);
    await decide(world, judge, 'Team size', ['3']);
    const now = () => [size(), settingsOf(record()).mapSelection.mode];
    expect(now()).toEqual([3, 'vote']);
    expect((await openMenu(world, judge, 'Settings', 'base', 'bestOf')).text).toBeDefined();
    await undo(world, judge, postWith(world, 'converted the tournament'));
    expect(now()).toEqual([2, 'vote']);
    await undo(world, judge, postWith(world, /changed .*settings|Map selection/i));
    expect(now()).toEqual([2, 'ban']);
  });

  it('is offered to nobody but the council, and not after the teams are drawn', async () => {
    await begin(12);
    const [mallory] = players;
    for (const action of ['c_size', 'c_size:3', 'c_size:auto']) {
      const reply = await mallory.sendClick(statusMessage(world), `t:${id()}:${action}`);
      expect(reply.text).toMatch(/council|do not|not/i);
    }
    // The steps of a menu that somebody else has open.
    const panel = await openMenu(world, judge, 'Team size', '3');
    const ids = panel.message!.buttons.map(({ customId }) => customId!);
    for (const customId of ids) await mallory.sendClick(statusMessage(world), customId);
    expect(size()).toBe(2);
    expect(meta().council?.actions ?? []).toEqual([]);

    await startNow(world);
    await checkIn(world, players);
    const stale = await openMenu(world, judge, 'Team size', '3');
    await passStart(world);
    expect((await judge.click(stale.message!, 'Confirm')).content).toContain('Nothing was changed');
    expect(stateOf(world).teams).toHaveLength(6);
  });

  it('two members of the council at once: one conversion, the other hears who was faster', async () => {
    await begin(12);
    const second = appoint(world, 'second');
    const [a, b] = [await openMenu(world, judge, 'Team size', '3'), await openMenu(world, second, 'Team size', '3')];
    const replies = await Promise.all([judge.click(a.message!, 'Confirm'), second.click(b.message!, 'Confirm')]);
    expect(replies.filter(({ content }) => content.startsWith('✅'))).toHaveLength(1);
    expect(replies.find(({ content }) => !content.startsWith('✅'))!.content).toMatch(/decided already by/);
    expect(meta().council!.actions).toHaveLength(1);
  });
});

describe('automatic', () => {
  const AUTO = { teamSizeMode: 'auto' as const };

  it('starts as 2v2 and becomes 3v3 when check-in opens with 12 players; the council can take that back for good', async () => {
    await begin(12, {}, AUTO);
    await teamUp('Foxes', players[0], players[1]);
    expect(size()).toBe(2);
    expect(statusFields(statusMessage(world)).Format).toContain('of 3 if at least 12 players are signed up');
    await advanceTo(world, CHECKIN_AT - MINUTE);
    expect(size()).toBe(2);
    await advanceTo(world, CHECKIN_AT + TICK_MS + MESSAGE_UPDATE_MS);
    expect(size()).toBe(3);
    expect(conversions()).toHaveLength(1);
    expect(conversions()[0]).toContain('12 players signed up when check-in opened');
    expect(teamOf(players[1])).toBe('Foxes');
    const post = postWith(world, 'converted the tournament');
    expect(post.content).toContain('the bot');
    await undo(world, judge, post);
    expect(size()).toBe(2);
    await checkIn(world, players);
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS + MESSAGE_UPDATE_MS);
    expect(stateOf(world).teams).toHaveLength(6);
    expect(conversions()).toHaveLength(2);
    expect(world.logs.error).toEqual([]);
  });

  it('goes back to 2v2 when check-in closes and too few are there', async () => {
    await begin(13, {}, AUTO);
    await teamUp('Foxes', players[0], players[1]);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await teamUp('Trio', players[2], players[3], players[4]);
    await checkIn(world, players.slice(0, 10));
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS + MESSAGE_UPDATE_MS);
    const state = stateOf(world);
    expect(state.settings.base?.teamSize).toBe(2);
    expect(state.teams.map((team) => team.players.length)).toEqual([2, 2, 2, 2, 2]);
    expect(state.teams.find(({ name }) => name === 'Foxes')!.players.sort()).toEqual(
      [players[0].id, players[1].id].sort(),
    );
    expect(conversions()).toHaveLength(2);
    expect(conversions()[1]).toContain('only 10 players checked in');
    expect(mapPoolFor(GCTF, 2)).toEqual(POOL_2);
    for (const match of liveMatches(world)) {
      await playMatch(world, match, 'red');
      expect(POOL_2).toContain(match.doc().map);
    }
    // Too late to take that back.
    const post = auditPosts(world)
      .filter(({ content }) => content.includes('converted the tournament'))
      .at(-1)!;
    expect((await judge.click(post, 'Undo')).text).toContain('The teams are drawn');
  });

  it('attack: enrolling and withdrawing around the opening flips nothing back and forth', async () => {
    await begin(12, {}, AUTO);
    const mallory = world.player('mallory');
    await advanceTo(world, CHECKIN_AT - TICK_MS);
    await withdraw(world, players[11]);
    await enrol(world, [mallory]);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    expect(size()).toBe(3);
    for (let round = 0; round < 3; round++) {
      await withdraw(world, mallory);
      await world.advance(TICK_MS);
      expect(size()).toBe(3);
      await enrol(world, [mallory]);
      await world.advance(TICK_MS);
      expect(size()).toBe(3);
    }
    expect(conversions()).toHaveLength(1);
    await withdraw(world, mallory);
    await checkIn(world, players.slice(0, 11));
    await advanceTo(world, FIRST_MATCHES_AT + 3 * TICK_MS);
    // Eleven are there: back once, and that is it.
    expect(conversions()).toHaveLength(2);
    expect(stateOf(world).teams).toHaveLength(5);
    await world.advance(5 * MINUTE);
    expect(conversions()).toHaveLength(2);
  });

  it('the twelfth player after the opening does not turn a 2v2 into something else', async () => {
    await begin(11, {}, AUTO);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await enrol(world, world.players('late1', 'late2'));
    await world.advance(2 * TICK_MS);
    expect(size()).toBe(2);
    expect(conversions()).toEqual([]);
  });

  it('a restart around the opening converts once', async () => {
    await begin(12, {}, AUTO);
    await advanceTo(world, CHECKIN_AT - 1000);
    await world.restartBot({ kill: true });
    await world.advance(2 * TICK_MS);
    expect(size()).toBe(3);
    await world.restartBot({ kill: true });
    await world.advance(2 * TICK_MS);
    expect(size()).toBe(3);
    expect(meta().council!.actions).toHaveLength(1);
    expect(conversions()).toHaveLength(1);
  });

  it('by hand it is fixed, and the bot leaves it alone; the council can hand it over again', async () => {
    await begin(12, {}, AUTO);
    await decide(world, judge, 'Team size', ['2']);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    expect(size()).toBe(2);
    await decide(world, judge, 'Team size', ['auto']);
    // Check-in is open: it is decided at once.
    expect(size()).toBe(3);
    expect(statusFields(statusMessage(world)).Format).toContain('of 2 if fewer than 12 players check in');
  });

  it('is an option of the command, and refused where it makes no sense', async () => {
    world = await World.start({ gamemodes: gctf() });
    const create = async (options: CommandOptions): Promise<string> => (await createTournament(world, options)).content;
    expect(await create({ team_size: 3, team_size_mode: 'auto' })).toContain('leave the team size out');
    expect(await create({ team_size_mode: 'auto' })).toContain('of 3 if at least 12 players');
    expect(meta().size).toEqual({ mode: 'auto' });
    await world.dispose();
    const [mode] = gctf();
    world = await World.start({ gamemodes: [{ ...mode, queues: mode.queues.slice(0, 2) }] });
    expect(await create({ team_size_mode: 'auto' })).toContain(
      'needs a queue for teams of two and one for teams of three',
    );
    await world.dispose();
    // Who types a size gets that size, whatever the gamemode says.
    world = await World.start({ gamemodes: gctf(AUTO) });
    expect(await create({ team_size: 3 })).toContain('Teams of 3, at least');
    expect(meta().size).toBeUndefined();
  });

  it('the weekly poll needs enough voters for teams of two, and says that it may become teams of three', async () => {
    world = await World.start({ gamemodes: gctf({ weekly: { enabled: true, teamSizeMode: 'auto' } }) });
    expect(pollMessage(world).text).toContain('teams of 2, or of 3 if there are enough players');
    expect(pollMessage(world).text).toContain('**8 players**');
    await pickAll(world, world.players(...NAMES.slice(0, 8)), 1);
    await passClose(world);
    expect(size()).toBe(2);
    expect(meta().size).toEqual({ mode: 'auto' });
  });
});

describe('premade teams while check-in is open', () => {
  it('are made, joined and left until the second the teams are drawn, also after a conversion, and not after it', async () => {
    await begin(12);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players);
    await decide(world, judge, 'Team size', ['3']);
    await advanceTo(world, START_AT + MINUTE);
    await teamUp('Late', players[0], players[1]);
    await advanceTo(world, FIRST_MATCHES_AT - 5000);
    await inviteTo(players[0], players[2]);
    const panel = await open(players[2]);
    const joined = await players[2].click(panel.message!, 'Join Late');
    expect(joined.content).toContain('You are in **Late**');
    const [stale, other] = [await open(players[0]), await open(players[5])];
    await advanceTo(world, FIRST_MATCHES_AT + 1000);
    expect((await players[0].click(stale.message!, 'Disband the team')).content).toMatch(
      /closed|over|started|any more/i,
    );
    expect(
      (await players[5].submit(await players[5].click(other.message!, 'Make a team'), { name: 'Too late' })).text,
    ).toMatch(/closed|over|started|any more/i);
    await world.advance(TICK_MS + MESSAGE_UPDATE_MS);
    const late = stateOf(world).teams.find(({ name }) => name === 'Late')!;
    expect(late.players.sort()).toEqual(
      players
        .slice(0, 3)
        .map((player) => player.id)
        .sort(),
    );
  });

  it('a pair is filled up with a single player and keeps its name', async () => {
    await begin(12, { team_size: 3 });
    await teamUp('Foxes', players[0], players[11]);
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    const foxes = stateOf(world).teams.find(({ name }) => name === 'Foxes')!;
    expect(foxes.players).toHaveLength(3);
    expect(foxes.players).toEqual(expect.arrayContaining([players[0].id, players[11].id]));
    await world.advance(TICK_MS);
    expect(dmTexts(world.playerById(foxes.players[2])).join()).toContain('Foxes');
  });

  it('attack: a panel from before the conversion cannot make a team larger than the teams are', async () => {
    await begin(12, { team_size: 3 });
    await teamUp('Foxes', players[0], players[1]);
    await inviteTo(players[0], players[2]);
    const [captain, invited] = [await open(players[0]), await open(players[2])];
    await decide(world, judge, 'Team size', ['2']);
    expect((await players[2].click(invited.message!, 'Join Foxes')).content).toContain('The team is complete');
    expect((await players[0].selectUser(captain.message!, players[3])).content).toContain('The team is complete');
    expect(players.slice(0, 4).map(teamOf)).toEqual(['Foxes', 'Foxes', null, null]);
  });

  it('attack: joining at the instant of a conversion is before it or after it, never both', async () => {
    await begin(12, { team_size: 3 });
    await teamUp('Foxes', players[0], players[1]);
    await inviteTo(players[0], players[2]);
    const invited = await open(players[2]);
    const panel = await openMenu(world, judge, 'Team size', '2');
    const gate = world.tournamentStore.pause('updateMeta');
    const joining = players[2].click(invited.message!, 'Join Foxes');
    await gate.reached;
    const converting = judge.click(panel.message!, 'Confirm');
    await world.advance(100);
    gate.release();
    expect((await joining).content).toContain('You are in **Foxes**');
    // The council was shown a conversion that dissolves nobody: it has to look again.
    expect((await converting).content).toContain('Nothing was changed');
    expect(size()).toBe(3);
    await decide(world, judge, 'Team size', ['2']);
    expect(players.slice(0, 3).map(teamOf)).toEqual([null, null, null]);
  });

  it('attack: a captain who holds a place with an invitation, or is alone, keeps nobody out', async () => {
    await begin(12);
    await make(players[0], 'Hostage');
    await inviteTo(players[0], world.player('ghost'));
    await decide(world, judge, 'Team size', ['3']);
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    expect(
      stateOf(world)
        .teams.flatMap((team) => team.players)
        .sort(),
    ).toEqual(players.map((p) => p.id).sort());
    expect(stateOf(world).teams.some(({ name }) => name === 'Hostage')).toBe(false);
  });
});

describe('the pictures of teams of three', () => {
  const real = tournamentImagesAvailable() ? it : it.skip;
  const HOSTILE = [
    'W'.repeat(32),
    '```\n@everyone',
    '\u202Eevil\u202C\u200B',
    'a\u0301\u0302\u0303\u0304'.repeat(6),
    '👩‍👩‍👧‍👦'.repeat(4),
    '   ',
    '**__~~|| [x](http://evil.example)',
    '<@&1> <#2>',
    '𝕯𝖗𝖆𝖌𝖔𝖓𝖘𝖑𝖆𝖞𝖊𝖗 𝖔𝖋 𝖙𝖍𝖊 𝕹𝖔𝖗𝖙𝖍',
  ];
  const rename = (): void =>
    HOSTILE.forEach((nickname, index) => {
      players[index].member!.nickname = nickname;
    });

  real('are drawn with any names, before the start and to the end', async () => {
    await begin(12, { team_size: 3 }, {}, { tournamentImages: 'real' });
    rename();
    await teamUp('W'.repeat(32), players[0], players[1]);
    await world.advance(5000);
    const save = (stage: string): void => {
      if (!process.env.SAVE_IMAGES) return;
      statusMessage(world).files.forEach(({ data }, index) =>
        writeFileSync(`${process.env.SAVE_IMAGES}/${stage}-${index}.png`, data),
      );
    };
    expect(statusMessage(world).fileNames).toEqual(['sign-ups.png', 'planned-bracket.png']);
    save('sign-ups');
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    await world.advance(5000);
    expect(statusMessage(world).fileNames).toEqual(['tournament.png']);
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(MINUTE);
    save('running');
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('team names made of three hostile names are plain, short and different', async () => {
    await begin(12, { team_size: 3 });
    rename();
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    const teams = stateOf(world).teams.map(({ name }) => name);
    expect(new Set(teams).size).toBe(4);
    for (const name of teams) {
      expect(name.length).toBeLessThanOrEqual(60);
      expect(name).not.toMatch(/[\n\u200B\u202A-\u202E`]/);
      // Every name that shows anything is in it.
      expect(name).toContain(' & ');
    }
  });

  it('the sign-up picture says who is in which team and how many it misses', async () => {
    await begin(12, { team_size: 3 });
    await teamUp('Foxes', players[0], players[1]);
    await world.advance(5000);
    const drawn = world.images.registrations.at(-1)!;
    expect(drawn.teams).toEqual([{ name: 'Foxes', detail: '2 of 3 · n01 & n02' }]);
    expect(drawn.footer).toContain('short teams are filled, the rest is drafted when check-in closes');
    expect(drawn.layoutPreview).toMatch(/^4 teams/);
  });
});

describe('a whole 3v3 tournament', () => {
  it('12 players, automatic: a restart, a replacement by the council, and the final ranking', async () => {
    await begin(13, {}, { teamSizeMode: 'auto' });
    await teamUp('Foxes', players[0], players[1]);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players);
    await world.restartBot({ kill: true });
    await advanceTo(world, FIRST_MATCHES_AT + 2 * TICK_MS + MESSAGE_UPDATE_MS);
    expect(stateOf(world).teams.map((team) => team.players.length)).toEqual([3, 3, 3, 3]);
    // Somebody leaves: the council brings the thirteenth player in.
    const [standby] = stateOf(world).standby;
    const quitter = players.find((player) => player.id !== standby)!;
    const team = stateOf(world).teams.find((candidate) => candidate.players.includes(quitter.id))!;
    const asked = await quitter.click(statusMessage(world), 'Withdraw');
    await quitter.click(asked.message!, asked.message!.buttons[0].label);
    await world.advance(TICK_MS);
    await fillOpenPlace(world, judge, world.playerById(standby).name);
    expect(stateOf(world).teams.find((candidate) => candidate.id === team.id)!.players).toContain(standby);
    await world.restartBot({ kill: true });
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    expect(getFinalRanking(stateOf(world))).toHaveLength(4);
    const maps = world.results({ tournamentId: lastTournament(world).record.id }).map(({ map }) => map);
    expect(maps.length).toBeGreaterThan(5);
    expect(maps.filter((map) => !POOL_3.includes(map as string))).toEqual([]);
    expect(world.logs.error).toEqual([]);
  });

  it('15 players, one real and 14 simulated: five teams of three to the end', async () => {
    world = await World.start({ gamemodes: gctf({ teamSizeMode: 'auto' }), testPlayers: true });
    const me = world.player('me');
    judge = appoint(world, 'judge');
    await createTournament(world, { name: 'Trial Cup', rated: false });
    await enrol(world, [me]);
    await testFill(world, { count: 14 });
    await startNow(world);
    expect(size()).toBe(3);
    await checkIn(world, [me]);
    await passStart(world);
    expect(stateOf(world).teams.map((team) => team.players.length)).toEqual([3, 3, 3, 3, 3]);
    await finishSolo({ world, me, judge });
    expect(lastTournament(world).record.status).toBe('completed');
    expect(world.logs.error).toEqual([]);
  });
});
