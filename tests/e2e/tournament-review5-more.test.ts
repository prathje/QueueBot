/**
 * Ratings, posts and seats when something fails at the wrong moment; and what players who are not in the council try
 * against undone replacements, seats, the count of matches and results that are stored again.
 */
import { ScriptedPlayer, World } from '../emulator';
import {
  appoint,
  confirmMenu,
  decide,
  dismiss,
  expectRatingsFollowLog,
  openMenu,
  postWith,
  ratingRows,
  stateOf,
  undo,
} from './council_helpers';
import {
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  liveMatches,
  MINUTE,
  passStart,
  playMatch,
  playToEnd,
  runTournament,
  service,
  startNow,
  statusMessage,
  storedTournaments,
  TICK_MS,
} from './tournament_helpers';
import {
  advanceTo,
  cycle,
  passClose,
  pickAll,
  POLL_CLOSE,
  pollMessage,
  pollOf,
  weeklyGamemodes,
  weeklyTexts,
  startWithOneVote,
} from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];
afterEach(() => world?.dispose());

const NAMES = ['ann', 'bob', 'cat', 'dan', 'eve'];
const OUT = 'out of the council election';
const press = (player: ScriptedPlayer, action: string, values?: string[]) => {
  const id = `t:${lastTournament(world).record.id}:${action}`;
  return values ? player.sendSelect(statusMessage(world), id, values) : player.sendClick(statusMessage(world), id);
};
const begin = async (count: number, options = {}): Promise<void> => {
  world = await startWithOneVote();
  players = world.players(...Array.from({ length: count }, (_, n) => NAMES[n] ?? `p${n}`));
  await runTournament(world, players, { options: { team_size: 1, ...options } });
  await world.advance(MINUTE);
};
const inCouncil = (player: ScriptedPlayer): boolean => player.canSee(councilChannel(world));
/** ann is elected by bob. */
const elected = async (options = {}, count = 5): Promise<void> => {
  world = await startWithOneVote();
  players = world.players(...NAMES, 'fay', 'gus', 'hal', 'ivy').slice(0, count);
  await createTournament(world, { name: 'Test Cup', team_size: 1, ...options });
  await enrol(world, players);
  await press(players[0], 'es');
  await press(players[1], 'ev', [players[0].id]);
  await startNow(world);
  await checkIn(world, players);
  await passStart(world);
  await world.advance(MINUTE);
  expect(inCouncil(players[0])).toBe(true);
};
const models = (): any => (world as any).db.models;

