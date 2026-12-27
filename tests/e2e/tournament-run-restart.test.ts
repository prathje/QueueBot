/**
 * Restarting the bot while a tournament is being played, gracefully and by killing it, in every sub-state. After
 * the restart everything is rebuilt from the store: a fresh match for every game that is due, nothing counted
 * twice, no game replayed, the queue block back, the same status message, the schedule as stored.
 */
import { ScriptedPlayer, World } from '../emulator';
import { banUntilDecided, mapSelectionGamemodes, MESSAGE_UPDATE_MS } from './helpers';
import {
  drawsAt,
  RESULT_STAYS_MS,
  activeTournament,
  checkIn,
  CLOSE_MS,
  coreState,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  liveMatches,
  MINUTE,
  passStart,
  playMatch,
  playToEnd,
  queueBlockOf,
  readyMatch,
  runTournament,
  startNow,
  statusMessage,
  TICK_MS,
  TournamentMatch,
  voteWinner,
  weeklyChannel,
} from './tournament_helpers';

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const count = (world: World, type: string): number =>
  lastTournament(world).events.filter((event) => event.type === type).length;
const weeklyPosts = (world: World, start: string): number =>
  weeklyChannel(world).history.filter((message) => message.content.startsWith(start)).length;

/** What must hold after any restart of a running tournament, and at its end. */
async function finishAndCheck(world: World, players: ScriptedPlayer[]): Promise<void> {
  await playToEnd(world);
  const done = lastTournament(world);
  const state = coreState(done);
  expect(done.record.status).toBe('completed');
  // Every reported game has exactly one stored result, and the other way round.
  const reported = Object.values(state.encounters).flatMap((encounter) =>
    encounter.games.filter((game) => game.result).map((game) => game.matchId),
  );
  const results = world.results({ tournamentId: done.record.id }).map((result) => result.matchId);
  expect([...reported].sort()).toEqual([...results].sort());
  expect(new Set(reported).size).toBe(reported.length);
  expect(count(world, 'gameReported')).toBe(reported.length);
  // Every round and the final were announced once, the teams once, the end once.
  for (let round = 1; round <= state.rounds.length; round++) {
    expect(weeklyPosts(world, `▶️ **Round ${round} of`)).toBe(1);
  }
  expect(weeklyPosts(world, '🏆 **The final of')).toBe(1);
  expect(weeklyPosts(world, '▶️ **Test Cup has started**')).toBe(1);
  expect(weeklyPosts(world, '🏁 **Test Cup is over.**')).toBe(1);
  expect(count(world, 'teamsFinalised')).toBe(1);
  expect(count(world, 'layoutFrozen')).toBe(1);
  for (const player of players) {
    expect(queueBlockOf(world, player)).toBeNull();
    expect(world.playerDoc(player)?.currentMatch ?? null).toBeNull();
  }
  expect(world.channels().filter((channel) => channel.type === 4 && channel.name === 'Test Cup')).toEqual([]);
}

/** After a restart: one fresh match per game that was running, for the same game, and the old ones are over. */
function expectFreshMatches(world: World, before: TournamentMatch[]): TournamentMatch[] {
  const after = liveMatches(world);
  expect(after.map((match) => [match.encounterId, match.gameNumber])).toEqual(
    before.map((match) => [match.encounterId, match.gameNumber]),
  );
  for (const [index, match] of after.entries()) {
    expect(match.id).not.toBe(before[index].id);
    expect(match.doc().state).toBe('ready_up');
    expect(match.players.map((player) => player.id).sort()).toEqual(
      before[index].players.map((player) => player.id).sort(),
    );
    expect(['cancelled', 'closed']).toContain(before[index].doc().state);
    expect(world.results({ matchId: before[index].id })).toEqual([]);
  }
  return after;
}

