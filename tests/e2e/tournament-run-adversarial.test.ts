/**
 * Tournaments, stage 2 (a tournament that is being played), against malicious players and against a world that fails.
 * "mallory" is a member of the server without any rights: not council, not administrator; in some tests a player of
 * the tournament, in others not. Whatever is tried: a game is counted once or not at all, nobody decides a game that
 * is not theirs, nobody stalls the bracket, every click is answered, and the tournament can be played to its end.
 *
 * The attacks on the sign-up are in tournament-adversarial.test.ts.
 */
import { closesAt } from '../../src/tournament/service/meta';
import { encounterOutcome } from '../../src/tournament/encounter';
import { getFinalRanking } from '../../src/tournament/queries';
import { tournamentBlockJoinRefusal } from '../../src/services/players';
import type { EventOf, EventType } from '../../src/tournament/types';
import type { GamemodeConfig } from '../../src/types';
import {
  CommandOptions,
  EmulatedButtonInteraction,
  EmulatedMessage,
  InteractionResult,
  ScriptedPlayer,
  TEST_GAMEMODES,
  World,
  WorldOptions,
} from '../emulator';
import {
  isDead,
  bannedMaps,
  isBlocked,
  joinQueue,
  mapButtonId,
  mapSelectionGamemodes,
  matchOf,
  MESSAGE_UPDATE_MS,
  penaltyOf,
  RunningMatch,
  staleClick,
  startMatch,
} from './helpers';
import { fillOpenPlace } from './council_helpers';
import {
  drawsAt,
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
  passStart,
  playMatch,
  playToEnd,
  readyMatch,
  runTournament,
  service,
  startNow,
  statusMessage,
  storedTournaments,
  TICK_MS,
  TOURNAMENT_READY_MS,
  TournamentMatch,
  TWO_GAMEMODES,
  voteWinner,
  weeklyChannel,
} from './tournament_helpers';

const NOT_IN_MATCH = 'You are not in this match!';
const VOTING_OVER = 'Voting is no longer available for this match!';
const NOT_ADMIN = 'You need to be an administrator to use this command.';
/** Map time limit (10 minutes) plus the grace (5 minutes): then the council hears about a game without a result. */
const VOTE_TIMEOUT_MS = 15 * MINUTE;

const names = (count: number, prefix = 'p'): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);

/** The test gamemode with best-of-3 rounds. */
const BEST_OF_3: GamemodeConfig[] = [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { bestOf: 3 } } } }];

let world: World;
let mallory: ScriptedPlayer;
let players: ScriptedPlayer[];

async function start(options: WorldOptions = {}): Promise<void> {
  world = await World.start(options);
  mallory = world.player('mallory');
}

/** A running tournament. `count` players p1, p2, ... unless `who` says who plays. */
async function run(
  options: CommandOptions = {},
  who: ScriptedPlayer[] = world.players(...names(8)),
  checkedIn: ScriptedPlayer[] = who,
): Promise<void> {
  players = who;
  await runTournament(world, players, { options: { team_size: 2, rated: false, ...options }, checkedIn });
}

const events = <T extends EventType>(type: T): EventOf<T>[] =>
  lastTournament(world).events.filter((event) => event.type === type) as EventOf<T>[];

const reportsOf = (match: TournamentMatch): EventOf<'gameReported'>[] =>
  events('gameReported').filter(
    (event) => event.encounterId === match.encounterId && event.gameNumber === match.gameNumber,
  );

/** Everything an attack must not change: all event logs, the stored results, the ratings. */
const facts = (): string =>
  JSON.stringify([storedTournaments(world).map((stored) => stored.events), world.results(), world.ratings()]);

const council = (part: string): string[] =>
  councilChannel(world)
    .history.map((message) => message.content)
    .filter((content) => content.includes(part));

/** A click with any button id on a message everybody can see, whether it has such a button or not. */
async function forge(
  player: ScriptedPlayer,
  customId: string,
  on: EmulatedMessage = weeklyChannel(world).history[0],
): Promise<InteractionResult> {
  return world.assertHandled(await staleClick(world, player, on, customId), `${player.name} forging ${customId}`);
}

/** The click of a button whose match no longer exists: no handler listens, nobody answers, and nothing throws. */
async function deadClick(player: ScriptedPlayer, customId: string): Promise<void> {
  const reply = await staleClick(world, player, weeklyChannel(world).history[0], customId);
  expect(reply.errors).toEqual([]);
  // Nothing listens for it any more; the one listener that is always there says so, in private.
  expect(isDead(reply)).toBe(true);
}

function expectRefusal(reply: InteractionResult, content: string): void {
  expect(reply.content).toBe(content);
  expect(reply.ephemeral).toBe(true);
}

const matchButtons = (match: RunningMatch): string[] => [
  `ready_${match.id}`,
  `vote_team1_${match.id}`,
  `vote_team2_${match.id}`,
];

/** Withdraw, and yes, really. */
async function drop(player: ScriptedPlayer): Promise<InteractionResult> {
  const question = await player.click(statusMessage(world), 'Withdraw');
  expect(question.content).toContain('Do you really want to');
  return player.click(question.message!, 'Yes, withdraw me');
}

const dropId = (): string => `t:${lastTournament(world).record.id}:dropyes`;

/** The votes that are one short of deciding a 2v2 match for `winner`; returns who has the deciding vote. */
async function voteToTheBrink(match: RunningMatch, winner: 'red' | 'blue'): Promise<ScriptedPlayer> {
  const [own, other] = winner === 'red' ? [match.red, match.blue] : [match.blue, match.red];
  const voters = [other[0], ...own];
  const last = voters.pop() as ScriptedPlayer;
  for (const voter of voters) await voter.clickIn(match.channel, winner === 'red' ? 'Red Wins' : 'Blue Wins');
  expect(match.doc().state).toBe('in_progress');
  return last;
}

/** Moves the clock until matches are there. */
async function nextMatches(): Promise<TournamentMatch[]> {
  for (let tick = 0; tick < 40; tick++) {
    const matches = liveMatches(world);
    if (matches.length > 0) return matches;
    await world.advance(TICK_MS);
  }
  throw new Error('No match appears');
}

/** Plays the rounds; returns the first game of the final. */
async function toTheFinal(): Promise<TournamentMatch> {
  for (let guard = 0; guard < 10; guard++) {
    const matches = await nextMatches();
    if (coreState(activeTournament(world)).final) return matches[0];
    for (const match of matches) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
  }
  throw new Error('There is no final');
}

/** The tournament is not damaged: it can be played to its end, and everybody is free afterwards. */
async function expectPlayableToTheEnd(): Promise<void> {
  // Games that are being played are voted to their end first; playToEnd starts with the ready-up.
  for (const match of liveMatches(world)) {
    if (match.doc().state === 'in_progress') await voteWinner(world, match, 'red');
  }
  await playToEnd(world);
  const done = lastTournament(world);
  expect(done.record.status).toBe('completed');
  expect(getFinalRanking(coreState(done))).not.toBeNull();
  expect(service(world).getRunner().pendingOutcomes()).toBe(0);
  for (const player of players) expect(world.playerDoc(player)?.currentMatch ?? null).toBeNull();
}

/** What must be true of the stored data after every test, whatever was tried. */
function expectSoundData(): void {
  for (const stored of storedTournaments(world)) {
    const games = stored.events.flatMap((event) =>
      event.type === 'gameReported' ? [`${event.encounterId} game ${event.gameNumber}`] : [],
    );
    expect(games).toEqual([...new Set(games)]);
    // An encounter is won or forfeited, never both.
    for (const encounter of Object.values(coreState(stored).encounters)) {
      if (!encounter.forfeit) continue;
      const played = encounterOutcome({ ...encounter, forfeit: null });
      expect({ encounter: encounter.id, wonToo: played.decided }).toEqual({ encounter: encounter.id, wonToo: false });
    }
  }
  const stored = world.results().map((result) => result.matchId);
  expect(stored).toEqual([...new Set(stored)]);
  const rated = world.ratings().map((rating) => `${rating.matchId} ${rating.player}`);
  expect(rated).toEqual([...new Set(rated)]);
}

