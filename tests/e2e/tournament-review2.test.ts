/**
 * What the second independent review of the running tournament found, as regression tests (its repros asserted the bad
 * behaviour, these assert the rule that replaced it), the rules that came with the fixes, and a player who tries to
 * turn those rules against the others. The labels (A1, D2, ...) are the ones of the review.
 */
import { getPhase, totalRounds } from '../../src/tournament/queries';
import { revertEvent } from '../../src/tournament/commands';
import { appendToLog } from '../../src/tournament/service/core_log';
import type { EventOf, EventType } from '../../src/tournament/types';
import type { GamemodeConfig } from '../../src/types';
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World, WorldOptions } from '../emulator';
import { discordError } from '../emulator/discord';
import { confirmMenu, decide, fillOpenPlace, postWith } from './council_helpers';
import { joinQueue, matchOf, MESSAGE_UPDATE_MS } from './helpers';
import {
  RESULT_STAYS_MS,
  activeTournament,
  checkIn,
  CLOSE_MS,
  coreState,
  councilChannel,
  createTournament,
  dmTexts,
  enrol,
  lastTournament,
  liveMatches,
  liveMatchOf,
  MINUTE,
  NOW,
  passStart,
  playMatch,
  playToEnd,
  queueBlockOf,
  readyMatch,
  runTournament,
  service,
  startNow,
  statusMessage,
  TICK_MS,
  TOURNAMENT_READY_MS,
  TournamentMatch,
  voteWinner,
  weeklyChannel,
} from './tournament_helpers';

const GUILD_CATEGORY = 4;
const VOICE = 2;

let world: World;
let players: ScriptedPlayer[];

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const withExtra = (extra: Record<string, unknown>): GamemodeConfig[] => [
  { ...TEST_GAMEMODES[0], tournament: { settings: { base: { extra } } } },
];

async function start(count: number, options: WorldOptions = {}): Promise<void> {
  world = await World.start(options);
  players = world.players(...names(count));
}

/** Everybody is checked in; the start is still to come. */
async function prepare(count: number, teamSize = 2, options: WorldOptions = {}, rated = false): Promise<void> {
  await start(count, options);
  await createTournament(world, { name: 'Cup', team_size: teamSize, rated });
  await enrol(world, players);
  await startNow(world);
  await checkIn(world, players);
}

async function run(count: number, teamSize = 2, options: WorldOptions = {}, rated = false): Promise<void> {
  await start(count, options);
  await runTournament(world, players, { options: { name: 'Cup', team_size: teamSize, rated } });
}

const events = <T extends EventType>(type: T): EventOf<T>[] =>
  lastTournament(world).events.filter((event) => event.type === type) as EventOf<T>[];
const state = () => coreState(lastTournament(world));
const council = (part = ''): string[] =>
  councilChannel(world)
    .history.map((message) => message.content)
    .filter((content) => content.includes(part));
const alerts = (part: string): number =>
  world.channel('bot-alerts').history.filter((message) => message.content.includes(part)).length;