describe.each([
  ['a graceful restart', false],
  ['a kill', true],
])('%s of the bot', (_name, kill) => {
  let world: World;
  let players: ScriptedPlayer[];

  beforeEach(async () => {
    world = await World.start();
    players = world.players(...names(8));
  });

  afterEach(() => world.dispose());

  const restart = async (): Promise<void> => {
    await world.restartBot({ kill });
    await world.advance(MESSAGE_UPDATE_MS);
  };

  it('during check-in keeps who has checked in; the tournament starts at its time', async () => {
    await createTournament(world, { name: 'Test Cup', rated: false });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players.slice(0, 5));
    const statusId = statusMessage(world).id;

    await restart();

    expect(activeTournament(world).meta.phase).toBe('checkin');
    expect(statusMessage(world).id).toBe(statusId);
    expect(statusMessage(world).embed?.description).toContain('**Checked in:** 5 of 8');
    await checkIn(world, players.slice(5));
    await passStart(world);
    expect(activeTournament(world).meta.phase).toBe('running');
    expect(liveMatches(world)).toHaveLength(2);
    await finishAndCheck(world, players);
  });

  it('between the start and the first matches: the teams stay as drafted, the matches are created', async () => {
    await createTournament(world, { name: 'Test Cup', rated: false });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    // The teams are drafted and stored, but the phase change is lost and no match exists yet.
    await world.advance(drawsAt(world) - Date.now() - 1000);
    world.tournamentStore.failNext('updateMeta');
    await world.advance(TICK_MS);
    expect(count(world, 'teamsFinalised')).toBe(1);
    expect(activeTournament(world).meta.phase).toBe('checkin');
    const teams = coreState(activeTournament(world)).teams;

    await restart();

    expect(activeTournament(world).meta.phase).toBe('running');
    expect(coreState(activeTournament(world)).teams).toEqual(teams);
    expect(count(world, 'teamsFinalised')).toBe(1);
    expect(liveMatches(world)).toHaveLength(2);
    for (const player of players) expect(queueBlockOf(world, player)).not.toBeNull();
    await finishAndCheck(world, players);
  });

  it('during the ready-up: a fresh match for each game, the queue block and the status message are back', async () => {
    await runTournament(world, players, { options: { rated: false } });
    const before = liveMatches(world);
    await before[0].players[0].clickIn(before[0].channel, 'Ready Up!');
    const statusId = statusMessage(world).id;
    const events = lastTournament(world).events.length;

    await restart();

    expectFreshMatches(world, before);
    expect(lastTournament(world).events).toHaveLength(events);
    expect(statusMessage(world).id).toBe(statusId);
    expect(statusMessage(world).buttons.map((button) => button.label)).toEqual(['My match', 'Withdraw', '🔄 Refresh']);
    for (const player of players) {
      expect(queueBlockOf(world, player)).toMatchObject({ tournamentName: 'Test Cup' });
      expect((await player.clickIn(world.channel('duel-1v1'), 'Join Queue')).content).toBe(
        'You are already in a match!',
      );
    }
    await finishAndCheck(world, players);
  });

  it('during a game: the game is played again in a fresh match, the game that was decided is not', async () => {
    await runTournament(world, players, { options: { rated: false } });
    const [decided, running] = liveMatches(world);
    await playMatch(world, decided, 'blue');
    await readyMatch(world, running);
    await running.red[0].clickIn(running.channel, 'Red Wins');

    await restart();

    const [again] = expectFreshMatches(world, [running]);
    const state = coreState(activeTournament(world));
    expect(state.encounters[decided.encounterId].games[0]).toMatchObject({
      matchId: decided.id,
      result: { winner: 'B' },
    });
    expect(count(world, 'gameReported')).toBe(1);
    // The vote of the old match does not count in the new one.
    await readyMatch(world, again);
    expect(again.doc().votes).toEqual({ team1: [], team2: [], cancel: [] });
    await finishAndCheck(world, players);
  });

  it('during the break between the rounds: the break does not start again', async () => {
    await runTournament(world, players, { options: { rated: false } });
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS);
    const state = coreState(activeTournament(world));
    const startsAt = state.rounds[1].scheduledStart;
    expect(startsAt).toBeGreaterThan(Date.now());
    await world.advance(2 * MINUTE);

    await restart();

    expect(liveMatches(world)).toEqual([]);
    expect(coreState(activeTournament(world)).rounds[1].scheduledStart).toBe(startsAt);
    expect(count(world, 'roundPaired')).toBe(2);
    await world.advance(startsAt - Date.now() + TICK_MS);
    expect(liveMatches(world)).toHaveLength(2);
    expect(liveMatches(world).every((match) => match.encounterId.includes(':r2m'))).toBe(true);
    await finishAndCheck(world, players);
  });

  it('while the bot is down over the whole break: the round starts right after the start', async () => {
    await runTournament(world, players, { options: { rated: false } });
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS);

    if (kill) await world.killBot();
    else await world.shutdownBot();
    await world.advance(20 * MINUTE);
    await world.boot();
    await world.advance(MESSAGE_UPDATE_MS);

    expect(liveMatches(world)).toHaveLength(2);
    expect(count(world, 'roundPaired')).toBe(2);
    await finishAndCheck(world, players);
  });

  it('between the games of the best-of-three final: game one stays, game two gets a fresh match', async () => {
    await runTournament(world, players, { options: { rated: false } });
    let final: TournamentMatch | undefined;
    for (let guard = 0; guard < 60 && !final; guard++) {
      const matches = liveMatches(world);
      final = matches.find((match) => match.encounterId.endsWith(':final'));
      if (final) break;
      for (const match of matches) await playMatch(world, match, 'red');
      await world.advance(matches.length > 0 ? CLOSE_MS : TICK_MS);
    }
    expect(final).toBeDefined();
    await playMatch(world, final!, 'blue');
    // Game two exists already (or is about to): restart in between.
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    const gameTwo = liveMatches(world);
    expect(gameTwo.map((match) => match.gameNumber)).toEqual([2]);

    await restart();

    const [again] = expectFreshMatches(world, gameTwo);
    const encounter = coreState(activeTournament(world)).encounters[final!.encounterId];
    expect(encounter.games.map((game) => [game.matchId, game.result?.winner])).toEqual([[final!.id, 'B']]);
    await playMatch(world, again, 'blue');
    await world.advance(RESULT_STAYS_MS + TICK_MS);
    const done = lastTournament(world);
    expect(done.record.status).toBe('completed');
    expect(coreState(done).encounters[final!.encounterId].games.map((game) => game.result?.winner)).toEqual(['B', 'B']);
    await finishAndCheck(world, players);
  });

  it('right after the last result, before the end was announced: it is announced once, nothing is replayed', async () => {
    await runTournament(world, players, { options: { rated: false } });
    let final: TournamentMatch | undefined;
    for (let guard = 0; guard < 60; guard++) {
      const matches = liveMatches(world);
      final = matches.find((match) => match.encounterId.endsWith(':final') && match.gameNumber === 2);
      if (final) break;
      for (const match of matches) await playMatch(world, match, 'red');
      await world.advance(matches.length > 0 ? CLOSE_MS : TICK_MS);
    }
    expect(final).toBeDefined();
    await readyMatch(world, final!);
    // The result reaches the log, but the bot cannot note that the tournament is over.
    const gate = world.tournamentStore.pause('updateMeta');
    await voteWinner(world, final!, 'red');
    expect(count(world, 'gameReported')).toBe(8);
    expect(activeTournament(world).meta.phase).toBe('running');
    expect(weeklyPosts(world, '🏁')).toBe(0);

    if (kill) await world.killBot();
    else {
      gate.release();
      await world.shutdownBot();
    }
    await world.boot();
    await world.advance(CLOSE_MS + TICK_MS);

    expect(lastTournament(world).record.status).toBe('completed');
    expect(count(world, 'gameReported')).toBe(8);
    await finishAndCheck(world, players);
  });

  it('with a result that was stored but never reached the log: it is taken from the stored result, not replayed', async () => {
    await runTournament(world, players, { options: { rated: false } });
    const [match, other] = liveMatches(world);
    await readyMatch(world, match);
    // The log cannot be written while the deciding vote comes in.
    const gate = world.tournamentStore.pause('appendEvents');
    await voteWinner(world, match, 'blue');
    expect(world.results({ matchId: match.id })).toHaveLength(1);
    expect(count(world, 'gameReported')).toBe(0);

    if (kill) await world.killBot();
    else {
      // A graceful shutdown waits for the store; the result is then written by the shutdown or found at the start.
      const down = world.shutdownBot();
      gate.release();
      await world.drive(down);
    }
    await world.boot();
    await world.advance(MESSAGE_UPDATE_MS);

    const encounter = coreState(activeTournament(world)).encounters[match.encounterId];
    expect(encounter.games.map((game) => [game.matchId, game.result?.winner])).toEqual([[match.id, 'B']]);
    expect(count(world, 'gameReported')).toBe(1);
    // Only the other encounter gets a match again.
    expect(liveMatches(world).map((live) => live.encounterId)).toEqual([other.encounterId]);
    await finishAndCheck(world, players);
  });

  it('does not tell the council anything about a restart, and keeps the no-shows it had', async () => {
    await runTournament(world, players, { options: { rated: false } });
    const before = councilChannel(world).history.length;
    await restart();
    await world.advance(3 * TICK_MS);
    expect(councilChannel(world).history).toHaveLength(before);
    expect(coreState(activeTournament(world)).noShows).toEqual([]);
  });
});

