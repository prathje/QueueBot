/** One real account plays whole tournaments with simulated players. */
import { World } from '../emulator';
import {
  comparable,
  confirmMenu,
  decide,
  fillOpenPlace,
  lastPost,
  placeQuestion,
  postWith,
  stateOf,
  undo,
} from './council_helpers';
import {
  expectNoTrace,
  finishSolo,
  getGoing,
  mySide,
  nextMatch,
  Solo,
  startSolo,
  testSim,
  voteFor,
} from './solo_helpers';
import {
  checkIn,
  councilNotes,
  createTournament,
  dmTexts,
  enrol,
  lastTournament,
  MINUTE,
  passStart,
  service,
  startNow,
  statusMessage,
  TICK_MS,
  TOURNAMENT_READY_MS,
  weeklyChannel,
} from './tournament_helpers';

let solo: Solo | null = null;
const world = (): World => solo!.world;
const events = (type: string) => lastTournament(world()).events.filter((event) => event.type === type);
const ranking = () => stateOf(world()).teams.length;

afterEach(async () => {
  await solo?.world.dispose();
  solo = null;
});

describe('from an empty server to the ranking', () => {
  it.each([
    { teamSize: 2 as const, sims: 7 },
    { teamSize: 1 as const, sims: 3 },
  ])('$teamSize per team, 1 real player and $sims sims', async ({ teamSize, sims }) => {
    solo = await startSolo({ teamSize, sims });
    expect(ranking()).toBe(4);
    // Winning and losing.
    const games = await finishSolo(solo, (game) => game % 2 === 0);
    expect(games).toBeGreaterThanOrEqual(2);
    const stored = lastTournament(world());
    expect(stored.record.status).toBe('completed');
    expect(world().results().length).toBe(games);
    expect(
      world()
        .results()
        .every((row) => row.rated === false),
    ).toBe(true);
    expect(dmTexts(solo.me).join('\n')).toContain('is over');
    expect(world().logs.error).toEqual([]);
    expectNoTrace(world());
  });
});

it('gCTF as it is configured for the real server, with nothing set but the switch', async () => {
  const w = await World.start({ gamemodes: 'default', testPlayers: true });
  const me = w.player('me');
  const channel = weeklyChannel(w, 'gctf');
  const judge = w.admin();
  solo = { world: w, me, judge, gamemodeId: 'gctf' };
  await createTournament(w, { name: 'Trial Cup', rated: false }, 'gctf');
  await enrol(w, [me], 'gctf');
  const filled = await judge.slash('tournament_test_fill', { in: channel, options: { count: 7 } });
  expect(filled.content).toContain('8 players in 4 teams.');
  await startNow(w, undefined, 'gctf');
  await checkIn(w, [me], 'gctf');
  await passStart(w);
  expect(await finishSolo(solo, (game) => game % 2 === 0)).toBeGreaterThanOrEqual(3);
  expect(lastTournament(w, 'gctf').record.status).toBe('completed');
  expect(w.logs.error).toEqual([]);
  expectNoTrace(w);
});