const links = (player: ScriptedPlayer): string[] =>
  dmTexts(player).filter((text) => /<#\d+>/.test(text) && /match/i.test(text));
const categories = () =>
  [...world.discord.guild.channels.cache.values()].filter(
    (channel) => (channel.type as number) === GUILD_CATEGORY && channel.name === 'Cup',
  );
const teamOf = (player: ScriptedPlayer) => state().teams.find((team) => team.players.includes(player.id));
const encounterOf = (match: TournamentMatch) => state().encounters[match.encounterId];

async function drop(player: ScriptedPlayer): Promise<InteractionResult> {
  const question = await player.click(statusMessage(world), 'Withdraw');
  return question.message?.components.length ? player.click(question.message, 'Yes, withdraw me') : question;
}

async function nextMatches(): Promise<TournamentMatch[]> {
  for (let tick = 0; tick < 60; tick++) {
    const matches = liveMatches(world);
    if (matches.length > 0) return matches;
    await world.advance(TICK_MS);
  }
  throw new Error('No match appears');
}

async function toTheFinal(): Promise<TournamentMatch> {
  for (let guard = 0; guard < 10; guard++) {
    const matches = await nextMatches();
    if (state().final) return matches[0];
    for (const match of matches) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
  }
  throw new Error('There is no final');
}

/** Every other match of the round is played, so that nobody in it is absent. */
async function playOthers(match: TournamentMatch): Promise<void> {
  for (const other of liveMatches(world)) if (other.id !== match.id) await playMatch(world, other, 'red');
}

/** Everybody but these readies up, and the time runs out. */
async function letTimeOut(match: TournamentMatch, ...absent: ScriptedPlayer[]): Promise<void> {
  for (const player of match.players) if (!absent.includes(player)) await player.clickIn(match.channel, 'Ready Up!');
  await world.advance(TOURNAMENT_READY_MS + MESSAGE_UPDATE_MS);
}

/** The council takes an event back (stage 3 has a button for it). */
async function revert(eventId: string): Promise<void> {
  await appendToLog(
    service(world)['store'],
    activeTournament(world).record.id,
    (current) => {
      const command = revertEvent(current, { eventId }, { now: Date.now(), actor: 'council', role: 'council' });
      if (!command.ok) throw new Error(command.error.message);
      return command.events;
    },
    (record) => ({ status: record.status, phase: record.phase, updatedAt: Date.now() }),
  );
}

afterEach(() => world.dispose());

describe('a match that cannot be created (D2)', () => {
  it('D2 voice channels: few attempts with growing waits, one alert, no DM about it', async () => {
    await prepare(8);
    const at: number[] = [];
    const allow = world.discord.refuse('channels.create', (options) => {
      if (options.type !== VOICE || !/^Cup R1 M1 /.test(options.name)) return false;
      at.push(Date.now());
      return true;
    });
    await passStart(world);
    const other = liveMatches(world);
    expect(other).toHaveLength(1);
    await world.advance(20 * MINUTE);

    const waits = at.slice(1).map((time, index) => Math.round((time - at[index]) / 1000));
    expect(waits.slice(0, 5)).toEqual([30, 60, 120, 300, 300]);
    expect(waits.slice(5).every((wait) => wait === 300)).toBe(true);
    expect(council('could not be created')).toHaveLength(1);
    // Nobody was sent to a match that does not exist, nobody is stuck in one, nothing is left behind.
    const waiting = players.filter((player) => !other[0].players.includes(player));
    expect(waiting.flatMap(links)).toEqual([]);
    for (const player of waiting) expect(world.playerDoc(player)?.currentMatch ?? null).toBeNull();
    expect(world.channels().filter((channel) => /-r1-m1|^Cup R1 M1/.test(channel.name))).toEqual([]);
    expect(events('noShowRecorded').filter((event) => waiting.some((player) => player.id === event.playerId))).toEqual(
      [],
    );

    allow();
    await world.advance(5 * MINUTE + TICK_MS);
    for (const player of waiting) {
      expect(liveMatchOf(world, player)).toBeTruthy();
      expect(links(player)).toHaveLength(1);
    }
  });

  it('a game that starts again (the administrator cancelled the match) sends no second DM', async () => {
    await run(8);
    const [match] = liveMatches(world);
    const reply = await world.admin().slash('match_cancel', {
      in: weeklyChannel(world),
      options: { match: match.id.slice(0, 8) },
    });
    // 18: not "can queue again right away".
    expect(reply.content).toContain('stay out of the queues');
    await world.advance(CLOSE_MS + TICK_MS);
    const again = liveMatches(world).find((candidate) => candidate.encounterId === match.encounterId)!;
    expect(again.id).not.toBe(match.id);
    for (const player of match.players) expect(links(player)).toHaveLength(1);
  });

  it('D2b more matches than fit into a category (50 channels): a second one, stored, and both removed', async () => {
    await prepare(36, 1);
    await passStart(world);
    expect(liveMatches(world)).toHaveLength(18);
    const { channels } = activeTournament(world).meta;
    expect(channels.extraMatchCategoryIds).toHaveLength(1);
    expect(categories().map((category) => category.id)).toEqual([
      channels.matchCategoryId,
      ...channels.extraMatchCategoryIds!,
    ]);
    expect(council('could not be created')).toEqual([]);
    // The ids survive the tick that syncs the channel ids, and a restart.
    world.discord.deleteChannelManually(world.channels().find((channel) => channel.name === 'Weekly Lounge')!);
    await world.advance(TICK_MS);
    await world.restartBot();
    expect(activeTournament(world).meta.channels.extraMatchCategoryIds).toEqual(channels.extraMatchCategoryIds);
    await world.advance(MESSAGE_UPDATE_MS);

    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'enough' } });
    await world.advance(CLOSE_MS + TICK_MS);
    expect(categories()).toEqual([]);
    expect(lastTournament(world).meta.channels).not.toHaveProperty('extraMatchCategoryIds');
  });

  it('maxParallelEncounters limits the matches at a time', async () => {
    await run(8, 1, {
      gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxParallelEncounters: 2 } } } }],
    });
    expect(liveMatches(world)).toHaveLength(2);
    await playMatch(world, liveMatches(world)[0], 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    expect(liveMatches(world)).toHaveLength(2);
  });

  it('D9 the id of the category cannot be stored: the same category is used until it can be', async () => {
    await prepare(8);
    const store = service(world)['store'];
    const updateMeta = store.updateMeta.bind(store);
    let failures = 5;
    store.updateMeta = async (id, version, meta, at) => {
      if ((meta as any).channels?.matchCategoryId && failures-- > 0) throw new Error('store down');
      return updateMeta(id, version, meta, at);
    };
    await passStart(world);
    expect(categories()).toHaveLength(1);
    await world.advance(5 * MINUTE);
    expect(failures).toBeLessThanOrEqual(0);
    expect(liveMatches(world)).toHaveLength(2);
    expect(categories().map((category) => category.id)).toEqual([
      activeTournament(world).meta.channels.matchCategoryId,
    ]);
  });
});

describe('the ready-up message cannot be sent (D1)', () => {
  it('once: it is sent again, and the time to ready up starts with it', async () => {
    await prepare(8);
    let refused = 0;
    world.discord.refuse('channel.send', (channel) => /-r1-m1$/.test(channel.name) && refused++ === 0);
    await passStart(world);
    await world.advance(5000);
    const [match] = liveMatches(world);
    expect(refused).toBeGreaterThan(1);
    await playMatch(world, match, 'red');
    expect(events('gameReported')).toHaveLength(1);
    expect(events('noShowRecorded')).toEqual([]);
  });

  it('at all: nobody forfeits, the match is taken back and tried again later', async () => {
    await prepare(8);
    const allow = world.discord.refuse('channel.send', (channel) => /-r1-m1$/.test(channel.name));
    await passStart(world);
    await world.advance(2 * TOURNAMENT_READY_MS);
    expect(events('noShowRecorded').filter((event) => event.encounterId?.endsWith('r1m1'))).toEqual([]);
    expect(events('encounterForfeited').filter((event) => event.encounterId.endsWith('r1m1'))).toEqual([]);
    allow();
    await world.advance(5 * MINUTE + TICK_MS);
    expect(liveMatches(world).map((match) => match.channel.name)).toContain('duel-cup-r1-m1');
  });
});