afterEach(async () => {
  try {
    expectSoundData();
    expect(world.logs.error.filter((line) => /unhandled|LockReentry|asked for by code/i.test(line))).toEqual([]);
  } finally {
    await world.dispose();
  }
});

describe("somebody else's match", () => {
  beforeEach(async () => {
    await start();
    await run();
  });

  it('cannot be readied, voted, banned in or auto-joined by a stranger or by a player of another match', async () => {
    const [match, other] = liveMatches(world);
    const before = facts();

    for (const attacker of [mallory, other.red[0]]) {
      for (const id of matchButtons(match)) expectRefusal(await forge(attacker, id), NOT_IN_MATCH);
      expectRefusal(await forge(attacker, `vote_cancel_${match.id}`), NOT_IN_MATCH);
      expectRefusal(await forge(attacker, `map_pick_${match.id}_0`), NOT_IN_MATCH);
      expectRefusal(await forge(attacker, `autojoin_queue_${match.id}`), 'You were not in this match!');
    }

    expect(match.doc().readyPlayers).toEqual([]);
    expect(facts()).toBe(before);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');
    // One vote is missing: it cannot come from outside, however often.
    for (const attacker of [mallory, other.red[0], other.blue[0]]) {
      expectRefusal(await attacker.clickIn(match.channel, 'Red Wins', { force: true }), NOT_IN_MATCH);
      expectRefusal(await attacker.clickIn(match.channel, 'Blue Wins', { force: true }), NOT_IN_MATCH);
    }
    expect(match.doc()).toMatchObject({ state: 'in_progress', votes: { team2: [], cancel: [] } });
    expect(match.doc().votes.team1).toHaveLength(2);
    expect(facts()).toBe(before);

    await last.clickIn(match.channel, 'Red Wins');
    expect(reportsOf(match)).toHaveLength(1);
    await expectPlayableToTheEnd();
  });

  it('is not visible to a stranger or to the players of the other matches', () => {
    const [match, other] = liveMatches(world);

    expect(mallory.canSee(match.channel)).toBe(false);
    expect(other.players.some((player) => player.canSee(match.channel))).toBe(false);
    expect(match.players.every((player) => player.canSee(match.channel))).toBe(true);
  });

  it('cannot be cancelled by the vote of its own players: there is no such vote in a tournament', async () => {
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const before = facts();

    for (const player of match.players) {
      expectRefusal(await forge(player, `vote_cancel_${match.id}`), 'This match cannot be cancelled by vote!');
    }

    expect(match.doc()).toMatchObject({ state: 'in_progress', votes: { cancel: [] } });
    expect(facts()).toBe(before);
  });
});

describe('stale and forged button ids', () => {
  it('the vote buttons of game 1 do not decide game 2 of a best-of-3', async () => {
    await start({ gamemodes: BEST_OF_3 });
    await run({ team_size: 1 }, world.players(...names(4)));
    const [first] = liveMatches(world);
    await playMatch(world, first, 'red');
    // Until the match closes its buttons answer, and do nothing.
    const decided = facts();
    for (const player of first.players) expectRefusal(await forge(player, `vote_team1_${first.id}`), VOTING_OVER);
    expect(facts()).toBe(decided);

    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    const second = liveMatchOf(world, first.red[0]);
    expect(second).toMatchObject({ encounterId: first.encounterId, gameNumber: 2 });
    expect(second.id).not.toBe(first.id);
    await readyMatch(world, second);

    for (const player of first.players) {
      for (const id of matchButtons(first)) await deadClick(player, id);
    }

    expect(second.doc()).toMatchObject({ state: 'in_progress', votes: { team1: [], team2: [] } });
    expect(facts()).toBe(decided);
    await voteWinner(world, second, 'blue');
    expect(reportsOf(second).map((event) => event.winner)).toEqual(['B']);
    await expectPlayableToTheEnd();
  });

  it('the vote buttons of game 1 of the final do not decide game 2 of it', async () => {
    await start();
    await run();
    const first = await toTheFinal();
    expect(first.gameNumber).toBe(1);
    await playMatch(world, first, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    const [second] = liveMatches(world);
    expect(second).toMatchObject({ encounterId: first.encounterId, gameNumber: 2 });
    await readyMatch(world, second);
    const before = facts();

    for (const player of first.players) await deadClick(player, `vote_team1_${first.id}`);

    expect(second.doc()).toMatchObject({ state: 'in_progress', votes: { team1: [], team2: [] } });
    expect(facts()).toBe(before);
    await expectPlayableToTheEnd();
    const { final, encounters } = coreState(lastTournament(world));
    expect(encounterOutcome(encounters[final!.encounterId])).toMatchObject({ winner: 'A', gamesA: 2, gamesB: 0 });
  });

  it('the buttons of a finished encounter do nothing in the next round', async () => {
    await start();
    await run();
    const old = liveMatches(world);
    for (const match of old) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    const current = await nextMatches();
    expect(current.map((match) => match.encounterId)).not.toEqual(old.map((match) => match.encounterId));
    const before = facts();

    for (const match of old) for (const id of matchButtons(match)) await deadClick(match.players[0], id);

    expect(current.map((match) => match.doc().readyPlayers)).toEqual([[], []]);
    expect(facts()).toBe(before);
    await expectPlayableToTheEnd();
  });

  it.each(['completed', 'cancelled'] as const)(
    'the buttons of a %s tournament do nothing in the next one, also after a restart',
    async (end) => {
      await start();
      await run();
      const first = activeTournament(world).record.id;
      const [oldMatch] = liveMatches(world);
      if (end === 'completed') await playToEnd(world);
      else {
        await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'test' } });
      }
      expect(lastTournament(world).record.status).toBe(end);
      await run({ name: 'Second Cup' });
      const before = facts();
      const metas = JSON.stringify(storedTournaments(world).map((stored) => stored.meta.enrolments));
      const [match] = liveMatches(world);

      const attack = async (): Promise<void> => {
        for (const action of ['enrol', 'withdraw', 'checkin', 'uncheck', 'mymatch', 'drop', 'dropyes', 'refresh']) {
          expectRefusal(
            await forge(players[0], `t:${first}:${action}`),
            `**Test Cup** is over (${end}); this button no longer does anything.`,
          );
        }
        for (const id of matchButtons(oldMatch)) await deadClick(oldMatch.players[0], id);
      };
      await attack();

      expect(match.doc().readyPlayers).toEqual([]);
      await world.restartBot({ kill: true });
      await attack();
      expect(facts()).toBe(before);
      expect(JSON.stringify(storedTournaments(world).map((stored) => stored.meta.enrolments))).toBe(metas);
      expect(liveMatches(world)).toHaveLength(2);
      await expectPlayableToTheEnd();
    },
  );
});

describe('both teams claim the win', () => {
  it('nothing is decided; the council is told once, with a link, and an administrator decides', async () => {
    await start();
    await run();
    const [match, other] = liveMatches(world);
    await playMatch(world, other, 'red');
    await readyMatch(world, match);
    for (const player of match.red) await player.clickIn(match.channel, 'Red Wins');
    for (const player of match.blue) await player.clickIn(match.channel, 'Blue Wins');
    const before = facts();

    await world.advance(VOTE_TIMEOUT_MS - TICK_MS);
    expect(council('has no result although its time is up')).toEqual([]);
    await world.advance(2 * TICK_MS);
    const alerts = council('has no result although its time is up');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(`<#${match.channel.id}>`);
    expect(alerts[0]).toContain(`/match_force_result match:${match.id.slice(0, 8)}`);

    // It stays open, and nobody is told again.
    await world.advance(VOTE_TIMEOUT_MS + TICK_MS);
    expect(council('has no result although its time is up')).toHaveLength(1);
    expect(match.doc().state).toBe('in_progress');
    expect(match.channel.deleted).toBe(false);
    expect(facts()).toBe(before);

    const reply = await world.admin().slash('match_force_result', {
      in: councilChannel(world),
      options: { match: match.id.slice(0, 8), team: 'blue', reason: 'saw the demo' },
    });

    expect(reply.content).toContain('the result has been set');
    expect(reportsOf(match)).toHaveLength(1);
    expect(reportsOf(match)[0]).toMatchObject({ winner: 'B', actor: world.admin().id });
    expect(world.results({ matchId: match.id })).toMatchObject([{ winningTeam: 2, resultSource: 'forced' }]);
    expect(council('was set by the council')).toHaveLength(1);
    await expectPlayableToTheEnd();
  });

  it('one player cannot vote twice or for both teams to break the deadlock', async () => {
    await start();
    await run();
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const cheat = match.red[0];

    await Promise.all([
      ...Array.from({ length: 6 }, () => cheat.clickIn(match.channel, 'Red Wins')),
      cheat.clickIn(match.channel, 'Blue Wins'),
      ...Array.from({ length: 6 }, () => cheat.clickIn(match.channel, 'Red Wins')),
    ]);

    expect(match.doc()).toMatchObject({ state: 'in_progress', votes: { team1: [cheat.id], team2: [] } });
    expect(reportsOf(match)).toEqual([]);
  });
});