describe.each([
  ['a graceful restart', false],
  ['a kill', true],
])('%s of the bot during the map selection', (_name, kill) => {
  let world: World;

  afterEach(() => world.dispose());

  it('starts the game again with a fresh match and a fresh map selection', async () => {
    world = await World.start({ gamemodes: mapSelectionGamemodes() });
    const players = world.players(...names(8));
    await runTournament(world, players, { options: { rated: false } });
    const before = liveMatches(world);
    for (const match of before) {
      for (const player of match.players) await player.clickIn(match.channel, 'Ready Up!');
    }
    await world.advance(MESSAGE_UPDATE_MS);
    expect(before.map((match) => match.doc().state)).toEqual(['map_selection', 'map_selection']);
    const pool: string[] = before[0].doc().mapPool;
    const first = before[0].doc().mapSelection.firstBanTeam === 1 ? before[0].red[0] : before[0].blue[0];
    await first.clickIn(before[0].channel, `Ban ${pool[0]}`);
    expect(before[0].doc().mapSelection.bans).toHaveLength(1);

    await world.restartBot({ kill });
    await world.advance(MESSAGE_UPDATE_MS);

    const after = expectFreshMatches(world, before);
    for (const match of after) {
      for (const player of match.players) await player.clickIn(match.channel, 'Ready Up!');
      await world.advance(MESSAGE_UPDATE_MS);
      expect(match.doc().mapSelection.bans).toEqual([]);
      await banUntilDecided(world, match);
      expect(match.doc().state).toBe('in_progress');
    }
    await finishAndCheck(world, players);
  });
});