describe('what a trial has to be able to show, in a 2v2 with a spare sim', () => {
  const opponentsOf = (match: { encounterId: string }): string[] => {
    const { teamA, teamB } = stateOf(world()).encounters[match.encounterId];
    const teams = stateOf(world()).teams.filter(({ id }) => id === teamA || id === teamB);
    return teams.find(({ players }) => !players.includes(solo!.me.id))!.players;
  };
  const number = (playerId: string): number => Number(playerId.slice(4));

  beforeEach(async () => {
    // Long enough for the tests to find the simulated games while they are played.
    solo = await startSolo({ teamSize: 2, sims: 8, fill: { game_seconds: 120 } });
    expect(stateOf(world()).standby).toEqual(['sim-8']);
  });

  it('a restart in the middle of a game: it starts again, and the simulated ones go on', async () => {
    const match = await nextMatch(solo!);
    await getGoing(solo!, match);
    await world().advance(5000);
    const before = lastTournament(world()).events.length;
    await world().restartBot();
    await world().advance(2 * TICK_MS);
    const again = await nextMatch(solo!);
    expect(again.id).not.toBe(match.id);
    expect(again.encounterId).toBe(match.encounterId);
    await world().advance(2 * MINUTE);
    // The other game of the round was decided by its timer after the restart.
    expect(lastTournament(world()).events.length).toBeGreaterThan(before);
    await finishSolo(solo!);
    expect(lastTournament(world()).record.status).toBe('completed');
    expectNoTrace(world());
  });

  it('the same games have the same winners after a restart', async () => {
    const simulated = service(world())
      .getRunner()
      .liveMatches()
      .find(({ matchId }) => matchId.startsWith('sim-'))!;
    await world().restartBot({ kill: true });
    await world().advance(3 * MINUTE);
    const first = stateOf(world()).encounters[simulated.encounterId].games[0].result?.winner;
    expect(first).toBeDefined();
    await decide(world(), solo!.judge, 'Matches & results', [
      simulated.encounterId,
      'over:1:' + (first === 'A' ? 'B' : 'A'),
    ]);
    expect(stateOf(world()).encounters[simulated.encounterId].games[0].result?.winner).not.toBe(first);
    await undo(world(), solo!.judge, lastPost(world()));
    expect(stateOf(world()).encounters[simulated.encounterId].games[0].result?.winner).toBe(first);
  });

  it('the council changes a result of the real player and takes it back', async () => {
    const match = await nextMatch(solo!);
    await getGoing(solo!, match);
    await voteFor(solo!, match, true);
    await world().advance(TICK_MS);
    const mine = mySide(match) === 'red' ? 'A' : 'B';
    const before = comparable(stateOf(world()));
    await decide(world(), solo!.judge, 'Matches & results', [match.encounterId, `over:1:${mine === 'A' ? 'B' : 'A'}`]);
    await world().settle();
    expect(world().results({ matchId: match.id })[0].winningTeam).toBe(mine === 'A' ? 2 : 1);
    await undo(world(), solo!.judge, lastPost(world()));
    await world().settle();
    expect(comparable(stateOf(world()))).toEqual(before);
    expect(world().results({ matchId: match.id })[0].winningTeam).toBe(mine === 'A' ? 1 : 2);
    await finishSolo(solo!);
    expectNoTrace(world());
  });

  it('the tournament is cancelled and goes on after the undo', async () => {
    const before = comparable(stateOf(world()));
    await decide(world(), solo!.judge, 'Cancel the tournament', [], { reason: 'server down' });
    expect(lastTournament(world()).record.status).toBe('cancelled');
    expect(service(world()).getRunner().liveMatches()).toEqual([]);
    await undo(world(), solo!.judge, postWith(world(), 'cancelled the tournament'));
    expect(comparable(stateOf(world()))).toEqual(before);
    await finishSolo(solo!, () => false);
    expect(lastTournament(world()).record.status).toBe('completed');
    expectNoTrace(world());
  });

  it('a sim misses one ready-up, once, also over a restart; the council replaces it with the spare one', async () => {
    const match = await nextMatch(solo!);
    await getGoing(solo!, match);
    await voteFor(solo!, match, true);
    // A sim of the opponents of the next round.
    const round2 = await nextMatch(solo!);
    await getGoing(solo!, round2);
    const mate = stateOf(world())
      .teams.find(({ players }) => players.includes(solo!.me.id))!
      .players.find((id) => id !== solo!.me.id)!;
    expect((await testSim(world(), 'miss_ready', number(mate))).content).toContain('will not ready up');
    // The match that is there already goes on.
    expect(round2.doc().state).toBe('in_progress');
    await voteFor(solo!, round2, true);
    const round3 = await nextMatch(solo!);
    await getGoing(solo!, round3);
    expect(round3.doc().state).toBe('ready_up');
    expect(JSON.stringify(round3.channel.history[0].embeds)).toContain(`Waiting for:**\\n🤖 Sim ${number(mate)}`);
    await world().restartBot();
    const again = await nextMatch(solo!);
    await getGoing(solo!, again);
    expect(again.doc().state).toBe('ready_up');
    await world().advance(TOURNAMENT_READY_MS + 2 * TICK_MS);
    expect(events('noShowRecorded')).toEqual([expect.objectContaining({ kind: 'missedReadyUp', playerId: mate })]);
    expect(events('encounterForfeited')).toHaveLength(1);
    const post = postWith(world(), 'missed 1 of at most');
    expect(post.buttons.map(({ label }) => label)).toContain(`Replace 🤖 Sim ${number(mate)} with 🤖 Sim 8`);
    const done = await confirmMenu(
      world(),
      solo!.judge,
      await solo!.judge.click(post, `Replace 🤖 Sim ${number(mate)} with 🤖 Sim 8`),
    );
    expect(done.content).toContain('✅');
    expect(stateOf(world()).teams.find(({ players }) => players.includes(solo!.me.id))!.players).toContain('sim-8');
    await undo(world(), solo!.judge, lastPost(world()));
    await undo(world(), solo!.judge, postWith(world(), 'Ready-up timed out'));
    // The game is played again, and the sim is ready this time.
    const played = await nextMatch(solo!);
    await getGoing(solo!, played);
    expect(played.doc().state).toBe('in_progress');
    await voteFor(solo!, played, true);
    await finishSolo(solo!);
    expectNoTrace(world());
  });

  it('a sim leaves in the middle: the team is short, the council fills the place, the withdrawal can be undone', async () => {
    const match = await nextMatch(solo!);
    const [victim] = opponentsOf(match);
    expect((await testSim(world(), 'withdraw', number(victim))).content).toBe(
      `🤖 Sim ${number(victim)}: withdrawn from the tournament.`,
    );
    expect(match.doc().outcome).toBe('cancelled'); // it had not begun
    expect(placeQuestion(world()).content).toContain('is short of a player');
    await fillOpenPlace(world(), solo!.judge);
    const again = await nextMatch(solo!);
    expect(opponentsOf(again)).toContain('sim-8');
    expect(opponentsOf(again)).not.toContain(victim);
    // Twice is once.
    expect((await testSim(world(), 'withdraw', number(victim))).content).toContain('not playing in this tournament');
    await finishSolo(solo!);
    expect(lastTournament(world()).record.status).toBe('completed');
    expectNoTrace(world());
  });

  it('a sim leaves while the game is played: it is played to the end without its vote', async () => {
    const match = await nextMatch(solo!);
    await getGoing(solo!, match);
    const [victim] = opponentsOf(match);
    await testSim(world(), 'remove', number(victim));
    expect(match.doc().state).toBe('in_progress');
    await voteFor(solo!, match, true);
    expect(councilNotes(world()).join('\n')).toMatch(/Votes: (Red 3, Blue 0|Red 0, Blue 3) \(4 players/);
    await undo(world(), solo!.judge, postWith(world(), 'withdrew from'));
    await finishSolo(solo!);
    expectNoTrace(world());
  });

  it('sims refuse to vote: the result waits for the council, or for them to vote again', async () => {
    const match = await nextMatch(solo!);
    await getGoing(solo!, match);
    const sims = opponentsOf(match);
    for (const sim of sims) await testSim(world(), 'refuse_vote', number(sim));
    await voteFor(solo!, match, true);
    expect(match.doc().state).toBe('in_progress');
    // Over a restart as well: the order is stored.
    await world().restartBot();
    const again = await nextMatch(solo!);
    await getGoing(solo!, again);
    await voteFor(solo!, again, true);
    expect(again.doc().state).toBe('in_progress');
    await world().advance(20 * MINUTE);
    expect(postWith(world(), 'has no result although its time is up').content).toContain('4 players, 3 votes needed');
    const mine = mySide(again) === 'red' ? 'A' : 'B';
    await decide(world(), solo!.judge, 'Matches & results', [again.encounterId, `win:1:${mine}`], {
      reason: 'no votes',
    });
    expect(again.doc()).toMatchObject({ outcome: 'completed', resultSource: 'forced' });
    expect(events('gameReported').pop()).toMatchObject({ actor: solo!.judge.id, reason: 'no votes' });
    // From then on: the next game is waiting for them, too, until they vote.
    expect((await testSim(world(), 'refuse_vote')).content).toContain('All simulated players');
    const next = await nextMatch(solo!);
    await getGoing(solo!, next);
    await voteFor(solo!, next, false);
    expect(next.doc().state).toBe('in_progress');
    await testSim(world(), 'vote_again');
    await world().advance(TICK_MS);
    expect(next.doc().outcome).toBe('completed');
    await finishSolo(solo!);
    expect(lastTournament(world()).record.status).toBe('completed');
    expectNoTrace(world());
  });

  it('the council restarts a simulated game and forces its result', async () => {
    const simulated = service(world())
      .getRunner()
      .liveMatches()
      .find(({ matchId }) => matchId.startsWith('sim-'))!;
    await decide(world(), solo!.judge, 'Matches & results', [simulated.encounterId, 'restart']);
    await decide(world(), solo!.judge, 'Matches & results', [simulated.encounterId, 'win:1:B'], { reason: 'because' });
    await world().advance(TICK_MS);
    expect(events('gameReported')[0]).toMatchObject({ winner: 'B', actor: solo!.judge.id, reason: 'because' });
    await finishSolo(solo!);
    expect(world().logs.error).toEqual([]);
    expectNoTrace(world());
  });
});

describe('before the start', () => {
  it('the sims vote for the real candidate and on the maps; the player gets the seat and the maps are played', async () => {
    solo = await startSolo({
      teamSize: 1,
      sims: 5,
      beforeStart: async (w, me) => {
        await me.sendSelect(statusMessage(w), `t:${lastTournament(w).record.id}:es`, []);
      },
    });
    const { meta } = lastTournament(world());
    expect(meta.run?.mapPool?.length).toBeGreaterThanOrEqual(3);
    expect(meta.election?.result?.winners.map(({ playerId }) => playerId)).toEqual([solo.me.id]);
    await world().advance(TICK_MS);
    expect(solo.me.canSee(world().channel('duel-weekly-council'))).toBe(true);
    expectNoTrace(world());
  });

  it('a sim is never elected, whatever number of votes it takes', async () => {
    solo = await startSolo({ teamSize: 1, sims: 4, extra: { councilMinVotes: 1 } });
    expect(Object.keys(lastTournament(world()).meta.election!.candidates)).toEqual(['sim-1']);
    expect(lastTournament(world()).meta.election?.result?.ranking).toEqual([]);
  });

  it('`premade` leaves a mate for the real player; a real player goes before the sims whoever signed up first', async () => {
    solo = await startSolo({ teamSize: 2, sims: 8, fill: { premade: true, scores: true, game_seconds: 5 } });
    expect(
      stateOf(world())
        .teams.map(({ name }) => name)
        .sort(),
    ).toEqual(expect.arrayContaining(['🤖 Sim Team 1', '🤖 Sim Team 3', '🤖 Sim Team 5']));
    expect(stateOf(world()).standby).toEqual(['sim-8']);
    await finishSolo(solo);
    const scored = events('scoreEntered');
    expect(scored.length).toBeGreaterThanOrEqual(3);
    expectNoTrace(world());
  });
});