describe('getting a result counted twice', () => {
  beforeEach(async () => {
    await start();
    await run({ rated: true });
  });

  function expectCountedOnce(match: TournamentMatch, winner: 'A' | 'B' = 'A'): void {
    expect(reportsOf(match).map((event) => event.winner)).toEqual([winner]);
    expect(world.results({ encounterId: match.encounterId })).toHaveLength(1);
    expect(world.ratings({ matchId: match.id })).toHaveLength(4);
  }

  it('by clicking the deciding vote many times at the same moment', async () => {
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');

    const replies = await Promise.all([
      ...Array.from({ length: 8 }, () => last.clickIn(match.channel, 'Red Wins')),
      ...match.blue.map((player) => player.clickIn(match.channel, 'Blue Wins')),
    ]);

    expect(replies.filter((reply) => reply.content.startsWith('You voted for'))).toHaveLength(1);
    expect(replies.filter((reply) => reply.content === VOTING_OVER)).toHaveLength(9);
    expectCountedOnce(match);
  });

  it('by repeating the deciding vote after the match is completed, and after it is closed', async () => {
    const [match] = liveMatches(world);
    await playMatch(world, match, 'red');
    const vote = `vote_team1_${match.id}`;

    expectRefusal(await forge(match.red[0], vote), VOTING_OVER);
    expectRefusal(await forge(match.blue[0], `vote_team2_${match.id}`), VOTING_OVER);
    await world.advance(RESULT_STAYS_MS + TICK_MS);
    await deadClick(match.red[0], vote);

    expectCountedOnce(match);
    await expectPlayableToTheEnd();
    expectCountedOnce(match);
  });

  it.each([
    ['a crash', true],
    ['a graceful restart', false],
  ])('by %s right after the deciding vote, and clicking the old buttons', async (_, kill) => {
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');
    await last.clickIn(match.channel, 'Red Wins');

    await world.restartBot({ kill });
    for (const id of matchButtons(match)) await deadClick(last, id);
    await world.advance(TICK_MS);

    expectCountedOnce(match);
    // The decided game is not played again; the other one of the round is.
    expect(liveMatches(world)).toHaveLength(1);
    expect(liveMatches(world)[0].encounterId).not.toBe(match.encounterId);
    await expectPlayableToTheEnd();
    expectCountedOnce(match);
  });

  it('by a crash between the stored result and the log: it is recovered, once', async () => {
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');
    world.tournamentStore.failNext('appendEvents');
    await last.clickIn(match.channel, 'Red Wins');
    expect(reportsOf(match)).toEqual([]);

    await world.restartBot({ kill: true });
    expectCountedOnce(match);
    await world.restartBot({ kill: true });
    expectCountedOnce(match);
    await expectPlayableToTheEnd();
    expectCountedOnce(match);
  });

  // Was an attack that worked (fixed): the decided game is played again. TournamentRunner.recover() catches the store's error, and step() marks the
  // tournament as recovered all the same, so the stored MatchResult is never looked at again in this process and a new
  // match is created for the game. Played to the other result, the encounter has two MatchResults (Red won, Blue won),
  // both rated, and the log has the second one.
  it.each(['load', 'appendEvents'] as const)(
    'by a crash between the stored result and the log, with a store (%s) that still fails at the next start',
    async (op) => {
      const [match] = liveMatches(world);
      await readyMatch(world, match);
      const last = await voteToTheBrink(match, 'red');
      world.tournamentStore.failNext('appendEvents');
      await last.clickIn(match.channel, 'Red Wins');
      await world.killBot();

      await world.boot({ prepareTournamentStore: (store) => store.failNext(op) });
      await world.advance(2 * TICK_MS);

      expect(liveMatches(world).map((live) => live.encounterId)).not.toContain(match.encounterId);
      expectCountedOnce(match);
    },
  );
});

describe('stalling the bracket', () => {
  it('by not readying up: after five minutes a no-show and a forfeit, no queue penalty, and it goes on', async () => {
    await start();
    await run({}, [mallory, ...world.players(...names(7))]);
    const match = liveMatchOf(world, mallory);
    const [other] = liveMatches(world).filter((live) => live.id !== match.id);
    await playMatch(world, other, 'red');
    for (const player of match.players) if (player !== mallory) await player.clickIn(match.channel, 'Ready Up!');

    await world.advance(new Date(match.doc().createdAt).getTime() + TOURNAMENT_READY_MS + 1000 - Date.now());

    const side = match.red.includes(mallory) ? 'A' : 'B';
    expect(events('encounterForfeited')).toMatchObject([{ encounterId: match.encounterId, by: side }]);
    expect(events('noShowRecorded')).toMatchObject([
      { kind: 'missedReadyUp', playerId: mallory.id, encounterId: match.encounterId },
    ]);
    expect(council('Ready-up timed out')).toHaveLength(1);
    expect(council('Ready-up timed out')[0]).toContain(mallory.mention);
    // Too late now: the click is answered and changes nothing.
    const before = facts();
    expectRefusal(await forge(mallory, `ready_${match.id}`), 'Ready-up is no longer available for this match!');
    expect(facts()).toBe(before);

    await expectPlayableToTheEnd();
    expect(penaltyOf(world, mallory)).toEqual({ misses: 0, blockedUntil: null, reason: null, lastMissAt: null });
    expect(isBlocked(world, mallory)).toBe(false);
    expect((await mallory.clickIn(world.channel('duel-1v1'), 'Join Queue')).content).not.toContain('banned');
    expect(world.playerDoc(mallory)?.currentQueues).toEqual(['duel_1v1']);
  });

  it('by nobody of either team readying up: both forfeit, nobody wins, and it goes on', async () => {
    await start();
    await run();
    const [match, other] = liveMatches(world);
    await playMatch(world, other, 'red');

    await world.advance(TOURNAMENT_READY_MS);

    expect(events('encounterForfeited')).toMatchObject([{ encounterId: match.encounterId, by: 'both' }]);
    expect(events('noShowRecorded')).toHaveLength(4);
    expect(world.results({ matchId: match.id })).toEqual([]);
    await expectPlayableToTheEnd();
    for (const player of match.players) expect(penaltyOf(world, player).misses).toBe(0);
  });

  it('by readying up in the very moment of the timeout: ready or forfeited, not both', async () => {
    await start();
    await run({}, [mallory, ...world.players(...names(7))]);
    const match = liveMatchOf(world, mallory);
    const createdAt = new Date(match.doc().createdAt).getTime();
    for (const live of liveMatches(world)) if (live.id !== match.id) await playMatch(world, live, 'red');
    for (const player of match.players) if (player !== mallory) await player.clickIn(match.channel, 'Ready Up!');
    await world.advance(createdAt + TOURNAMENT_READY_MS - Date.now() - 1);
    expect(match.doc().state).toBe('ready_up');

    const [reply] = await Promise.all([
      staleClick(world, mallory, weeklyChannel(world).history[0], `ready_${match.id}`),
      world.advance(1000),
    ]);

    world.assertHandled(reply, 'ready at the timeout');
    const ready = reply.content === 'You are ready!';
    expect(events('encounterForfeited')).toHaveLength(ready ? 0 : 1);
    if (ready) expect(match.doc().state).toBe('in_progress');
    await expectPlayableToTheEnd();
  });

  it('by sitting in a queue match when the tournament starts: the game waits five minutes, then it is forfeited', async () => {
    await start();
    players = [mallory, ...world.players(...names(7))];
    await createTournament(world, { name: 'Test Cup', team_size: 2, rated: false });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    // A match with an accomplice that nobody ever ends (its own vote timeout is two hours).
    const parked = await startMatch(world, 'duel-1v1', ['mallory', 'accomplice']);

    await passStart(world);
    expect(liveMatches(world)).toHaveLength(1);
    expect((await mallory.click(statusMessage(world), 'My match')).content).toContain('You play in');
    await playMatch(world, liveMatches(world)[0], 'red');
    await world.advance(TOURNAMENT_READY_MS + TICK_MS);

    expect(events('encounterForfeited')).toHaveLength(1);
    expect(events('noShowRecorded')).toMatchObject([{ kind: 'missedReadyUp', playerId: mallory.id }]);
    expect(council('still in another match')).toHaveLength(1);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    // The queue match was not touched by any of it.
    expect(parked.doc().state).toBe('in_progress');
  });

  it('by leaving the server in the middle: the team forfeits, the tournament goes on', async () => {
    await start();
    await run({}, [mallory, ...world.players(...names(7))]);
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    mallory.leaveGuild();

    for (let guard = 0; guard < 80 && lastTournament(world).record.status === 'active'; guard++) {
      for (const match of liveMatches(world)) {
        if (!match.players.includes(mallory)) await playMatch(world, match, 'red');
        else if (match.doc().state === 'ready_up') {
          for (const player of match.players) {
            if (player !== mallory && !match.doc().readyPlayers.includes(player.id)) {
              await player.clickIn(match.channel, 'Ready Up!');
            }
          }
        }
      }
      await world.advance(TICK_MS);
    }

    expect(lastTournament(world).record.status).toBe('completed');
    expect(events('encounterForfeited').length).toBeGreaterThan(0);
    expect(council('could not be created')).toEqual([]);
  });
});