describe('ratings', () => {
  it('a result that is settled after later ones of the same players counts at its place, not at the end', async () => {
    await begin(4);
    const [late, other] = liveMatches(world);
    const real = models().MatchResult.updateOne;
    models().MatchResult.updateOne = (filter: any, ...rest: any[]) => {
      if (filter.matchId === late.id) throw new Error('away');
      return real.call(models().MatchResult, filter, ...rest);
    };
    await playMatch(world, late, 'red');
    await playMatch(world, other, 'red');
    for (let n = 0; n < 40 && liveMatches(world).length === 0; n++) await world.advance(TICK_MS);
    const [next] = liveMatches(world);
    expect(next.players.some((player) => late.players.includes(player))).toBe(true);
    await playMatch(world, next, 'blue');
    await world.advance(TICK_MS);
    expect(ratingRows(world).some((row) => row.includes(next.id))).toBe(true);
    expect(ratingRows(world).some((row) => row.includes(late.id))).toBe(false);
    models().MatchResult.updateOne = real;
    await world.advance(2 * TICK_MS);
    await expectRatingsFollowLog(world);
  });

  it('computing the ratings again fails: it is tried again until it works', async () => {
    await begin(4);
    const judge = appoint(world, 'judge');
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(TICK_MS);
    const ratings = (world.bot as any).gamemodes.get('duel').getRatingService();
    const real = ratings.recomputeRatings.bind(ratings);
    let failed = 0;
    ratings.recomputeRatings = async () => {
      failed++;
      throw new Error('away');
    };
    await decide(world, judge, 'Matches & results', ['R1 M1', 'over:1:B']);
    await world.advance(3 * TICK_MS);
    expect(failed).toBeGreaterThan(1);
    ratings.recomputeRatings = real;
    await world.advance(3 * TICK_MS);
    await expectRatingsFollowLog(world);
  });

  it.each([
    ['of the first game', false],
    ['that ends the tournament, which is over by the time the bot is back', true],
  ])('the database refuses a result %s and the bot dies: it is rated from the log', async (_, last) => {
    await begin(4);
    if (last) {
      await decide(world, appoint(world, 'judge'), 'Settings', ['final', 'bestOf', '1']);
      for (let n = 0; n < 40 && stateOf(world).final === null; n++) {
        for (const match of liveMatches(world)) await playMatch(world, match, 'red');
        await world.advance(TICK_MS);
      }
      for (let n = 0; n < 20 && liveMatches(world).length === 0; n++) await world.advance(TICK_MS);
    }
    const [match] = liveMatches(world);
    // Everything that writes a result fails until the bot is dead.
    const { db } = world as any;
    for (let n = 0; n < 50; n++) db.failNext('MatchResult.save');
    await playMatch(world, match, 'blue');
    await world.advance(2 * TICK_MS);
    expect(world.results({ matchId: match.id })).toEqual([]);
    db.failures.delete('MatchResult.save');
    await world.restartBot({ kill: true });
    await world.advance(5 * TICK_MS);
    const [stored] = world.results({ matchId: match.id });
    expect(stored).toMatchObject({ winningTeam: 2, acceptance: 'accepted', teams: match.doc().teams });
    expect(stored.map).toBe(match.doc().map);
    expect(stored.displayNames[match.players[0].id]).toBe(match.players[0].name);
    await expectRatingsFollowLog(world);
  });

  it('a game that the council decided without a match is not rated, though a match was made for it once', async () => {
    await begin(4);
    const judge = appoint(world, 'judge');
    const [match] = liveMatches(world);
    // The match ends without a result, and no new one can be made.
    const allow = world.discord.refuse('channels.create');
    await world.restartBot({ kill: true });
    await world.advance(MINUTE);
    await decide(world, judge, 'Matches & results', ['R1 M1', 'win:1:A']);
    allow();
    await world.restartBot({ kill: true });
    await playToEnd(world);
    await world.advance(MINUTE);
    expect(stateOf(world).encounters[match.encounterId].games[0].result?.winner).toBe('A');
    expect(world.results({ matchId: match.id })).toEqual([]);
  });
});

describe('posts', () => {
  it('a second week without a tournament is told again, with the same words, also after a restart', async () => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes() });
    const told = (): number => weeklyTexts(world).filter((text) => text.includes('No Duel weekly this week')).length;
    await passClose(world);
    expect(told()).toBe(1);
    await world.restartBot({ kill: true });
    await passClose(world);
    expect(told()).toBe(2);
  });

  it('a follow-up that keeps failing does not keep the next one from its own', async () => {
    await begin(4, { rated: false });
    const judge = appoint(world, 'judge');
    const cups: Array<{ id: string; log: any }> = [];
    const finish = async (): Promise<void> => {
      await playToEnd(world);
      await world.advance(MINUTE);
      const { consoleMessageId } = lastTournament(world).meta.council!;
      const log = councilChannel(world).history.find((message) => message.id === consoleMessageId);
      cups.push({ id: lastTournament(world).record.id, log });
    };
    await finish();
    await createTournament(world, { name: 'Next Cup', team_size: 1, rated: false, start: '2026-01-24 19:30' });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    await finish();
    // While another one is active the finished ones stay over, whatever is changed about them.
    await createTournament(world, { name: 'Third Cup', team_size: 1, start: '2026-01-31 19:30' });
    let away = [cups[0].id, cups[1].id];
    const runner = service(world).getRunner() as any;
    const correct = runner.correctResults.bind(runner);
    runner.correctResults = async (id: string, state: unknown) => {
      if (away.includes(id)) throw new Error('away');
      return correct(id, state);
    };
    for (const { log } of cups) {
      let panel = await judge.click(log, 'Matches & results');
      panel = await judge.select(panel.message!, 'R1 M1');
      panel = await judge.select(panel.message!, 'over:1:B');
      expect((await judge.click(panel.message!, 'Confirm')).content).toContain('✅');
    }
    await world.advance(TICK_MS);
    expect(Object.keys((cycle(world) as any).followUps)).toEqual(cups.map(({ id }) => id));
    away = [cups[0].id];
    await world.advance(5 * MINUTE + 2 * TICK_MS);
    expect(Object.keys((cycle(world) as any).followUps)).toEqual([cups[0].id]);
  });
});