describe('a player withdraws while the game is played (A1)', () => {
  it('A1 the game goes on and is decided by the votes; who gets the place plays from the next game', async () => {
    await run(9);
    const [match] = liveMatches(world);
    await playOthers(match);
    await readyMatch(world, match);
    await world.advance(9 * MINUTE);
    for (const player of match.red) await player.clickIn(match.channel, 'Red Wins');
    const reply = await drop(match.blue[0]);
    expect(reply.content).toContain('goes on without a vote from you');
    await world.advance(TICK_MS);

    expect(liveMatches(world).find((live) => live.encounterId === match.encounterId)?.id).toBe(match.id);
    expect(match.doc().votes.team1).toHaveLength(2);
    const [post] = council('withdrew');
    expect(post).toContain('Red 2, Blue 0 (4 players, 3 votes needed)');
    expect(post).toMatch(/had been running for 9 min \d+ s/);
    expect(post).not.toContain('cannot make a majority');
    // Who left cannot vote; two votes are still not enough.
    await match.blue[0].clickIn(match.channel, 'Blue Wins').catch(() => undefined);
    expect(match.doc().votes).toMatchObject({ team1: expect.any(Array), team2: [] });
    expect(match.doc().state).toBe('in_progress');
    await fillOpenPlace(world, world.admin());
    expect(match.doc().state).toBe('in_progress');

    await match.blue[1].clickIn(match.channel, 'Red Wins');
    await world.advance(CLOSE_MS);
    expect(events('gameReported').find((event) => event.encounterId === match.encounterId)).toMatchObject({
      winner: 'A',
    });
    // The substitute did not play this game and plays the next one.
    expect(world.results({ matchId: match.id })[0].players).not.toContain(players[8].id);
    await nextMatches();
    expect(liveMatchOf(world, players[8]).players).toContain(match.blue[1]);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('a vote that was cast before leaving stands', async () => {
    await run(9);
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    await match.blue[0].clickIn(match.channel, 'Red Wins');
    await drop(match.blue[0]);
    for (const player of match.red) await player.clickIn(match.channel, 'Red Wins');
    await world.settle();
    expect(events('gameReported')).toMatchObject([{ winner: 'A' }]);
  });

  it('during the ready-up the match ends and starts again when the council has filled the place', async () => {
    await run(9);
    const [match] = liveMatches(world);
    await drop(match.blue[0]);
    await world.advance(TICK_MS);
    expect(liveMatches(world).map((live) => live.encounterId)).not.toContain(match.encounterId);
    await fillOpenPlace(world, world.admin());
    const again = liveMatchOf(world, players[8]);
    expect(again.encounterId).toBe(match.encounterId);
    expect(again.id).not.toBe(match.id);
    expect(council('withdrew')[0]).toContain('had not begun: it starts again');
  });

  it('attack: withdrawing in the very moment the game begins: one of the two rules applies, and the game counts once', async () => {
    await run(9);
    const [match] = liveMatches(world);
    const quitter = match.blue[0];
    const last = match.red[0];
    for (const player of match.players) if (player !== last) await player.clickIn(match.channel, 'Ready Up!');
    const question = await quitter.click(statusMessage(world), 'Withdraw');
    const [ready, dropped] = await Promise.all([
      last.tryClick(match.channel.history.find((message) => message.components.length > 0)!, 'Ready Up!'),
      quitter.click(question.message!, 'Yes, withdraw me'),
    ]);
    expect(ready.errors).toEqual([]);
    expect(dropped.content).toContain('You have withdrawn');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    await fillOpenPlace(world, world.admin());
    const live = liveMatches(world).filter((candidate) => candidate.encounterId === match.encounterId);
    expect(live).toHaveLength(1);
    const goesOn = live[0].id === match.id;
    expect(live[0].players.includes(quitter)).toBe(goesOn);
    expect(live[0].players.includes(players[8])).toBe(!goesOn);
    expect(teamOf(players[8])).toBeTruthy();
    await playToEnd(world);
    expect(events('gameReported').filter((event) => event.encounterId === match.encounterId)).toHaveLength(1);
  });

  it('attack: a 1v1 player who is losing leaves so that no majority is possible: nobody is left in the team, they lose it', async () => {
    await run(5, 1, { gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxTeams: 4 } } } }] });
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    await match.red[0].clickIn(match.channel, 'Red Wins');
    await drop(match.blue[0]);
    await world.advance(TICK_MS);
    // What the leaver wanted to avoid: the loss counts.
    expect(council('withdrew')[0]).toContain('Nobody is left in the team: it is out');
    expect(encounterOf(match).forfeit).toMatchObject({ by: 'B', cause: 'withdrawal' });
    expect(liveMatches(world).map((live) => live.encounterId)).not.toContain(match.encounterId);
  });

  it('attack: the whole losing team leaves, one after the other: the game is not started again, and they lose it', async () => {
    await run(10, 2, { gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxTeams: 4 } } } }] });
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    for (const player of match.red) await player.clickIn(match.channel, 'Red Wins');
    await drop(match.blue[0]);
    expect(match.doc().state).toBe('in_progress');
    await drop(match.blue[1]);
    await world.advance(TICK_MS);
    expect(council('withdrew')).toHaveLength(2);
    expect(council('withdrew')[1]).toContain('Nobody is left in the team: it is out');
    expect(encounterOf(match).forfeit).toMatchObject({ by: 'B', cause: 'withdrawal' });
    expect(liveMatches(world).map((live) => live.encounterId)).not.toContain(match.encounterId);
    expect(state().standby).toHaveLength(2);
  });

  it('attack: withdrawing in the final gets nobody in and starts nothing again; the game is decided by the others', async () => {
    await run(9);
    const final = await toTheFinal();
    await readyMatch(world, final);
    for (const player of final.red) await player.clickIn(final.channel, 'Red Wins');
    await drop(final.blue[0]);
    await world.advance(TICK_MS);
    expect(final.doc().state).toBe('in_progress');
    await final.blue[1].clickIn(final.channel, 'Red Wins');
    await world.advance(CLOSE_MS + TICK_MS);
    expect(events('playerSubstituted')).toEqual([]);
    expect(encounterOf(final)).toMatchObject({ forfeit: null, games: [{ result: { winner: 'A' } }] });
  });
});