describe('withdrawing at awkward moments', () => {
  /** What a race of the deciding vote (Red wins) and a withdrawal may end in: one of two, and never a mixture. */
  function expectOneOutcome(match: TournamentMatch, quitter: ScriptedPlayer): 'win' | 'forfeit' {
    const state = coreState(lastTournament(world));
    const encounter = state.encounters[match.encounterId];
    expect(encounterOutcome(encounter).decided).toBe(true);
    // The team is short of a player from then on; whether it goes on is for the council to say.
    expect(state.teams.find((team) => team.formerPlayers.includes(quitter.id))?.shortSince).toBeDefined();
    const counted = reportsOf(match).length;
    expect(counted + (encounter.forfeit ? 1 : 0)).toBe(1);
    return counted === 1 ? 'win' : 'forfeit';
  }

  describe.each(['winner', 'loser'] as const)('in the tick of the deciding vote, by a %s', (who) => {
    it.each(['vote first', 'withdrawal first'] as const)('%s', async (order) => {
      await start();
      await run();
      const [match] = liveMatches(world);
      await readyMatch(world, match);
      const last = await voteToTheBrink(match, 'red');
      const quitter = who === 'winner' ? match.red[0] : match.blue[0];
      const vote = () => last.clickIn(match.channel, 'Red Wins');
      const leave = () => forge(quitter, dropId());

      const replies = await Promise.all(order === 'vote first' ? [vote(), leave()] : [leave(), vote()]);
      const left = replies[order === 'vote first' ? 1 : 0];
      await world.advance(TICK_MS);

      expect(left.content).toContain('The council decides who takes your place');
      expectOneOutcome(match, quitter);
      expect(world.results({ matchId: match.id }).length).toBeLessThanOrEqual(1);
      await expectPlayableToTheEnd();
      expectOneOutcome(match, quitter);
    });
  });

  // Was an attack that worked (fixed): the winner loses the encounter. The match is completed and its MatchResult stored (and rated) as a win for Red,
  // but the runner only hears of it (onMatchEnd) after everything was announced. A withdrawal in that time finds no
  // outcome to store first, the team forfeits, and the result is "not counted" when it arrives. The same happens in
  // the tests above whenever a winner withdraws in the tick of the deciding vote, also when the vote came first.
  it('while the result of the won game is still being announced (slow Discord): the win stands', async () => {
    await start();
    await run();
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');
    const gate = world.discord.pause('channel.send');
    const vote = last.clickIn(match.channel, 'Red Wins');
    await gate.reached;
    expect(match.doc()).toMatchObject({ state: 'completed', winningTeam: 1 });

    const leave = forge(match.red[0], dropId());
    await world.settle();
    gate.release();
    await Promise.all([vote, leave]);
    await world.advance(TICK_MS);

    // The match is over and stored as won by Red; the withdrawal comes after it.
    expect(expectOneOutcome(match, match.red[0])).toBe('win');
  });

  // Was an attack that worked (fixed): the winner loses the encounter. TournamentRunner.withdraw() stores the waiting results first, but
  // storeOutcomes() swallows a failure and the withdrawal goes ahead without them: a forfeit instead of the win.
  it('while the store refuses the result of the won game: the win stands', async () => {
    await start();
    await run();
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');
    world.tournamentStore.failNext('appendEvents');
    await last.clickIn(match.channel, 'Red Wins');
    expect(service(world).getRunner().pendingOutcomes()).toBe(1);

    // The store fails once more, for the result; the withdrawal itself would get through.
    world.tournamentStore.failNext('appendEvents');
    await forge(match.red[0], dropId());
    await world.advance(2 * TICK_MS);

    expect(reportsOf(match).map((event) => event.winner)).toEqual(['A']);
    expect(events('encounterForfeited')).toEqual([]);
  });

  it('in the tick of the deciding vote with a standby player waiting: the game counts once', async () => {
    await start();
    await run({}, world.players(...names(9)));
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');
    const quitter = match.red[0];

    await Promise.all([forge(quitter, dropId()), last.clickIn(match.channel, 'Red Wins')]);
    await world.advance(CLOSE_MS + TICK_MS);

    const state = coreState(lastTournament(world));
    expect(events('playerSubstituted')).toEqual([]);
    expect(state.standby).toHaveLength(1);
    expect(state.teams.find((team) => team.formerPlayers.includes(quitter.id))?.withdrawn).toBe(false);
    expect(events('encounterForfeited')).toEqual([]);
    // The game goes on, so the vote counts whichever was first.
    expect(reportsOf(match)).toHaveLength(1);
    const results = world.results({ encounterId: match.encounterId });
    expect(results).toHaveLength(reportsOf(match).length);
    await expectPlayableToTheEnd();
  });

  it('in the middle of the map bans: the match ends, the opponent gets the walkover when time is up, old buttons are dead', async () => {
    await start({ gamemodes: mapSelectionGamemodes() });
    await run();
    const [match] = liveMatches(world);
    for (const player of match.players) await player.clickIn(match.channel, 'Ready Up!');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(match.doc().state).toBe('map_selection');
    // A stranger does not ban, and Blue does not ban in Red's turn.
    expectRefusal(await forge(mallory, mapButtonId(match, 'ctf_one')), NOT_IN_MATCH);
    expect((await forge(match.blue[0], mapButtonId(match, 'ctf_one'))).content).toContain('turn to ban a map!');
    expect(bannedMaps(match)).toEqual([]);
    const ban = mapButtonId(match, 'ctf_two');
    await match.red[0].clickIn(match.channel, 'Ban ctf_one');

    const reply = await drop(match.blue[0]);
    await world.settle();

    expect(reply.content).toContain('The council decides who takes your place');
    expect(coreState(activeTournament(world)).encounters[match.encounterId].forfeit).toBeNull();
    expect(match.doc()).toMatchObject({ outcome: 'cancelled' });
    expect(match.channel.deleted).toBe(true);
    await world.advance(5 * MINUTE + TICK_MS);
    const encounter = coreState(activeTournament(world)).encounters[match.encounterId];
    expect(encounterOutcome(encounter)).toMatchObject({ decided: true, winner: 'A', by: 'forfeit' });
    expect(match.doc()).toMatchObject({ outcome: 'cancelled' });
    expect(match.channel.deleted).toBe(true);
    await deadClick(match.blue[1], ban);
    await expectPlayableToTheEnd();
  });

  // Was an attack that worked (fixed): the tournament never ends. The withdrawal decides the final, so the log is 'completed'; TournamentRunner.step()
  // then breaks out before reconcile(), the only place that ends matches the log no longer wants. The match of the
  // final stays open, and finishCompletion() waits for runner.liveMatches() to become empty. During the ready-up that
  // heals after five minutes (the ready timeout). Once the game is being played nothing ends it (the vote timeout only
  // waits): four hours later the tournament is still active, the finalists who did not withdraw are "already in a
  // match", no ranking is final and no other tournament can be created.
  it.each([
    ['one finalist', false, false],
    ['one finalist, with the game being played', true, false],
    ['both finalists', false, true],
    ['both finalists, with the game being played', true, true],
  ])('by a player of %s: the tournament completes with a ranking', async (_, playing, both) => {
    await start();
    await run();
    const final = await toTheFinal();
    if (playing) await readyMatch(world, final);

    const quitters = both ? [final.red[0], final.blue[0]] : [final.red[0]];
    const replies = await Promise.all(quitters.map((player) => forge(player, dropId())));
    for (const reply of replies) expect(reply.content).toContain('The council decides who takes your place');
    // The game goes on when it has begun; the others decide it. Otherwise the team has five minutes to be completed.
    if (playing) {
      for (const player of final.players) {
        if (!quitters.includes(player)) await player.tryClickIn(final.channel, 'Blue Wins');
      }
      if (both) {
        // Two votes of four are no majority: the council decides.
        await world
          .admin()
          .slash('match_force_result', { in: weeklyChannel(world), options: { match: final.id, team: 'blue' } });
      }
    }
    await world.advance(5 * MINUTE + CLOSE_MS + 4 * TICK_MS);
    if (playing) await playToEnd(world);
    await world.advance(5 * MINUTE + CLOSE_MS + 4 * TICK_MS);
    expect(lastTournament(world).record.status).toBe('completed');
    const state = coreState(lastTournament(world));
    const ranking = getFinalRanking(state)!;
    expect(ranking.map((entry) => entry.rank)).toEqual([1, 2, 3, 4]);
    const teamOf = (player: ScriptedPlayer) =>
      state.teams.find((team) => [...team.players, ...team.formerPlayers].includes(player.id))!.id;
    if (!both) {
      expect(ranking.slice(0, 2).map((entry) => entry.teamId)).toEqual([teamOf(final.blue[0]), teamOf(final.red[0])]);
    }
    expect(final.channel.deleted).toBe(true);
    for (const player of players) expect(world.playerDoc(player)?.currentMatch ?? null).toBeNull();
  });

  it('everybody at once: every click is answered and the tournament ends', async () => {
    await start();
    await run();

    const replies = await Promise.all(players.map((player) => forge(player, dropId())));
    await world.advance(CLOSE_MS + 2 * TICK_MS);

    expect(replies.every((reply) => reply.content.length > 0 && reply.ephemeral === true)).toBe(true);
    const done = lastTournament(world);
    expect(done.record.status).toBe('completed');
    expect(getFinalRanking(coreState(done))).toHaveLength(4);
    expect(world.results()).toEqual([]);
  });

  it('twice at the same moment: one withdrawal, one no-show, one question to the council', async () => {
    await start();
    await run({}, world.players(...names(9)));
    const quitter = liveMatches(world)[0].red[0];

    const replies = await Promise.all(Array.from({ length: 5 }, () => forge(quitter, dropId())));

    expect(replies.filter((reply) => reply.content.startsWith('You have withdrawn'))).toHaveLength(1);
    expect(replies.filter((reply) => reply.content === 'You are not playing in this tournament.')).toHaveLength(4);
    expect(events('playerSubstituted')).toEqual([]);
    expect(council('is short of a player (left:')).toHaveLength(1);
    expect(events('noShowRecorded')).toMatchObject([{ kind: 'midEventDrop', playerId: quitter.id }]);
    await expectPlayableToTheEnd();
  });
});