describe('seats', () => {
  it('the bot dies between giving access and noting it, and an administrator takes it away: it stays away', async () => {
    world = await startWithOneVote();
    players = world.players(...NAMES);
    const real = world.tournamentStore.saveGamemodeData.bind(world.tournamentStore);
    world.tournamentStore.saveGamemodeData = async (gamemode, version, data) => {
      const { given = {} } = (data as { seats?: { given?: Record<string, { state: string }> } }).seats ?? {};
      if (Object.values(given).some(({ state }) => state === 'given')) return new Promise(() => undefined);
      return real(gamemode, version, data);
    };
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    await press(players[0], 'es');
    await press(players[1], 'ev', [players[0].id]);
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    await world.advance(MINUTE);
    expect(inCouncil(players[0])).toBe(true);
    world.tournamentStore.saveGamemodeData = real;
    await world.killBot();
    world.discord.removeOverwriteManually(councilChannel(world), players[0].user, { by: world.admin().user } as never);
    await world.boot();
    await world.advance(10 * MINUTE);
    expect(inCouncil(players[0])).toBe(false);
  });

  it('a new council channel does not give back what an administrator took away', async () => {
    await elected();
    await press(players[2], 'es');
    const old = councilChannel(world);
    world.discord.removeOverwriteManually(old, players[0].user, { by: world.admin().user } as never);
    await world.advance(5 * MINUTE);
    await old.delete();
    await world.restartBot();
    await world.advance(10 * MINUTE);
    expect(councilChannel(world).id).not.toBe(old.id);
    expect(inCouncil(players[0])).toBe(false);
  });

  it('who is dismissed while their decision about a seat waits for its turn decides nothing', async () => {
    await elected();
    const judge = appoint(world, 'judge');
    const panel = await openMenu(world, judge, 'Maps & election', 'ann');
    let release!: () => void;
    const busy = (service(world) as any).lock.runExclusive(() => new Promise<void>((resolve) => (release = resolve)));
    const click = judge.click(panel.message!, 'Confirm');
    await world.settle();
    dismiss(world, judge);
    release();
    await busy;
    expect((await click).content).not.toContain('✅');
    await world.advance(TICK_MS);
    expect(inCouncil(players[0])).toBe(true);
    expect((cycle(world) as any).seatActions ?? []).toEqual([]);
  });
});

describe('the undo of a replacement', () => {
  it('who was removed gets nothing by it: not the place, not the match, and not by any button of theirs', async () => {
    world = await startWithOneVote();
    players = world.players(...NAMES);
    const [ann, , , , eve] = players;
    await runTournament(world, players, { options: { team_size: 1 }, checkedIn: players.slice(0, 4) });
    await world.advance(MINUTE);
    const judge = appoint(world, 'judge');
    await decide(world, judge, 'Players & teams', ['standby', `admit:${eve.id}`]);
    const team = stateOf(world).teams.find(({ players: [first] }) => first === ann.id)!;
    await decide(world, judge, 'Players & teams', [team.id, `p:${ann.id}`, `sub:${eve.id}`]);
    const teamNow = () => stateOf(world).teams.find(({ id }) => id === team.id)!;
    expect(teamNow().players).toEqual([eve.id]);
    const admitted = postWith(world, 'in as a standby player');
    // The players press it first.
    for (const player of [ann, eve]) await player.sendClick(statusMessage(world), admitted.button('Undo').customId);
    expect(teamNow().players).toEqual([eve.id]);

    const panel = await judge.click(admitted, 'Undo');
    expect(panel.text).toContain(`<@${eve.id}> leaves`);
    expect(panel.text).toContain('is short of a player then');
    expect(panel.text).not.toContain(`<@${ann.id}> plays`);
    await confirmMenu(world, judge, panel);
    await world.advance(MINUTE);
    expect(teamNow()).toMatchObject({ players: [], withdrawn: false });
    for (const action of ['e', 'c', 'w', 'es', 'undo:m1']) await press(ann, action);
    await world.advance(MINUTE);
    expect(teamNow().players).toEqual([]);
    expect(liveMatches(world).some((match) => match.players.includes(ann))).toBe(false);

    // The undo of the undo.
    await undo(world, judge, postWith(world, 'undid `'));
    expect(teamNow()).toMatchObject({ players: [eve.id], withdrawn: false });
  });
});