describe('a result the tournament refuses (14, 15)', () => {
  it('a deciding vote between the withdrawal of a team and the end of the match is never rated nor offered again', async () => {
    await run(8, 2, {}, true);
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    for (const player of match.red) await player.clickIn(match.channel, 'Red Wins');
    // The deciding vote falls right after the append of the withdrawal, while the store still answers.
    const store = service(world)['store'];
    const append = store.appendEvents.bind(store);
    let hit = false;
    store.appendEvents = async (...input) => {
      const result = await append(...input);
      if (!hit && input[2].some((event) => event.type === 'teamWithdrawn')) {
        hit = true;
        await match.blue[1].clickIn(match.channel, 'Red Wins');
      }
      return result;
    };
    const admin = world.admin();
    const team = teamOf(match.blue[0])!;
    await decide(world, admin, 'Players & teams', [team.id, 'withdraw']);
    await world.advance(CLOSE_MS + TICK_MS);
    expect(hit).toBe(true);
    expect(world.results({ matchId: match.id })).toMatchObject([
      { acceptance: 'refused', rated: false, refusedReason: expect.any(String) },
    ]);
    expect(world.ratings({ matchId: match.id })).toEqual([]);
    expect(events('gameReported')).toEqual([]);

    // Also not after a restart (the ratings are computed anew), and not when the council takes the withdrawal back.
    await world.restartBot({ kill: true });
    await revert(events('teamWithdrawn')[0].id);
    await world.advance(2 * TICK_MS);
    expect(world.ratings({ matchId: match.id })).toEqual([]);
    expect(events('gameReported')).toEqual([]);
  });

  it('an accepted result is rated, also when the bot dies before it could be accepted', async () => {
    await run(8, 2, {}, true);
    const [match, other] = liveMatches(world);
    await playMatch(world, match, 'red');
    await world.settle();
    expect(world.results({ matchId: match.id })[0]).toMatchObject({ acceptance: 'accepted' });
    expect(world.results({ matchId: match.id })[0].rated).not.toBe(false);
    expect(world.ratings({ matchId: match.id })).toHaveLength(4);

    const settle = jest.spyOn(service(world)['ports'], 'settleResult').mockRejectedValue(new Error('down'));
    await playMatch(world, other, 'red');
    await world.settle();
    expect(settle).toHaveBeenCalled();
    expect(world.results({ matchId: other.id })[0]).toMatchObject({ acceptance: 'pending', rated: false });
    expect(world.ratings({ matchId: other.id })).toEqual([]);
    await world.restartBot({ kill: true });
    await world.advance(TICK_MS);
    expect(world.results({ matchId: other.id })[0]).toMatchObject({ acceptance: 'accepted' });
    expect(world.ratings({ matchId: other.id })).toHaveLength(4);
  });

  it('is settled in the final too, and the results of an unrated tournament stay unrated', async () => {
    await run(8);
    await playToEnd(world);
    for (const result of world.results()) expect(result).toMatchObject({ acceptance: 'accepted', rated: false });
    expect(world.ratings()).toEqual([]);
  });
});