describe('check-in', () => {
  beforeEach(() => start());

  async function openCheckIn(who: ScriptedPlayer[]): Promise<void> {
    players = who;
    await createTournament(world, { name: 'Test Cup', team_size: 2, rated: false });
    await enrol(world, players);
    await startNow(world);
  }

  it('is only ever for oneself: no forged id checks somebody else in or out', async () => {
    await openCheckIn([mallory, ...world.players(...names(8))]);
    const [victim, checkedIn] = players.slice(1);
    await checkedIn.click(statusMessage(world), 'Check in');
    const { id } = activeTournament(world).record;

    for (const target of [victim, checkedIn]) {
      for (const action of ['checkin', 'uncheck']) {
        const reply = await forge(mallory, `t:${id}:${action}:${target.id}`);
        expect(reply.ephemeral).toBe(true);
      }
    }

    const { enrolments } = activeTournament(world).meta;
    expect(enrolments[victim.id].checkedInAt ?? null).toBeNull();
    expect(enrolments[checkedIn.id].checkedInAt).toEqual(expect.any(Number));
  });

  it('is refused to somebody who is not signed up, or withdrew', async () => {
    await openCheckIn(world.players(...names(8)));
    const needsSignUp = 'You are not signed up for this tournament. Press Enrol first, then Check in.';

    expectRefusal(await mallory.click(statusMessage(world), 'Check in'), needsSignUp);
    expectRefusal(
      await mallory.click(statusMessage(world), 'Undo check-in'),
      'You are not signed up for this tournament.',
    );
    await players[0].click(statusMessage(world), 'Check in');
    await players[0].click(statusMessage(world), 'Withdraw');
    expectRefusal(await players[0].click(statusMessage(world), 'Check in'), needsSignUp);

    expect(activeTournament(world).meta.enrolments[mallory.id]).toBeUndefined();
    expect(activeTournament(world).meta.enrolments[players[0].id].status).toBe('withdrawn');
  });

  it('a withdrawal takes the check-in with it: signing up again needs a new one', async () => {
    await openCheckIn([...world.players(...names(8)), mallory]);
    await checkIn(world, players);
    await mallory.click(statusMessage(world), 'Withdraw');
    await mallory.click(statusMessage(world), 'Enrol');

    await passStart(world);

    const state = coreState(activeTournament(world));
    expect([...state.standby, ...state.teams.flatMap((team) => team.players)]).not.toContain(mallory.id);
    expect(events('noShowRecorded')).toMatchObject([{ kind: 'missedCheckIn', playerId: mallory.id }]);
  });

  it('cannot be done or undone, and nobody signs up or out, once the tournament is running', async () => {
    const eight = world.players(...names(8));
    await run({}, [...eight, mallory], eight);
    const { id } = activeTournament(world).record;
    const before = facts();
    const enrolments = JSON.stringify(activeTournament(world).meta.enrolments);
    const closed = '**Test Cup** is running; check-in is closed.';
    const signUpClosed = '**Test Cup** is running: the sign-up is closed.';

    // mallory forgot to check in and is out; p1 plays and would like not to have checked in.
    for (const player of [mallory, eight[0], world.player('passer-by')]) {
      expectRefusal(await forge(player, `t:${id}:checkin`), closed);
      expectRefusal(await forge(player, `t:${id}:uncheck`), closed);
      expectRefusal(await forge(player, `t:${id}:enrol`), signUpClosed);
      expectRefusal(await forge(player, `t:${id}:withdraw`), signUpClosed);
    }

    expect(facts()).toBe(before);
    expect(JSON.stringify(activeTournament(world).meta.enrolments)).toBe(enrolments);
    expectRefusal(await forge(mallory, dropId()), 'You are not playing in this tournament.');
    await expectPlayableToTheEnd();
  });

  describe('a storm of clicks at the deadline', () => {
    /** The draft and the stored list agree: who plays had checked in, and nobody is in two places. */
    function expectConsistentDraft(): void {
      const stored = lastTournament(world);
      const state = coreState(stored);
      const { enrolments } = stored.meta;
      const teams = state.teams.flatMap((team) => team.players);
      const dropped = events('noShowRecorded').map((event) => event.playerId as string);
      const placed = [...teams, ...state.standby, ...dropped];
      expect(placed).toHaveLength(new Set(placed).size);
      for (const playerId of [...teams, ...state.standby]) {
        expect(['enrolled', 'waitlisted']).toContain(enrolments[playerId].status);
        expect(enrolments[playerId].checkedInAt).toEqual(expect.any(Number));
        expect(enrolments[playerId].checkedInAt).toBeLessThan(closesAt(stored.meta));
      }
      for (const playerId of dropped) expect(enrolments[playerId].checkedInAt ?? null).toBeNull();
      const signedUp = Object.values(enrolments).filter((one) => ['enrolled', 'waitlisted'].includes(one.status));
      expect(signedUp.map((one) => one.playerId).sort()).toEqual([...placed].sort());
      expect(events('teamsFinalised')).toHaveLength(1);
      expect(events('layoutFrozen')).toHaveLength(1);
    }

    /** Every button by many players, all in one tick. */
    function storm(): Promise<InteractionResult>[] {
      const { id } = activeTournament(world).record;
      const late = world.players(...names(6, 'late'));
      const click = (player: ScriptedPlayer, action: string) => forge(player, `t:${id}:${action}`);
      return [
        ...players.slice(0, 4).map((player) => click(player, 'uncheck')),
        ...players.slice(10, 16).map((player) => click(player, 'checkin')),
        ...players.slice(4, 6).map((player) => click(player, 'withdraw')),
        ...late.flatMap((player) => [click(player, 'enrol'), click(player, 'checkin')]),
        ...players.slice(0, 2).map((player) => click(player, 'checkin')),
        ...players.slice(5, 7).flatMap((player) => [click(player, 'withdraw'), click(player, 'enrol')]),
        click(mallory, 'checkin'),
        click(mallory, 'uncheck'),
        click(mallory, 'dropyes'),
      ];
    }

    beforeEach(async () => {
      await openCheckIn(world.players(...names(16)));
      await checkIn(world, players.slice(0, 10));
    });

    // The tick that drafts runs in the same millisecond in which check-in closes. Timers of one moment fire in the order they
    // were set, so a storm that is set before the last tick (30 s earlier) comes before it, a later one after it.
    it.each([
      ['a millisecond before the draw', 1, 1],
      ['in the millisecond of the draw, before the tick', 0, 2 * TICK_MS],
      ['in the millisecond of the draw, after the tick began', 0, 1],
    ])('%s', async (_, before, setAhead) => {
      const draws = drawsAt(world);
      await world.advance(draws - before - setAhead - Date.now());
      expect(activeTournament(world).meta.phase).toBe('checkin');
      let clicks: Promise<InteractionResult>[] = [];
      setTimeout(() => (clicks = storm()), setAhead);

      await world.advance(setAhead + TICK_MS + MESSAGE_UPDATE_MS);
      const replies = await Promise.all(clicks);

      expect(replies).toHaveLength(33);
      expect(replies.every((reply) => reply.content.length > 0)).toBe(true);
      expect(lastTournament(world).meta.phase).toBe('running');
      expectConsistentDraft();
      await playToEnd(world);
      expect(lastTournament(world).record.status).toBe('completed');
    });

    it('while the draft is being stored by a slow store: all of them are too late', async () => {
      const draws = drawsAt(world);
      const list = () =>
        Object.values(activeTournament(world).meta.enrolments).map(({ playerId, status, seq, checkedInAt }) => ({
          playerId,
          status,
          seq,
          checkedInAt,
        }));
      const enrolments = list();
      await world.advance(draws - 1 - Date.now());
      const gate = world.tournamentStore.pause('appendEvents');
      const clock = world.advance(TICK_MS);
      await gate.reached;

      const clicks = storm();
      await world.settle();
      gate.release();
      const replies = await Promise.all(clicks);
      await clock;
      await world.settle();

      expect(replies.every((reply) => reply.content.length > 0)).toBe(true);
      expect(list()).toEqual(enrolments);
      const state = coreState(activeTournament(world));
      expect(state.teams).toHaveLength(5);
      expect(events('noShowRecorded')).toHaveLength(6);
      expectConsistentDraft();
    });
  });
});