describe('seats and leaving', () => {
  const duo = async () => {
    await elected({ team_size: 2 }, 8);
    const [ann] = players;
    const team = stateOf(world).teams.find((candidate) => candidate.players.includes(ann.id))!;
    const mate = players.find((player) => player !== ann && team.players.includes(player.id))!;
    return { ann, mate };
  };

  const leave = async (player: ScriptedPlayer): Promise<void> => {
    const { message } = await player.click(statusMessage(world), 'Withdraw');
    await player.click(message!, message!.buttons[0].label);
  };

  it('a mate cannot take the seat of an elected player by leaving, and it stays when all is over', async () => {
    const { ann, mate } = await duo();
    await leave(mate);
    await world.advance(5 * MINUTE);
    expect(stateOf(world).teams.find((team) => team.players.includes(ann.id))?.players).toEqual([ann.id]);
    expect(inCouncil(ann)).toBe(true);
    await playToEnd(world);
    await world.advance(10 * MINUTE);
    expect(inCouncil(ann)).toBe(true);
    expect(inCouncil(mate)).toBe(false);
  });

  it('an elected player who leaves has no seat any more, whatever becomes of the team', async () => {
    const { ann, mate } = await duo();
    await leave(ann);
    await world.advance(5 * MINUTE);
    expect(inCouncil(ann)).toBe(false);
    // The team is short of a player. When the mate leaves as well it is out; that gives nobody a seat.
    await leave(mate);
    expect(inCouncil(mate)).toBe(false);
  });
});

describe('the count of matches fails', () => {
  const poll = async (weekly = {}): Promise<void> => {
    world = await startWithOneVote({ gamemodes: weeklyGamemodes({ minRatedMatchesToVote: 1, ...weekly }) });
    players = world.players(...NAMES);
    // They voted when it could not be looked up whether they may.
    const repair = breakCount();
    await pickAll(world, players.slice(0, 4), 1);
    repair();
  };
  const breakCount = (): (() => void) => {
    const { MatchResult } = models();
    const real = MatchResult.find;
    MatchResult.find = (filter: any, ...rest: any[]) => {
      if (filter?.players) throw new Error('away');
      return real.call(MatchResult, filter, ...rest);
    };
    return () => void (MatchResult.find = real);
  };

  it('the poll waits an hour, nobody can vote meanwhile, and then every vote counts', async () => {
    await poll();
    breakCount();
    const { id } = pollOf(world);
    await advanceTo(world, pollOf(world).decidesAt + 50 * MINUTE);
    expect(pollOf(world)).toMatchObject({ id, state: 'open' });
    expect(storedTournaments(world)).toEqual([]);
    const votes = JSON.stringify(pollOf(world).votes);
    for (const [player, slot] of [
      [players[4], '2'],
      [players[0], '3'],
    ] as const) {
      await player.sendSelect(pollMessage(world), `t:${id}:pv`, [slot]);
    }
    expect(JSON.stringify(pollOf(world).votes)).toBe(votes);
    // A restart does not start the hour again.
    await world.restartBot({ kill: true });
    await world.advance(15 * MINUTE);
    expect(storedTournaments(world)).toHaveLength(1);
    expect(Object.keys(activeTournament(world).meta.enrolments).sort()).toEqual(
      players
        .slice(0, 4)
        .map((player) => player.id)
        .sort(),
    );
    const said = world.channel('queuebot-alerts').history.map((message) => message.content);
    expect(said.filter((text) => text.includes('WEEKLY POLL WAITS'))).toHaveLength(1);
    expect(said.filter((text) => text.includes('WEEKLY DECIDED WITH EVERY VOTE'))).toHaveLength(1);
  });

  it('comes back in time: the filter counts, so accounts without matches win nothing', async () => {
    await poll();
    const repair = breakCount();
    await advanceTo(world, pollOf(world).decidesAt + 30 * MINUTE);
    repair();
    await world.advance(2 * MINUTE);
    expect(storedTournaments(world)).toEqual([]);
    expect(weeklyTexts(world).filter((text) => text.includes('No Duel weekly this week'))).toHaveLength(1);
  });

  it('a count that never answers ends the wait as well', async () => {
    await poll({ matchCountPatienceMinutes: 5 });
    (world as any).db.pause('MatchResult.find');
    await advanceTo(world, POLL_CLOSE + 20 * MINUTE);
    expect(storedTournaments(world)).toHaveLength(1);
  });

  it('is of no interest while the key is off', async () => {
    await poll({ minRatedMatchesToVote: 0 });
    breakCount();
    await passClose(world);
    expect(storedTournaments(world)).toHaveLength(1);
  });
});