describe('who is kept out of the queues (D3, A5, A6)', () => {
  it('D3 during the final only the finalists are; who is released gets no no-show, whatever they press', async () => {
    await run(9);
    const final = await toTheFinal();
    const out = players.filter((player) => !final.players.includes(player));
    expect(out).toHaveLength(5);
    for (const player of out) expect(queueBlockOf(world, player)).toBeNull();
    for (const player of final.players) expect(queueBlockOf(world, player)).not.toBeNull();
    const before = events('noShowRecorded').length;
    for (const player of [out[0], players[8]]) {
      expect((await drop(player)).content).toContain('nothing to withdraw from');
    }
    expect(events('noShowRecorded')).toHaveLength(before);
    expect((await players[8].click(statusMessage(world), 'My match')).content).toContain('can join queues again');
    await joinQueue(world.channel('duel-1v1'), out.slice(0, 2));
    expect(world.matches().filter((match) => match.queueId === 'duel_1v1')).toHaveLength(1);
  });

  it('attack: a released player sits in a queue match when the council reopens the main stage: nobody forfeits', async () => {
    await run(8);
    // The last encounter of the main stage is a forfeit that the council takes back later.
    for (;;) {
      const [match, ...others] = await nextMatches();
      for (const other of others) await playMatch(world, other, 'red');
      if (state().rounds.length === totalRounds(state())) {
        await letTimeOut(match, match.red[0]);
        break;
      }
      await playMatch(world, match, 'red');
      await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    }
    // In the break before the final: once it has its match it stands.
    while (!state().final) await world.advance(TICK_MS);
    const { teamA, teamB } = state().encounters[state().final!.encounterId];
    const noShows = events('noShowRecorded').length;
    const forfeit = events('encounterForfeited')[0];
    const theirs = state().encounters[forfeit.encounterId];
    const inTheirs = [theirs.teamA, theirs.teamB];
    const out = players
      .filter((player) => ![teamA, teamB].includes(teamOf(player)!.id))
      .sort((a, b) => Number(inTheirs.includes(teamOf(b)!.id)) - Number(inTheirs.includes(teamOf(a)!.id)));
    expect(inTheirs).toContain(teamOf(out[0])!.id);
    await joinQueue(world.channel('duel-1v1'), out.slice(0, 2));
    const queueMatch = matchOf(world, out[0]);
    await readyMatch(world, queueMatch);
    expect(queueMatch.doc().state).toBe('in_progress');

    await revert(forfeit.id);
    await world.advance(TICK_MS);
    expect(getPhase(state())).toBe('rounds');
    for (const player of players) expect(queueBlockOf(world, player)).not.toBeNull();
    // Longer than a ready-up: the queue match goes on, the encounter waits.
    await world.advance(3 * TOURNAMENT_READY_MS);
    expect(council('free to join a queue')).toHaveLength(1);
    expect(events('noShowRecorded')).toHaveLength(noShows);
    expect(events('encounterForfeited')).toHaveLength(1);

    // It is played to its end, and then the encounter is.
    await voteWinner(world, queueMatch, 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    expect(liveMatches(world).map((match) => match.encounterId)).toContain(theirs.id);
  });

  it('A5 nobody slips into a queue while the bot starts', async () => {
    await run(9);
    const [match] = liveMatches(world);
    await world.killBot();
    const block = queueBlockOf;
    let gate: { release(): void } | undefined;
    const booting = world.boot({
      prepareTournamentStore: (store) => {
        // The block is read first; the tournament layer then hangs.
        const load = store.load.bind(store);
        let calls = 0;
        store.load = async (id) => {
          if (++calls > 1) await new Promise<void>((resolve) => (gate = { release: resolve }));
          return load(id);
        };
      },
    });
    for (let i = 0; i < 40 && !gate; i++) await world.settle();
    expect(gate).toBeTruthy();
    for (const player of [match.red[0], match.blue[0], players[8]]) {
      const reply = await player.clickIn(world.channel('duel-1v1'), 'Join Queue');
      expect(reply.content).toContain('Cup');
      expect(world.playerDoc(player)?.currentQueues ?? []).toEqual([]);
    }
    // 18: buttons and commands are answered meanwhile.
    expect((await players[0].click(statusMessage(world), 'My match')).content).toContain('starting up, try again');
    const info = await world.admin().slash('tournament_info', { in: weeklyChannel(world) });
    expect(info.content).toContain('starting up, try again');
    // Only the first load hangs from here on.
    for (let i = 0; i < 40; i++) {
      gate?.release();
      await world.settle();
    }
    await booting;
    expect(block(world, players[0])).not.toBeNull();
  });

  it('A6 a queue match that is being formed while the tournament starts is dropped; the others stay in the queue', async () => {
    await prepare(8);
    const outsider = world.player('outsider');
    const queue = (world.bot as any).getGamemodes()[0].getQueue('duel_1v1');
    const matchmaking = queue.matchmakingService;
    const original = matchmaking.processQueue.bind(matchmaking);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    matchmaking.processQueue = async (...input: unknown[]) => {
      const result = await original(...input);
      if (result && !held) {
        held = true;
        await gate;
      }
      return result;
    };
    await joinQueue(world.channel('duel-1v1'), [outsider]);
    void players[0].clickIn(world.channel('duel-1v1'), 'Join Queue').catch(() => undefined);
    await world.settle();
    expect(held).toBe(true);
    await passStart(world);
    release();
    await world.advance(2000);
    expect(world.matches().filter((match) => match.queueId === 'duel_1v1')).toEqual([]);
    expect(liveMatchOf(world, players[0])).toBeTruthy();
    expect(world.playerDoc(outsider)).toMatchObject({ currentQueues: ['duel_1v1'] });
    expect(world.playerDoc(outsider)?.currentMatch ?? null).toBeNull();
  });
});

describe('the start after a downtime of the bot (D5)', () => {
  /**
   * Starts at 14:00 Berlin time, one hour after the world begins; check-in opens at 13:30 and closes at 14:00, as in
   * tournaments from before the time to check in after the start. tournament-checkin.test.ts has the window around it.
   */
  const START = NOW + 60 * MINUTE;
  const setUp = async (options: WorldOptions = {}): Promise<void> => {
    await start(8, options);
    await createTournament(world, {
      name: 'Cup',
      team_size: 2,
      rated: false,
      start: '2026-01-10 14:00',
      checkin_minutes: 30,
      grace_minutes: 0,
    });
    await enrol(world, players);
    // The DMs about the list have gone out.
    await world.advance(2 * MINUTE);
  };
  const down = async (from: number, until: number): Promise<void> => {
    await world.advance(from - Date.now());
    await world.killBot();
    await world.advance(until - Date.now());
    await world.boot();
    await world.advance(MESSAGE_UPDATE_MS);
  };

  it('D5 down over the whole check-in: the start moves by the minimum, everybody is told once, and it is played', async () => {
    await setUp();
    const dms = players.map((player) => dmTexts(player).length);
    await down(START - 40 * MINUTE, START + 2 * MINUTE);
    const { meta } = activeTournament(world);
    expect(meta).toMatchObject({ phase: 'checkin', checkin: { postponements: 1 } });
    // 14:02 + 10 minutes, on a full five minutes.
    expect(meta.startAt).toBe(START + 15 * MINUTE);
    const posts = [weeklyChannel(world), world.channel('duel-lfg')].map((channel) =>
      channel.history.filter((message) => message.content.includes('starts later')),
    );
    for (const found of posts) {
      expect(found).toHaveLength(1);
      expect(found[0].content).not.toContain('<@&');
      expect(found[0].content).toContain(`<t:${meta.startAt / 1000}:`);
    }
    await world.advance(2 * TICK_MS);
    players.forEach((player, index) => {
      const fresh = dmTexts(player).slice(dms[index]);
      expect(fresh).toEqual([expect.stringContaining('now starts')]);
    });

    await checkIn(world, players);
    await world.advance(16 * MINUTE);
    expect(activeTournament(world).meta.phase).toBe('running');
  });

  it('down for most of the check-in, back before the start: also postponed, and who checked in stays checked in', async () => {
    await setUp();
    await world.advance(START - 29 * MINUTE - Date.now());
    await checkIn(world, players.slice(0, 6));
    await down(START - 28 * MINUTE, START - 2 * MINUTE);
    expect(activeTournament(world).meta.startAt).toBe(START);
    await world.advance(3 * MINUTE);
    const { meta } = activeTournament(world);
    expect(meta).toMatchObject({ phase: 'checkin', startAt: START + 10 * MINUTE });
    expect(Object.values(meta.enrolments).filter((enrolment) => enrolment.checkedInAt != null)).toHaveLength(6);
  });

  it('a short restart, or a downtime after enough check-in, does not move the start', async () => {
    await setUp();
    await world.advance(START - 29 * MINUTE - Date.now());
    await checkIn(world, players);
    await world.restartBot({ kill: true });
    await down(START - 15 * MINUTE, START + 3 * MINUTE);
    expect(activeTournament(world).meta).toMatchObject({ phase: 'running' });
  });

  it('two postponements at most: then it starts with who is there', async () => {
    await setUp();
    await world.advance(START - 29 * MINUTE - Date.now());
    await checkIn(world, players);
    for (let round = 0; round < 3; round++) {
      expect(activeTournament(world).meta.phase).toBe('checkin');
      const { startAt } = activeTournament(world).meta;
      await down(startAt - 28 * MINUTE > Date.now() ? startAt - 28 * MINUTE : Date.now() + 1000, startAt + 2 * MINUTE);
    }
    expect(activeTournament(world).meta).toMatchObject({ phase: 'running', checkin: { postponements: 2 } });
  });

  it('minCheckinMinutes 0 never postpones', async () => {
    await setUp({ gamemodes: withExtra({ minCheckinMinutes: 0 }) });
    await down(START - 40 * MINUTE, START + 2 * MINUTE);
    expect(lastTournament(world).record.status).toBe('cancelled');
  });

  it('attack: players cannot cause a postponement, whatever they do with their check-in', async () => {
    await setUp();
    await world.advance(START - 29 * MINUTE - Date.now());
    const [mallory] = players;
    for (let i = 0; i < 30; i++) {
      await mallory.click(statusMessage(world), 'Check in');
      await mallory.click(statusMessage(world), 'Undo check-in');
      await world.advance(MINUTE);
      if (Date.now() >= START - MINUTE) break;
    }
    await checkIn(world, players.slice(1));
    await world.advance(START + TICK_MS - Date.now());
    expect(lastTournament(world).meta.checkin?.postponements).toBeUndefined();
    expect(lastTournament(world).meta.startAt).toBe(START);
    expect(lastTournament(world).meta.phase).not.toBe('checkin');
  });

  it('/tournament_start_now: 1 to 120 minutes, and every change is told by one DM', async () => {
    await setUp();
    expect(await service(world).startNow({ by: 'x', minutes: 121 })).toMatchObject({ ok: false });
    expect(await service(world).startNow({ by: 'x', minutes: 0 })).toMatchObject({ ok: false });
    const before = dmTexts(players[0]).length;
    await startNow(world, 30);
    await startNow(world, 5);
    await world.advance(TICK_MS);
    const fresh = dmTexts(players[0]).slice(before);
    expect(fresh).toEqual([expect.stringContaining('now starts'), expect.stringContaining('now starts')]);
    expect(fresh[1]).toContain(`<t:${Math.floor(activeTournament(world).meta.startAt / 1000)}:`);
  });
});

describe('no-shows (D6, D7)', () => {
  it('D6 who left the server before the start is not drafted, the next in line plays', async () => {
    await prepare(9);
    world.discord.removeMember(players[0].id, { missed: true });
    await passStart(world);
    expect(teamOf(players[0])).toBeUndefined();
    expect(state().teams.flatMap((team) => team.players)).toContain(players[8].id);
    expect(events('noShowRecorded')).toMatchObject([
      { playerId: players[0].id, note: expect.stringContaining('left the server') },
    ]);
    expect(
      weeklyChannel(world)
        .history.map((message) => message.content)
        .join('\n'),
    ).toContain('Left the server (out)');
  });

  it('a failed lookup drops nobody', async () => {
    await prepare(8);
    world.discord.refuse('members.fetch', () => true, discordError(0, 'Service unavailable', 503));
    await passStart(world);
    expect(state().teams.flatMap((team) => team.players)).toHaveLength(8);
    expect(events('noShowRecorded')).toEqual([]);
  });

  it('attack: leaving around the start and coming back gives no second chance and does no harm', async () => {
    await prepare(9);
    const [mallory] = players;
    const member = world.discord.guild.memberList.get(mallory.id)!;
    mallory.leaveGuild();
    await passStart(world);
    world.discord.guild.memberList.set(mallory.id, member);
    expect((await drop(mallory)).content).toBe('You are not playing in this tournament.');
    expect(queueBlockOf(world, mallory)).toBeNull();
    expect(state().teams).toHaveLength(4);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('D7 after a missed ready-up nobody is replaced unasked; the council does it with one click, and can undo it', async () => {
    await run(9);
    const [match, other] = liveMatches(world);
    const ghost = match.red[0];
    await playMatch(world, other, 'red');
    await letTimeOut(match, ghost);
    expect(encounterOf(match).forfeit).toMatchObject({ by: 'A' });
    expect(state().standby).toEqual([players[8].id]);
    expect(teamOf(ghost)).toBeTruthy();
    expect(council('has missed 1 of at most 2 ready-ups')).toHaveLength(1);
    expect(dmTexts(ghost).join('\n')).toContain('the council may replace you');
    const admin = world.admin();
    const proposal = postWith(world, 'has missed 1 of at most 2');
    expect(proposal.buttons.map((button) => button.label)).toEqual([`Replace ${ghost.name} with p9`]);
    await confirmMenu(world, admin, await admin.click(proposal, /^Replace/));
    expect(teamOf(players[8])?.players).toContain(match.red[1].id);
    expect(dmTexts(players[8]).join('\n')).toContain('The council has put you into');
    expect(queueBlockOf(world, ghost)).toBeNull();
    await nextMatches();
    expect(liveMatchOf(world, players[8]).players).toContain(match.red[1]);

    const [swap] = events('playerSubstituted');
    expect(swap).toMatchObject({ role: 'council', actor: admin.id });
    await revert(swap.id);
    expect(teamOf(ghost)).toBeTruthy();
  });

  it('without a standby player the team is withdrawn after two missed ready-ups; the council can revert it', async () => {
    await run(8);
    const ghost = liveMatches(world)[0].red[0];
    const teamId = teamOf(ghost)!.id;
    for (let round = 0; round < 2; round++) {
      expect(state().teams.find((team) => team.id === teamId)?.withdrawn).toBeFalsy();
      for (const match of await nextMatches()) if (!match.players.includes(ghost)) await playMatch(world, match, 'red');
      await letTimeOut(liveMatchOf(world, ghost), ghost);
      await world.advance(CLOSE_MS);
    }
    expect(state().teams.find((team) => team.id === teamId)?.withdrawn).toBe(true);
    expect(council('is out: it missed 2 ready-ups')).toHaveLength(1);
    await revert(events('teamWithdrawn')[0].id);
    expect(state().teams.find((team) => team.id === teamId)?.withdrawn).toBeFalsy();
    await playToEnd(world);
  });

  it('maxMissedReadyUps 1: out at once', async () => {
    await run(8, 2, { gamemodes: withExtra({ maxMissedReadyUps: 1 }) });
    const [match] = liveMatches(world);
    await playOthers(match);
    await letTimeOut(match, match.red[0]);
    expect(events('teamWithdrawn')).toHaveLength(1);
  });

  it('attack: holding a player in a queue match over the start (no vote) costs them the encounter, not their place', async () => {
    await prepare(9);
    const [victim] = players;
    const mallory = world.player('mallory');
    await joinQueue(world.channel('duel-1v1'), [mallory, victim]);
    const trap = matchOf(world, victim);
    await readyMatch(world, trap);
    await victim.clickIn(trap.channel, trap.red.includes(victim) ? 'Red Wins' : 'Blue Wins');
    await passStart(world);
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(TOURNAMENT_READY_MS + TICK_MS);
    expect(events('noShowRecorded').map((event) => event.playerId)).toContain(victim.id);
    expect(events('playerSubstituted').map((event) => event.out)).not.toContain(victim.id);
    expect(teamOf(victim)).toBeTruthy();
  });

  it('attack: a player cannot make a team-mate look absent: who readied up is never proposed for a replacement', async () => {
    await run(9);
    const [match] = liveMatches(world);
    const [mate, mallory] = match.red;
    await playOthers(match);
    // The team-mate is ready; mallory is not, presses the wrong buttons and forges the click of the mate's match.
    await mate.clickIn(match.channel, 'Ready Up!');
    await letTimeOut(match, mallory, mate);
    expect(events('noShowRecorded').map((event) => event.playerId)).toEqual([mallory.id]);
    expect(postWith(world, 'has missed 1 of at most 2').buttons.map((button) => button.label)).toEqual([
      `Replace ${mallory.name} with p9`,
    ]);
    expect(teamOf(mate)?.id).toBe(teamOf(mallory)?.id);
  });
});

describe('what the council hears (A2, A3)', () => {
  it('A2 every result, with the votes and the duration; a game that was decided at once is flagged', async () => {
    await run(8);
    const [quick, normal] = liveMatches(world);
    await readyMatch(world, quick);
    await readyMatch(world, normal);
    await voteWinner(world, quick, 'red');
    await world.advance(9 * MINUTE);
    await voteWinner(world, normal, 'blue');
    const posts = council('wins against');
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatch(/Votes: Red 3, Blue 0 .* played \d+ s/);
    expect(posts[0]).toContain('Suspiciously short game');
    expect(posts[1]).toMatch(/Votes: Red 0, Blue 3 .* played 9 min/);
    expect(posts[1]).not.toContain('Suspiciously');
  });

  it('suspiciousGameMinutes 0 flags nothing', async () => {
    await run(8, 2, { gamemodes: withExtra({ suspiciousGameMinutes: 0 }) });
    await playMatch(world, liveMatches(world)[0], 'red');
    expect(council('Suspiciously')).toEqual([]);
  });

  it('A3 a game without a result: told at 15 minutes, reminded every 10, six times; a player cannot add to that', async () => {
    await run(4, 1);
    const [match, other] = liveMatches(world);
    await playMatch(world, other, 'red');
    await readyMatch(world, match);
    await match.red[0].clickIn(match.channel, 'Red Wins');
    await world.advance(15 * MINUTE + TICK_MS);
    expect(council('has no result although its time is up')).toHaveLength(1);
    const [mallory] = match.blue;
    for (let i = 0; i < 20; i++) {
      // Not a vote that decides: both vote for themselves, over and over; and asks for steps of the tournament.
      await mallory.clickIn(match.channel, 'Blue Wins');
      await mallory.click(statusMessage(world), 'My match');
      await mallory.click(statusMessage(world), 'Refresh').catch(() => undefined);
    }
    await world.advance(9 * MINUTE);
    expect(council('Reminder')).toHaveLength(0);
    await world.advance(MINUTE);
    expect(council('Reminder')).toHaveLength(1);
    expect(council('Reminder')[0]).toContain(`<#${match.channel.id}>`);
    expect(council('Reminder')[0]).toContain('Red 1, Blue 1 (2 players, 2 votes needed)');
    await world.advance(5 * 60 * MINUTE);
    expect(council('Reminder')).toHaveLength(6);
    expect(council('Reminder')[5]).toContain('last reminder');
  });

  it('D8 council access that could not be written is written with the next tick', async () => {
    await run(8);
    const councillor = world.player('councillor');
    world.discord.setOverwriteManually(councilChannel(world), councillor.user, { allow: 1n << 10n });
    const [match] = liveMatches(world);
    const allow = world.discord.refuse('permissionOverwrites.set', (channel) => /-r1-m/.test(channel.name));
    await world.advance(TICK_MS);
    expect(councillor.canSee(match.channel)).toBe(false);
    allow();
    await world.advance(TICK_MS);
    expect(councillor.canSee(match.channel)).toBe(true);
    // And the other way round: who is taken out of the council loses it although the first write fails.
    world.discord.setOverwriteManually(councilChannel(world), councillor.user, { deny: 1n << 10n });
    const allowAgain = world.discord.refuse('permissionOverwrites.set', (channel) => /-r1-m/.test(channel.name));
    await world.advance(TICK_MS);
    allowAgain();
    await world.advance(TICK_MS);
    expect(councillor.canSee(match.channel)).toBe(false);
  });
});

describe('the end (D4, D10)', () => {
  it('D4 /tournament_cancel does not claim to cancel a tournament that is completing', async () => {
    await run(8);
    await toTheFinal();
    // The posts of the ranking fail: the tournament stays in its completion.
    const allow = world.discord.refuse('channel.send', (channel) => channel.name === 'duel-lfg');
    while (lastTournament(world).meta.phase === 'running') {
      for (const match of liveMatches(world)) await playMatch(world, match, 'red');
      // The last match is still showing its result.
      if (lastTournament(world).meta.phase !== 'running') break;
      await world.advance(1000);
    }
    const cancel = () =>
      world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'oops' } });
    expect((await cancel()).content).toContain('is over already');
    await world.advance(CLOSE_MS + TICK_MS);
    expect(lastTournament(world).record.status).toBe('active');
    expect((await cancel()).content).toContain('is over already');
    allow();
    await world.advance(RESULT_STAYS_MS);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('D10 /export_players does not count unrated tournament games', async () => {
    await run(8);
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS);
    const reply = await world.admin().slash('export_players', { in: world.channel('duel-leaderboard') });
    const csv = reply.files[0]?.data.toString('utf-8') ?? '';
    for (const player of players) expect(csv).not.toContain(player.name);
  });
});