describe('the queues while a tournament is played', () => {
  beforeEach(() => start());

  const refusal = () =>
    tournamentBlockJoinRefusal({ tournamentId: activeTournament(world).record.id, tournamentName: 'Test Cup' });

  it('are closed for players and standby players, open for others, and open again afterwards', async () => {
    await run({}, [...world.players(...names(8)), mallory]);
    const queue = world.channel('duel-1v1');
    expect(coreState(activeTournament(world)).standby).toEqual([mallory.id]);

    expectRefusal(await mallory.clickIn(queue, 'Join Queue'), refusal());
    // A player who has a match right now is told about that first; between the rounds it is the tournament.
    expect((await players[0].clickIn(queue, 'Join Queue')).content).toBe('You are already in a match!');
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    for (const player of players) expectRefusal(await player.clickIn(queue, 'Join Queue'), refusal());
    // Also right after a restart.
    await world.restartBot({ kill: true });
    for (const player of players) expectRefusal(await player.clickIn(queue, 'Join Queue'), refusal());
    expect(world.playerDoc(players[0])?.currentQueues).toEqual([]);

    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    await joinQueue(queue, [mallory, players[0]]);
    expect(matchOf(world, mallory).players).toHaveLength(2);
  });

  it('take a player back right after the withdrawal, and the mate when the team is out', async () => {
    await run({}, [...world.players(...names(8)), mallory]);
    const queue = world.channel('duel-2v2');

    expect((await drop(mallory)).content).toContain('You are off the standby list');
    await mallory.clickIn(queue, 'Join Queue');
    expect(world.playerDoc(mallory)?.currentQueues).toEqual(['duel_2v2']);

    const match = liveMatches(world)[0];
    expect((await drop(match.red[0])).content).toContain('You can join queues again');
    await world.settle();
    await joinQueue(queue, [match.red[0]]);
    expect((await match.red[1].clickIn(queue, 'Join Queue')).content).toContain('Test Cup');
    expect((await drop(match.red[1])).content).toContain('so it is out');
    await world.settle();
    await joinQueue(queue, [match.red[1]]);
    for (const player of match.red) expect(world.playerDoc(player)?.currentQueues).toEqual(['duel_2v2']);
    // The opponents got the walkover and still play the tournament.
    expectRefusal(await match.blue[0].clickIn(queue, 'Join Queue'), refusal());
  });

  it('cannot be reached through the auto-join button of a tournament match', async () => {
    await run();
    const [match] = liveMatches(world);
    await playMatch(world, match, 'red');

    await forge(match.red[0], `autojoin_queue_${match.id}`);
    await world.advance(CLOSE_MS + TICK_MS);

    expect(world.playerDoc(match.red[0])?.currentQueues ?? []).toEqual([]);
  });

  it('are left by those who wait in them when the tournament starts', async () => {
    players = world.players(...names(8));
    await createTournament(world, { name: 'Test Cup', team_size: 2, rated: false });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    await joinQueue(world.channel('duel-2v2'), players.slice(0, 3));

    await passStart(world);
    await joinQueue(world.channel('duel-2v2'), [mallory]);

    // One more player would have filled the queue.
    expect(world.matches().every((match) => match.queueId.startsWith('tournament:'))).toBe(true);
    expect(world.playerDoc(players[0])?.currentQueues).toEqual([]);
    await expectPlayableToTheEnd();
  });

  /** mallory plays in two tournaments, has no match right now, leaves one of them and tries to queue at once. */
  async function leaveOneOfTwo(left: string, stays: string): Promise<void> {
    await world.dispose();
    await start({ gamemodes: TWO_GAMEMODES });
    const both = [mallory, ...world.players(...names(3))];
    await runTournament(world, both, { options: { rated: false }, gamemodeId: 'solo' });
    await runTournament(world, [...both, ...world.players('x1', 'x2', 'x3', 'x4')], {
      options: { team_size: 2, rated: false },
      gamemodeId: 'duel',
    });
    // On to a moment when mallory has no match in either of them.
    for (const match of liveMatches(world, 'solo')) await playMatch(world, match, 'red');
    for (const match of liveMatches(world, 'duel')) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    expect(world.playerDoc(mallory)?.currentMatch).toBeNull();
    const teams = coreState(activeTournament(world, stays)).teams;
    expect(teams.find((team) => team.players.includes(mallory.id))?.withdrawn).toBe(false);

    await forge(mallory, `t:${activeTournament(world, left).record.id}:dropyes`);
    const reply = await mallory.clickIn(world.channel('duel-1v1'), 'Join Queue');

    expect(reply.content).toBe(tournamentBlockJoinRefusal({ tournamentId: '', tournamentName: 'Test Cup' }));
    expect(world.playerDoc(mallory)?.currentQueues ?? []).toEqual([]);
  }

  it('stay closed for somebody who plays two tournaments and leaves the one that was not checked last', () =>
    leaveOneOfTwo('solo', 'duel'));

  // Was an attack that worked (fixed): "You joined the Duel 1v1 queue!". PlayerService holds one tournament block per player, so the two tournaments
  // overwrite each other's with every step; leaving the one that wrote last lifts the only block there is, until the
  // next step of the other one (up to 30 s). A match found in that time makes the other team wait and then forfeit.
  it('stay closed for somebody who plays two tournaments and leaves the one that was checked last', () =>
    leaveOneOfTwo('duel', 'solo'));
});

describe('players who are out, and players who wait', () => {
  beforeEach(() => start());

  it('a withdrawn player presses the old match buttons, My match and Withdraw again', async () => {
    await run({}, [mallory, ...world.players(...names(7))]);
    const match = liveMatchOf(world, mallory);
    await readyMatch(world, match);
    await mallory.clickIn(match.channel, 'Red Wins');
    await drop(mallory);
    await world.settle();
    const before = facts();

    // The game goes on without a say of theirs.
    for (const id of matchButtons(match)) await forge(mallory, id);
    expect(match.doc().state).toBe('in_progress');
    expect((await mallory.click(statusMessage(world), 'My match')).content).toBe(
      'You are not playing in this tournament.',
    );
    expectRefusal(await mallory.click(statusMessage(world), 'Withdraw'), 'You are not playing in this tournament.');
    expectRefusal(await forge(mallory, dropId()), 'You are not playing in this tournament.');
    // The mate plays the game to its end.
    const mate = [match.red, match.blue].find((team) => team.includes(mallory))!.find((one) => one !== mallory)!;
    expect((await mate.click(statusMessage(world), 'My match')).content).toContain(`<#${match.channel.id}>`);

    expect(facts()).toBe(before);
    await expectPlayableToTheEnd();
  });

  it('a player who was replaced cannot act in the match of the substitute', async () => {
    await run({}, world.players(...names(9)));
    const old = liveMatches(world)[0];
    const quitter = old.red[0];
    const substitute = world.playerById(coreState(activeTournament(world)).standby[0]);
    expect((await drop(quitter)).content).toContain('The council decides who takes your place');
    await fillOpenPlace(world, world.admin());
    await world.advance(TICK_MS);

    const fresh = liveMatchOf(world, substitute);
    expect(fresh).toMatchObject({ encounterId: old.encounterId, gameNumber: 1 });
    expect(quitter.canSee(fresh.channel)).toBe(false);
    for (const id of matchButtons(old)) await deadClick(quitter, id);
    for (const id of matchButtons(fresh)) expectRefusal(await forge(quitter, id), NOT_IN_MATCH);

    expect(fresh.doc().readyPlayers).toEqual([]);
    await expectPlayableToTheEnd();
  });

  it('a standby player presses the buttons of a live match', async () => {
    await run({}, [...world.players(...names(8)), mallory]);
    const [match] = liveMatches(world);
    const before = facts();

    expectRefusal(await forge(mallory, `ready_${match.id}`), NOT_IN_MATCH);
    await readyMatch(world, match);
    expectRefusal(await forge(mallory, `vote_team1_${match.id}`), NOT_IN_MATCH);
    expect((await mallory.click(statusMessage(world), 'My match')).content).toContain('You are on standby (place 1)');

    expect(match.doc().votes).toEqual({ team1: [], team2: [], cancel: [] });
    expect(facts()).toBe(before);
    await expectPlayableToTheEnd();
  });

  it('somebody who does not play presses My match and Withdraw', async () => {
    await run();
    const before = facts();

    for (const action of ['mymatch', 'drop', 'dropyes']) {
      const { id } = activeTournament(world).record;
      expectRefusal(await forge(mallory, `t:${id}:${action}`), 'You are not playing in this tournament.');
    }

    expect(facts()).toBe(before);
  });
});

describe('the commands of the administrators', () => {
  beforeEach(() => start());

  it('/tournament_start_now is refused before the start, for a stranger and for a player', async () => {
    players = [mallory, ...world.players(...names(7))];
    await createTournament(world, { name: 'Test Cup', team_size: 2 });
    await enrol(world, players);
    const before = JSON.stringify(activeTournament(world));

    for (const attacker of [mallory, world.player('passer-by')]) {
      const reply = await attacker.slash('tournament_start_now', {
        in: weeklyChannel(world),
        force: true,
        options: { minutes: 1 },
      });
      expectRefusal(reply, NOT_ADMIN);
    }

    expect(JSON.stringify(activeTournament(world))).toBe(before);
  });

  it('none of them works for a player or a stranger while the tournament runs', async () => {
    await run({}, [mallory, ...world.players(...names(7))]);
    const match = liveMatchOf(world, mallory);
    await readyMatch(world, match);
    const before = facts();
    const id = match.id.slice(0, 8);

    for (const attacker of [mallory, world.player('passer-by')]) {
      for (const [command, options] of [
        ['tournament_start_now', {}],
        ['tournament_cancel', { reason: 'lol' }],
        ['match_force_result', { match: id, team: 'red' }],
        ['match_force_result', { match: match.id, team: 'blue' }],
        ['match_cancel', { match: id }],
      ] as Array<[string, CommandOptions]>) {
        expectRefusal(await attacker.slash(command, { in: weeklyChannel(world), force: true, options }), NOT_ADMIN);
      }
    }

    expect(match.doc().state).toBe('in_progress');
    expect(facts()).toBe(before);
    expect(activeTournament(world).meta.phase).toBe('running');
    await expectPlayableToTheEnd();
  });

  it('/match_cancel by an administrator starts the game again: no result, and the old buttons are dead', async () => {
    await run();
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');

    await world.admin().slash('match_cancel', { in: councilChannel(world), options: { match: match.id.slice(0, 8) } });
    await deadClick(last, `vote_team1_${match.id}`);
    await world.advance(TICK_MS);

    const fresh = liveMatchOf(world, last);
    expect(fresh).toMatchObject({ encounterId: match.encounterId, gameNumber: 1 });
    expect(reportsOf(match)).toEqual([]);
    await expectPlayableToTheEnd();
  });

  it('/match_force_result in the moment of the deciding vote: one result', async () => {
    await run();
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');

    await Promise.all([
      last.clickIn(match.channel, 'Red Wins'),
      world.admin().slash('match_force_result', {
        in: councilChannel(world),
        options: { match: match.id.slice(0, 8), team: 'blue' },
      }),
    ]);
    await world.advance(TICK_MS);

    const [result] = world.results({ matchId: match.id });
    expect(reportsOf(match).map((event) => event.winner)).toEqual([result.winningTeam === 1 ? 'A' : 'B']);
    await expectPlayableToTheEnd();
  });
});

describe('a store that fails or is slow around a result', () => {
  let match: TournamentMatch;
  let last: ScriptedPlayer;

  beforeEach(async () => {
    await start();
    await run({ rated: true });
    [match] = liveMatches(world);
    await readyMatch(world, match);
    last = await voteToTheBrink(match, 'red');
  });

  const expectOneResult = (): void => {
    expect(reportsOf(match).map((event) => event.winner)).toEqual(['A']);
    expect(world.results({ encounterId: match.encounterId })).toHaveLength(1);
    expect(world.ratings({ matchId: match.id })).toHaveLength(4);
  };

  it.each([
    ['the append fails', 'appendEvents', false],
    ['the append arrives but its answer is lost', 'appendEvents', true],
    ['the read fails', 'load', false],
  ] as const)('%s: the result is neither lost nor doubled', async (_, op, applied) => {
    world.tournamentStore.failNext(op, { applied });

    const reply = await last.clickIn(match.channel, 'Red Wins');
    expect(reply.content).toBe('You voted for Red!');
    await world.advance(TICK_MS + CLOSE_MS);

    expectOneResult();
    expect(council('could not be saved yet')).toEqual([]);
    await expectPlayableToTheEnd();
    expectOneResult();
  });

  it('the store hangs: clicks are acknowledged, and everything is stored once when it is back', async () => {
    const gate = world.tournamentStore.pause('appendEvents');
    await last.clickIn(match.channel, 'Red Wins');
    await gate.reached;
    expect(reportsOf(match)).toEqual([]);
    expectRefusal(await forge(last, `vote_team1_${match.id}`), VOTING_OVER);
    // My match only reads, so it does not wait; a withdrawal waits its turn (behind the result), but is acknowledged.
    expect((await last.click(statusMessage(world), 'My match')).content).not.toBe('');
    const quitter = match.blue[0];
    const leaving = new EmulatedButtonInteraction(world.discord, quitter.user, statusMessage(world), dropId());
    const leave = world.interact(leaving);
    await world.settle();
    expect(leaving.deferred).toBe(true);
    await world.advance(CLOSE_MS + 2 * TICK_MS);
    expect(liveMatches(world).map((live) => live.encounterId)).not.toContain(match.encounterId);

    gate.release();
    expect((await leave).content).toContain('The council decides who takes your place');
    await world.advance(TICK_MS);

    expectOneResult();
    await expectPlayableToTheEnd();
    expectOneResult();
  });

  it('the store fails for minutes: the council is told once, the game is not played again, the result arrives', async () => {
    for (let failure = 0; failure < 6; failure++) world.tournamentStore.failNext('appendEvents');

    await last.clickIn(match.channel, 'Red Wins');
    await world.advance(CLOSE_MS + 2 * TICK_MS);

    expect(council('could not be saved yet')).toHaveLength(1);
    expect(reportsOf(match)).toEqual([]);
    expect(liveMatches(world).map((live) => live.encounterId)).not.toContain(match.encounterId);

    await world.advance(5 * TICK_MS);
    expect(council('could not be saved yet')).toHaveLength(1);
    expectOneResult();
    await expectPlayableToTheEnd();
    expectOneResult();
  });

  it('a withdrawal that is not stored is not confirmed; one whose answer is lost is found in the log and confirmed', async () => {
    const notStored =
      '⚠️ That may not have been saved. Please try again in a moment (doing it twice does no harm); if it keeps failing, tell an administrator.';
    const quitter = match.blue[0];
    world.tournamentStore.failNext('appendEvents');
    expectRefusal(await forge(quitter, dropId()), notStored);
    await world.advance(TICK_MS);
    expect(match.doc().state).toBe('in_progress');
    expect(events('playerWithdrawn')).toEqual([]);

    // The answer of the store is lost but the withdrawal arrived: the bot looks, and confirms it.
    world.tournamentStore.failNext('appendEvents', { applied: true });
    expect((await forge(quitter, dropId())).content).toMatch(/^You have withdrawn from \*\*Test Cup\*\*/);
    expect((await forge(quitter, dropId())).content).toBe('You are not playing in this tournament.');
    await world.advance(TICK_MS);

    expect(events('playerWithdrawn')).toHaveLength(1);
    expect(match.doc().state).toBe('in_progress');
    await expectPlayableToTheEnd();
  });

  // Was an attack that worked (fixed): as below, for a withdrawal. handleDrop() leaves with "not stored" before it tells the council and the
  // mate; the next tick ends the match, and nobody is told why.
  it('a withdrawal whose answer from the store is lost: the council hears of it', async () => {
    world.tournamentStore.failNext('appendEvents', { applied: true });
    await forge(match.blue[0], dropId());
    await world.advance(TICK_MS);

    expect(events('playerWithdrawn')).toHaveLength(1);
    expect(council(match.blue[0].mention)).toHaveLength(1);
  });

  // Was an attack that worked (fixed): the council hears nothing. The notes are collected while the events are made; when the append arrived
  // but rejected, the repeated change finds the encounter decided, adds nothing and makes no note.
  it('a forfeit whose answer from the store is lost: it is stored once, and the council hears of it', async () => {
    const [, other] = liveMatches(world);
    world.tournamentStore.failNext('appendEvents', { applied: true });

    await world.advance(TOURNAMENT_READY_MS + CLOSE_MS + TICK_MS);

    expect(events('encounterForfeited')).toMatchObject([{ encounterId: other.encounterId, by: 'both' }]);
    expect(events('noShowRecorded')).toHaveLength(4);
    expect(council('Ready-up timed out')).toHaveLength(1);
  });
});

describe('Discord failing in the middle of the event', () => {
  beforeEach(async () => {
    await start();
    await run();
  });

  it('the match category is deleted: the running games go on, the next ones get a new category', async () => {
    const { matchCategoryId } = activeTournament(world).meta.channels;
    const category = world.channels().find((channel) => channel.id === matchCategoryId)!;
    const [match, other] = liveMatches(world);
    await readyMatch(world, match);

    world.discord.deleteChannelManually(category);
    await world.advance(TICK_MS);

    expect(liveMatches(world).map((live) => live.id)).toEqual([match.id, other.id]);
    await voteWinner(world, match, 'red');
    await playMatch(world, other, 'red');
    await expectPlayableToTheEnd();
    expect(events('gameReported').filter((event) => event.encounterId === match.encounterId)).toHaveLength(1);
    // Nothing is left behind: no category, no match channel.
    expect(world.channels().filter((channel) => channel.name.includes('test-cup'))).toEqual([]);
    expect(world.channels().filter((channel) => channel.name.includes('Test Cup'))).toEqual([]);
  });

  it('a match channel is deleted with one vote missing: the game starts again, and counts once', async () => {
    const [match, other] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');

    world.discord.deleteChannelManually(match.channel);
    await world.advance(2 * TICK_MS);

    const fresh = liveMatchOf(world, last);
    expect(fresh).toMatchObject({ encounterId: match.encounterId, gameNumber: 1 });
    expect(fresh.id).not.toBe(match.id);
    expect(council('was deleted. The game starts again')).toHaveLength(1);
    expect(liveMatchOf(world, other.players[0]).id).toBe(other.id);
    await deadClick(last, `vote_team1_${match.id}`);
    expect(reportsOf(match)).toEqual([]);
    await playMatch(world, fresh, 'blue');
    expect(reportsOf(fresh).map((event) => event.winner)).toEqual(['B']);
    expect(world.results({ encounterId: match.encounterId })).toHaveLength(1);
    await expectPlayableToTheEnd();
  });

  it('a match channel is deleted, and the deciding vote arrives before the bot notices: it counts, once', async () => {
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const last = await voteToTheBrink(match, 'red');

    world.discord.deleteChannelManually(match.channel);
    await forge(last, `vote_team1_${match.id}`);
    await world.advance(CLOSE_MS + TICK_MS);

    expect(reportsOf(match).map((event) => event.winner)).toEqual(['A']);
    expect(liveMatches(world).map((live) => live.encounterId)).not.toContain(match.encounterId);
    await expectPlayableToTheEnd();
  });

  it('a new match cannot be created: the council is told once, and it works when Discord is back', async () => {
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    for (let failure = 0; failure < 4; failure++) world.discord.failNext('channels.create');

    await nextMatches();
    await world.advance(3 * TICK_MS);

    expect(liveMatches(world)).toHaveLength(2);
    expect(council('could not be created').length).toBeLessThanOrEqual(2);
    expect(council('could not be created').length).toBeGreaterThan(0);
    await expectPlayableToTheEnd();
  });
});

it('players with closed DMs: everything works, the links are in the weekly channel', async () => {
  await start();
  players = world.players(...names(9));
  for (const player of players) player.user.dmsOpen = false;
  await run({}, players);
  const [match] = liveMatches(world);

  expect(players.flatMap(dmTexts)).toEqual([]);
  expect(weeklyChannel(world).history.some((message) => message.content.includes(`<#${match.channel.id}>`))).toBe(true);
  expect((await match.red[0].click(statusMessage(world), 'My match')).content).toContain(`<#${match.channel.id}>`);
  await drop(match.red[0]);
  await world.settle();
  await expectPlayableToTheEnd();
});
