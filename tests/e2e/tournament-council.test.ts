/**
 * The council's tools end to end: every action of the console and its undo, the audit posts, the slash commands, and
 * how all that survives restarts and deleted messages. The attacks are in tournament-council-adversarial.test.ts.
 */
import { ScriptedPlayer, World } from '../emulator';
import {
  appoint,
  auditPosts,
  comparable,
  confirmMenu,
  consoleOf,
  decide,
  dismiss,
  expectRatingsFollowLog,
  fillOpenPlace,
  lastPost,
  openMenu,
  postWith,
  ratingRows,
  stateOf,
  undo,
} from './council_helpers';
import { MESSAGE_UPDATE_MS, startMatch, vote } from './helpers';
import {
  passStart,
  drawsAt,
  FIRST_MATCHES_AT,
  GRACE_MS,
  activeTournament,
  checkIn,
  CLOSE_MS,
  councilChannel,
  createTournament,
  dmTexts,
  enrol,
  lastTournament,
  liveMatches,
  liveMatchOf,
  MINUTE,
  playMatch,
  playToEnd,
  queueBlockOf,
  readyMatch,
  roster,
  runTournament,
  START_AT,
  startNow,
  statusFields,
  statusMessage,
  TICK_MS,
  TOURNAMENT_READY_MS,
  voteWinner,
  weeklyChannel,
} from './tournament_helpers';

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const UNRATED = { options: { rated: false } };
const ONES = { options: { rated: false, team_size: 1 } };

let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;

async function begin(count: number, start: Parameters<typeof runTournament>[2] = UNRATED): Promise<void> {
  world = await World.start();
  players = world.players(...names(count));
  judge = appoint(world, 'judge');
  deputy = appoint(world, 'deputy');
  await runTournament(world, players, start);
}

/** Plays the matches that are live now, Red wins, and goes on to the next ones. */
async function playRound(winner: 'red' | 'blue' = 'red'): Promise<void> {
  for (const match of liveMatches(world)) await playMatch(world, match, winner);
  await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
  for (let index = 0; index < 20 && liveMatches(world).length === 0; index++) {
    if (lastTournament(world).record.status !== 'active') return;
    await world.advance(TICK_MS);
  }
}

const ratings = (): string[] => ratingRows(world);
const expectRatingsFromScratch = (): Promise<void> => expectRatingsFollowLog(world);

afterEach(() => world.dispose());

describe('the console', () => {
  it('stands in the council channel, survives a restart, and comes back when it is deleted', async () => {
    await begin(8);
    const first = consoleOf(world);
    expect(first.embed?.title).toContain('Council console: Test Cup');
    expect(first.buttons.map((button) => button.label)).toEqual([
      'Matches & results',
      'Players & teams',
      'Settings',
      'Pause',
      'Log',
      'Cancel the tournament',
    ]);

    await world.restartBot();
    await world.advance(TICK_MS);
    expect(consoleOf(world).id).toBe(first.id);
    expect((await openMenu(world, judge, 'Settings')).content).toContain('Settings now');

    await first.delete();
    await world.advance(TICK_MS);
    expect(consoleOf(world).id).not.toBe(first.id);
    expect(councilChannel(world).history.filter((message) => message.embed)).toHaveLength(1);
  });

  it('only opens menus: nothing is decided before the confirm step, and closing it changes nothing', async () => {
    await begin(8);
    const events = lastTournament(world).events.length;
    const panel = await openMenu(world, judge, 'Pause');
    expect(panel.ephemeral).toBe(true);
    expect((await judge.click(panel.message!, 'Close')).content).toContain('Nothing was changed');
    await world.advance(TICK_MS);
    expect(lastTournament(world).events).toHaveLength(events);
  });

  it('a menu that was open during a restart answers politely and does nothing', async () => {
    await begin(8);
    const panel = await openMenu(world, judge, 'Pause');
    await world.restartBot();
    const late = await judge.click(panel.message!, 'Confirm');
    expect(late.content).toContain('has expired');
    expect(stateOf(world).paused).toBeNull();
  });
});

describe('results', () => {
  it('forces the result of a live match; undo opens the game again with a new match; undoing that brings it back', async () => {
    await begin(8);
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const before = comparable(stateOf(world));

    await decide(world, judge, 'Matches & results', ['R1 M1', `win:1:B`], { reason: 'server crashed', note: 'crash' });
    const forced = lastTournament(world).events.find((event) => event.type === 'gameReported');
    expect(forced).toMatchObject({ winner: 'B', actor: judge.id, role: 'council', publicNote: 'crash' });
    expect(match.doc().outcome).toBe('completed');
    expect(world.results({ matchId: match.id })).toMatchObject([{ resultSource: 'forced', forcedBy: judge.id }]);
    const post = postWith(world, 'was set by the council');
    expect(post.content).toContain(`<@${judge.id}>`);
    expect(post.content).toContain('server crashed');
    // The public sees that it happened, and the note; not the reason.
    expect(statusFields(statusMessage(world)).Council).toBe('• Result of R1 M1 set by the council — crash');
    await world.advance(CLOSE_MS);

    await undo(world, deputy, post);
    expect(comparable(stateOf(world))).toEqual(before);
    expect(post.content).toContain(`**Undone** by <@${deputy.id}>`);
    expect(post.buttons).toEqual([]);
    expect(statusFields(statusMessage(world)).Council).toBeUndefined();
    const again = liveMatches(world).find((live) => live.encounterId === match.encounterId)!;
    expect(again.id).not.toBe(match.id);

    // The undo is a decision of its own.
    await undo(world, world.admin(), postWith(world, 'undid `'));
    expect(stateOf(world).encounters[match.encounterId].games[0].result).toMatchObject({ winner: 'B' });
    expect(post.content).not.toContain('Undone');
    expect(post.buttons.map((button) => button.label)).toEqual(['Undo']);
    expect(again.doc().outcome).toBe('cancelled');
  });

  it('overrides a past result of a rated tournament: result, standings and ratings follow, and undo restores all', async () => {
    await begin(8, { options: {} });
    const [first] = liveMatches(world);
    await playRound();
    const before = comparable(stateOf(world));
    const rated = ratings();
    expect(rated).toHaveLength(8);
    await expectRatingsFromScratch();

    await decide(world, judge, 'Matches & results', ['R1 M1', 'over:1:B'], { reason: 'wrong votes' });
    await world.settle();
    expect(stateOf(world).encounters[first.encounterId].games[0].result?.winner).toBe('B');
    expect(world.results({ matchId: first.id })[0]).toMatchObject({
      winningTeam: 2,
      edits: [{ by: judge.id, previousWinningTeam: 1, reason: 'wrong votes' }],
    });
    expect(ratings()).not.toEqual(rated);
    await expectRatingsFromScratch();

    await undo(world, deputy, lastPost(world));
    expect(comparable(stateOf(world))).toEqual(before);
    expect(world.results({ matchId: first.id })[0]).toMatchObject({ winningTeam: 1 });
    expect(world.results({ matchId: first.id })[0].edits).toHaveLength(2);
    expect(ratings()).toEqual(rated);
  });

  it('a forced result that is undone does not count for the ratings, and counts again when the undo is undone', async () => {
    await begin(8, { options: {} });
    await playMatch(world, liveMatches(world)[1], 'red');
    const rated = ratings();
    expect(rated).toHaveLength(4);
    await decide(world, judge, 'Matches & results', ['R1 M1', 'win:1:A']);
    await world.advance(CLOSE_MS);
    const forced = ratings();
    expect(forced).not.toEqual(rated);
    const [result] = world.results({ resultSource: 'forced' });

    await undo(world, deputy, postWith(world, 'was set by the council'));
    expect(world.results({ matchId: result.matchId })[0]).toMatchObject({ acceptance: 'refused', rated: false });
    await expectRatingsFromScratch();
    expect(ratings()).toEqual(rated);

    await undo(world, judge, postWith(world, 'undid `'));
    expect(world.results({ matchId: result.matchId })[0].acceptance).toBe('accepted');
    expect(ratings()).toEqual(forced);
  });

  it('an override in an unrated tournament leaves the ratings alone', async () => {
    await begin(8);
    // A match of the queue before: there are ratings that could change.
    const others = ['q1', 'q2', 'q3', 'q4'];
    const queued = await startMatch(world, 'duel-2v2', others);
    await vote(queued, queued.players, 'Red Wins');
    await world.advance(CLOSE_MS);
    const [first] = liveMatches(world);
    await playRound();
    const rated = ratings();
    expect(rated).toHaveLength(4);
    await decide(world, judge, 'Matches & results', ['R1 M1', 'over:1:B']);
    expect(world.results({ matchId: first.id })[0]).toMatchObject({ winningTeam: 2, rated: false });
    expect(ratings()).toEqual(rated);
    await undo(world, judge, lastPost(world));
    expect(world.results({ matchId: first.id })[0]).toMatchObject({ winningTeam: 1, rated: false });
    expect(ratings()).toEqual(rated);
  });

  it('Swiss: an override changes only the pairings that are still to come', async () => {
    // Eight teams of one play Swiss.
    await begin(12, ONES);
    expect(stateOf(world).layout?.plan.format).toBe('swiss');
    await playRound();
    const second = stateOf(world).rounds[1];
    expect(second).toBeDefined();
    const [match] = Object.values(stateOf(world).encounters);
    await decide(world, judge, 'Matches & results', ['R1 M1', 'over:1:B']);
    expect(stateOf(world).rounds[1]).toEqual(second);
    expect(stateOf(world).encounters[match.id].games[0].result?.winner).toBe('B');
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    expect(stateOf(world).skipped).toEqual([]);
  });

  it('forfeits an encounter for one team, takes that back from the menu, and forfeits it for both', async () => {
    await begin(8);
    const [match] = liveMatches(world);
    const before = comparable(stateOf(world));
    await decide(world, judge, 'Matches & results', ['R1 M1', 'forfeit:A']);
    expect(stateOf(world).encounters[match.encounterId].forfeit).toMatchObject({ by: 'A', cause: 'council' });
    expect(match.doc().outcome).toBe('cancelled');

    await decide(world, deputy, 'Matches & results', ['R1 M1', 'Take the forfeit back']);
    expect(comparable(stateOf(world))).toEqual(before);
    expect(liveMatches(world).some((live) => live.encounterId === match.encounterId)).toBe(true);

    await decide(world, judge, 'Matches & results', ['R1 M1', 'forfeit:both']);
    expect(stateOf(world).encounters[match.encounterId].forfeit).toMatchObject({ by: 'both' });
  });

  it('starts the current game again; the confirm step says that this cannot be undone', async () => {
    await begin(8);
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const panel = await openMenu(world, judge, 'Matches & results', 'R1 M1', 'restart');
    expect(panel.content).toContain('**This cannot be undone**');
    expect((await confirmMenu(world, judge, panel)).content).toMatch(/^✅/);
    expect(match.doc().outcome).toBe('cancelled');
    const again = liveMatches(world).find((live) => live.encounterId === match.encounterId)!;
    expect(again.id).not.toBe(match.id);
    expect(lastPost(world).content).toContain('This cannot be undone.');
    expect(lastPost(world).buttons).toEqual([]);
  });

  it('a result that is changed after the end corrects the ranking; no second DM, and it closes again', async () => {
    await begin(4, ONES);
    await playToEnd(world);
    await world.advance(CLOSE_MS);
    const done = lastTournament(world);
    expect(done.record.status).toBe('completed');
    const final = stateOf(world).final!.encounterId;
    const dms = dmTexts(players[0]).length;

    // Best of three, 2:0. One of them changed: 1:1, so a third game has to be played.
    const panel = await openMenu(world, judge, 'Matches & results', final, 'over:2:B');
    expect(panel.content).toContain('The tournament is not over any more');
    expect((await confirmMenu(world, judge, panel)).content).toMatch(/^✅/);
    expect(activeTournament(world).meta.phase).toBe('running');
    await playToEnd(world, () => 'blue');
    await world.advance(CLOSE_MS);
    expect(lastTournament(world).record.status).toBe('completed');
    expect(weeklyChannel(world).history.some((m) => m.content.includes('Corrected ranking of Test Cup'))).toBe(true);
    expect(
      dmTexts(players[0])
        .slice(dms)
        .filter((text) => text.includes('is over')),
    ).toEqual([]);
  });
});

describe('players and teams', () => {
  it('removes a player between rounds, gives the place to a standby player; undo restores both, in any order', async () => {
    await begin(9);
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    const before = comparable(stateOf(world));
    const team = stateOf(world).teams[0];
    const out = world.playerById(team.players[0]);
    const substitute = world.player('p9');
    const now = () => stateOf(world).teams.find((candidate) => candidate.id === team.id)!;

    await decide(world, judge, 'Players & teams', [team.id, `p:${out.id}`, 'remove:banned']);
    const removal = postWith(world, 'removed <@');
    // Nobody gets the place by themselves.
    expect(now()).toMatchObject({ players: team.players.slice(1), withdrawn: false });
    expect(stateOf(world).standby).toEqual([substitute.id]);
    expect(lastTournament(world).events.find((event) => event.type === 'playerWithdrawn')).toMatchObject({
      actor: judge.id,
      reason: 'banned',
    });
    expect(queueBlockOf(world, out)).toBeNull();
    expect(dmTexts(out).some((text) => text.includes('has taken you out of **Test Cup**'))).toBe(true);

    await fillOpenPlace(world, deputy);
    const filling = postWith(world, 'the open place in');
    expect(now().players).toEqual([...team.players.slice(1), substitute.id]);
    expect(dmTexts(substitute).some((text) => text.includes('The council has put you into'))).toBe(true);

    // The removal alone: the player is back, and who had the place waits again.
    await undo(world, deputy, removal);
    expect(comparable(stateOf(world))).toEqual(before);
    expect(queueBlockOf(world, out)).not.toBeNull();
    // The undo of that undo: removed and replaced once more. Then the replacement alone: the place is open.
    await undo(world, judge, lastPost(world));
    expect(now().players).toEqual([...team.players.slice(1), substitute.id]);
    await undo(world, judge, filling);
    expect(now().players).toEqual(team.players.slice(1));
    expect(stateOf(world).standby).toEqual([substitute.id]);
  });

  it('a removal without a standby player leaves the team short; one undo takes back the removal and the no-show', async () => {
    await begin(8);
    const before = comparable(stateOf(world));
    const team = stateOf(world).teams[0];
    const out = world.playerById(team.players[0]);
    const match = liveMatchOf(world, out);
    const panel = await openMenu(world, judge, 'Players & teams', team.id, `p:${out.id}`, 'remove:noshow');
    expect(panel.content).toContain('you decide who gets it');
    await confirmMenu(world, judge, panel);
    expect(stateOf(world).teams.find((candidate) => candidate.id === team.id)?.withdrawn).toBe(false);
    expect(stateOf(world).noShows).toHaveLength(1);
    expect(match.doc().outcome).toBe('cancelled');
    // One decision, one post.
    expect(auditPosts(world).filter((post) => post.content.includes('removed <@'))).toHaveLength(1);

    await undo(world, deputy, postWith(world, 'removed <@'));
    expect(comparable(stateOf(world))).toEqual(before);
    expect(liveMatchOf(world, out).encounterId).toBe(match.encounterId);
  });

  it('a player who is removed in the middle of a game casts no more vote, and does again after the undo', async () => {
    await begin(9);
    const team = stateOf(world).teams[0];
    const out = world.playerById(team.players[0]);
    const match = liveMatchOf(world, out);
    await readyMatch(world, match);
    await decide(world, judge, 'Players & teams', [team.id, `p:${out.id}`, 'remove:other'], { reason: 'insults' });
    expect(match.doc().state).toBe('in_progress');
    await out.tryClickIn(match.channel, 'Red Wins');
    expect(match.doc().votes.team1).toEqual([]);
    await undo(world, judge, lastPost(world));
    await out.clickIn(match.channel, 'Red Wins');
    expect(match.doc().votes.team1).toEqual([out.id]);
  });

  it('brings a removed player back into the team, substitutes one player for another, and withdraws a team', async () => {
    // Four teams of three, and two on standby.
    await begin(14, { options: { rated: false, team_size: 3 } });
    const team = stateOf(world).teams[0];
    const [out, mate, third] = team.players.map((id) => world.playerById(id));
    await decide(world, judge, 'Players & teams', [team.id, `p:${out.id}`, 'remove:banned']);
    await decide(world, judge, 'Players & teams', [team.id, `back:${out.id}`]);
    const teamNow = () => stateOf(world).teams.find((candidate) => candidate.id === team.id)!;
    expect(teamNow().players.sort()).toEqual([out.id, mate.id, third.id].sort());

    const spare = world.player('p14');
    expect(stateOf(world).standby).toContain(spare.id);
    const before = comparable(stateOf(world));
    await decide(world, deputy, 'Players & teams', [team.id, `p:${mate.id}`, `sub:${spare.id}`]);
    expect(teamNow().players.sort()).toEqual([out.id, spare.id, third.id].sort());
    await undo(world, judge, lastPost(world));
    expect(comparable(stateOf(world))).toEqual(before);

    await decide(world, judge, 'Players & teams', [team.id, 'withdraw'], { reason: 'asked to' });
    expect(teamNow().withdrawn).toBe(true);
    expect(statusFields(statusMessage(world)).Council).toContain('withdrawn by the council');
    expect(statusFields(statusMessage(world)).Council).not.toContain('asked to');
    await decide(world, judge, 'Players & teams', [team.id, 'reinstate']);
    expect(teamNow().withdrawn).toBe(false);
    await undo(world, deputy, lastPost(world));
    expect(teamNow().withdrawn).toBe(true);
  });

  it('records and clears a no-show', async () => {
    await begin(8);
    const team = stateOf(world).teams[0];
    const [id] = team.players;
    await decide(world, judge, 'Players & teams', [team.id, `p:${id}`, 'noshow'], { reason: 'late' });
    const [noShow] = stateOf(world).noShows;
    expect(noShow).toMatchObject({ playerId: id, note: 'late' });
    await decide(world, judge, 'Players & teams', [team.id, `p:${id}`, `clear:${noShow.eventId}`]);
    expect(stateOf(world).noShows).toEqual([]);
  });

  it('before the start: removes a player from the list (they stay out), and undo restores their place and check-in', async () => {
    world = await World.start();
    players = world.players(...names(9));
    judge = appoint(world, 'judge');
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, players);
    const before = roster(world);
    await decide(world, judge, 'Players & teams', [players[0].id, 'banned']);
    expect(roster(world).in).not.toContain('p1');
    expect(roster(world).in).toContain('p9');
    expect((await players[0].click(statusMessage(world), 'Enrol')).content).toContain('You were removed');

    await undo(world, world.admin(), postWith(world, 'from the sign-up list'));
    expect(roster(world)).toEqual(before);
    // Undo of the undo, and of that one.
    await undo(world, judge, postWith(world, 'undid `m1`'));
    expect(roster(world).in).not.toContain('p1');
    await decide(world, judge, 'Players & teams', [players[0].id]);
    expect((await players[0].click(statusMessage(world), 'Enrol')).content).toContain('signed up');
  });
});

it('with only two teams left the final follows, also over rounds in which nobody plays', async () => {
  // Five teams, everybody against everybody: one of the last two always has a bye when the others are gone.
  await begin(10);
  await decide(world, judge, 'Pause');
  const teams = stateOf(world).teams.map((team) => team.id);
  for (const id of teams.slice(0, 3)) await decide(world, judge, 'Players & teams', [id, 'withdraw']);
  await decide(world, judge, 'Resume');
  await playToEnd(world);
  expect(lastTournament(world).record.status).toBe('completed');
});

describe('settings', () => {
  it('a new map time limit applies to later games only, moves the schedule, and undo takes it back', async () => {
    await begin(8);
    const [match] = liveMatches(world);
    const panel = await openMenu(world, judge, 'Settings', 'base', 'mapTimeLimitMinutes', '=20');
    expect(panel.content).toContain('10 min → **20 min**');
    expect(panel.content).toMatch(/Expected end: about .* later/);
    await confirmMenu(world, judge, panel);
    expect(statusFields(statusMessage(world)).Format).toContain('20-minute maps');
    // The match that runs keeps its time: ten minutes and five of grace.
    await playMatch(world, liveMatches(world)[1], 'red');
    await readyMatch(world, match);
    await world.advance(15 * MINUTE + TICK_MS);
    expect(postWith(world, 'has no result although its time is up')).toBeDefined();
    await voteWinner(world, match, 'red');
    await playRound();
    const [later, other] = liveMatches(world);
    await playMatch(world, other, 'red');
    await readyMatch(world, later);
    const posts = auditPosts(world).length;
    await world.advance(16 * MINUTE);
    expect(auditPosts(world)).toHaveLength(posts);
    await world.advance(10 * MINUTE);
    expect(auditPosts(world).length).toBeGreaterThan(posts);

    await undo(world, deputy, postWith(world, 'changed settings'));
    expect(statusFields(statusMessage(world)).Format).toContain('10-minute maps');
  });

  it('per stage and per kind, before the start too; a value that is no number changes nothing', async () => {
    world = await World.start();
    judge = appoint(world, 'judge');
    await createTournament(world, { name: 'Test Cup' });
    expect((await openMenu(world, judge, 'Settings', 'base', 'mapTimeLimitMinutes', '=lots')).content).toContain(
      'a whole number from 1 to 180',
    );
    await decide(world, judge, 'Settings', ['finalmatch', 'bestOf', '5']);
    expect(statusFields(statusMessage(world)).Format).toContain('final best of 5');
    await decide(world, judge, 'Settings', ['main', 'breakMinutes', '=0']);
    // The setting for the whole tournament loses against the one of the stage: the menu says so.
    const panel = await openMenu(world, judge, 'Settings', 'main', 'mapSelection', 'ban');
    expect(panel.content).toContain('random → **ban, final random**');
    await undo(world, world.admin(), postWith(world, 'the final match'));
    expect(statusFields(statusMessage(world)).Format).toContain('final best of 3');

    players = world.players(...names(8));
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    await playRound();
    // No break: the second round follows at once.
    expect(stateOf(world).rounds[1].scheduledStart - stateOf(world).rounds[1].pairedAt).toBe(0);
  });

  it('adds and drops a Swiss round', async () => {
    await begin(12, ONES);
    const { rounds } = stateOf(world).layout!.plan;
    await decide(world, judge, 'Settings', ['addround']);
    expect(stateOf(world).roundAdjust).toBe(1);
    await undo(world, deputy, lastPost(world));
    expect(stateOf(world).roundAdjust).toBe(0);
    const panel = await openMenu(world, judge, 'Settings', 'dropround');
    expect(panel.content).toContain(`Rounds: ${rounds} → ${rounds - 1}`);
    await confirmMenu(world, judge, panel);
    await playToEnd(world);
    expect(stateOf(world).rounds).toHaveLength(rounds - 1);
  });
});

describe('the course of the tournament', () => {
  it('pause: running games go on, no new round starts, also across a restart; resume goes on', async () => {
    await begin(8);
    await decide(world, judge, 'Pause');
    expect(statusMessage(world).embed?.description).toContain('Paused by the council');
    expect(liveMatches(world)).toHaveLength(2);
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(10 * MINUTE);
    expect(liveMatches(world)).toEqual([]);
    await world.restartBot();
    await world.advance(10 * MINUTE);
    expect(liveMatches(world)).toEqual([]);
    expect(stateOf(world).paused).not.toBeNull();

    await decide(world, deputy, 'Resume');
    await world.advance(6 * MINUTE);
    expect(liveMatches(world)).toHaveLength(2);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('nobody forfeits for not being ready while the tournament is paused', async () => {
    await begin(8);
    await decide(world, judge, 'Pause');
    await world.advance(TOURNAMENT_READY_MS + TICK_MS);
    expect(Object.values(stateOf(world).encounters).every((encounter) => encounter.forfeit === null)).toBe(true);
    expect(postWith(world, 'nobody forfeits')).toBeDefined();
    await undo(world, deputy, postWith(world, 'paused the tournament'));
    expect(liveMatches(world)).toHaveLength(2);
  });

  it('postpones the start, and undo brings the old one back', async () => {
    world = await World.start();
    judge = appoint(world, 'judge');
    players = world.players('p1', 'p2');
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, players);
    await decide(world, judge, 'Move the start', ['=+90']);
    expect(activeTournament(world).meta.startAt).toBe(START_AT + 90 * MINUTE);
    expect(dmTexts(players[0]).some((text) => text.includes('now starts'))).toBe(true);
    await undo(world, world.admin(), postWith(world, 'moved the start'));
    expect(activeTournament(world).meta).toMatchObject({ startAt: START_AT, phase: 'registration' });
    expect((await openMenu(world, judge, 'Move the start', '=2020-01-01 10:00')).content).toContain(
      'a minute from now',
    );
    // Ahead as well as back: an earlier start, and its undo.
    await decide(world, judge, 'Move the start', ['=-45']);
    expect(activeTournament(world).meta.startAt).toBe(START_AT - 45 * MINUTE);
    await undo(world, world.admin(), postWith(world, 'moved the start'));
    expect(activeTournament(world).meta).toMatchObject({ startAt: START_AT, phase: 'registration' });
  });

  it('cancels with a reason; undo makes the tournament go on where it was', async () => {
    await begin(8);
    await playRound();
    const before = comparable(stateOf(world));
    const panel = await openMenu(world, judge, 'Cancel the tournament');
    expect(panel.content).toContain('Everybody can read the reason');
    expect(panel.content).toContain('It cannot restore the games that were running');
    expect(panel.message!.buttons.map((button) => button.label)).toEqual(['Confirm…', 'Close']);
    expect((await confirmMenu(world, judge, panel, { reason: 'server down' })).content).toMatch(/^✅/);
    expect(lastTournament(world).record.status).toBe('cancelled');
    expect(liveMatches(world)).toEqual([]);
    const post = postWith(world, 'cancelled the tournament');
    expect(post.content).toContain('server down');

    await undo(world, deputy, post);
    expect(activeTournament(world).meta.phase).toBe('running');
    expect(comparable(stateOf(world))).toEqual(before);
    expect(liveMatches(world)).toHaveLength(2);
    expect(statusMessage(world).buttons.map((button) => button.label)).toContain('My match');
    expect(queueBlockOf(world, players[0])).not.toBeNull();
    expect(dmTexts(players[0]).some((text) => text.includes('goes on after all'))).toBe(true);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('a cancellation cannot be undone while another tournament is active, and says so', async () => {
    await begin(8);
    await decide(world, judge, 'Cancel the tournament', [], { reason: 'oops' });
    const cancelled = lastTournament(world).record.id;
    await createTournament(world, { name: 'Next Cup' });
    await world.advance(TICK_MS);
    const panel = await judge.click(postWith(world, 'cancelled the tournament'), 'Undo');
    const refused = await confirmMenu(world, judge, panel);
    expect(refused.content).toContain('**Next Cup** is active');
    expect(world.tournamentData.tournaments.get(cancelled)).toBeDefined();
    expect(activeTournament(world).record.name).toBe('Next Cup');
  });

  it('a cancellation before the start (also the automatic one) is undone with time to check in', async () => {
    await begin(8, { options: { rated: false }, checkedIn: [] });
    expect(lastTournament(world).record.status).toBe('cancelled');
    await undo(world, judge, postWith(world, 'cancelled the tournament'));
    const { meta } = activeTournament(world);
    expect(meta.phase).toBe('checkin');
    await checkIn(world, players);
    await world.advance(11 * MINUTE + GRACE_MS);
    expect(activeTournament(world).meta.phase).toBe('running');
  });

  it('acknowledges a warning about the final; undo brings it back', async () => {
    await begin(4, ONES);
    // Everybody plays everybody; Red wins until the final has begun.
    while (stateOf(world).final === null || liveMatches(world).length === 0) await playRound();
    const final = stateOf(world).final!.encounterId;
    await playMatch(world, liveMatches(world)[0], 'red');
    await world.advance(CLOSE_MS);
    // Turn results of the main stage until the finalists are not the top two any more.
    for (const encounter of Object.values(stateOf(world).encounters)) {
      if (encounter.id === final || encounter.teamB === null) continue;
      await decide(world, judge, 'Matches & results', [
        encounter.id,
        `over:1:${encounter.games[0].result!.winner === 'A' ? 'B' : 'A'}`,
      ]);
      if (consoleOf(world).buttons.some((button) => button.label === 'Warnings')) break;
    }
    expect(consoleOf(world).embed?.description).toContain('The final was played by');
    await decide(world, judge, 'Warnings');
    expect(stateOf(world).acknowledgements).toHaveLength(1);
    expect(consoleOf(world).buttons.some((button) => button.label === 'Warnings')).toBe(false);
    await undo(world, deputy, lastPost(world));
    expect(consoleOf(world).buttons.some((button) => button.label === 'Warnings')).toBe(true);
  });
});

describe('two council members', () => {
  it('who confirm the same decision: the second is told who was first', async () => {
    await begin(8);
    const mine = await openMenu(world, judge, 'Matches & results', 'R1 M1', 'forfeit:A');
    const theirs = await openMenu(world, deputy, 'Matches & results', 'R1 M1', 'forfeit:B');
    const [a, b] = await Promise.all([judge.click(mine.message!, 'Confirm'), deputy.click(theirs.message!, 'Confirm')]);
    await world.settle();
    expect(a.content).toMatch(/^✅/);
    expect(b.content).toContain(`decided already by <@${judge.id}>`);
    expect(lastTournament(world).events.filter((event) => event.type === 'encounterForfeited')).toHaveLength(1);
  });

  it('who undo the same thing, and one who clicks twice', async () => {
    await begin(8);
    await decide(world, judge, 'Pause');
    const post = lastPost(world);
    const [mine, theirs] = [await judge.click(post, 'Undo'), await deputy.click(post, 'Undo')];
    // Both clicks of the first edit the same menu.
    const [, , second] = await Promise.all([
      judge.click(mine.message!, 'Confirm'),
      judge.click(mine.message!, 'Confirm'),
      deputy.click(theirs.message!, 'Confirm'),
    ]);
    expect(second.content).toContain(`by <@${judge.id}>`);
    expect(lastTournament(world).events.filter((event) => event.type === 'eventReverted')).toHaveLength(1);
  });

  it('who lost the council channel between opening and confirming is refused', async () => {
    await begin(8);
    const panel = await openMenu(world, judge, 'Pause');
    dismiss(world, judge);
    expect((await judge.tryClick(panel.message!, 'Confirm', { force: true })).content).toContain(
      'Only the tournament council',
    );
    expect(stateOf(world).paused).toBeNull();
  });
});

it('two who force a result at the same moment: one counts, with the note of that one', async () => {
  await begin(8);
  const [match] = liveMatches(world);
  await readyMatch(world, match);
  const picks = ['R1 M1', 'win:1:A'];
  const forms = [];
  for (const member of [judge, deputy]) {
    const panel = await openMenu(world, member, 'Matches & results', ...picks);
    forms.push(await member.click(panel.message!, 'Confirm with a reason…'));
  }
  const [mine, theirs] = await Promise.all([
    judge.submit(forms[0], { note: 'from the judge' }),
    deputy.submit(forms[1], { note: 'from the deputy' }),
  ]);
  await world.advance(MESSAGE_UPDATE_MS);
  expect(mine.content).toMatch(/^✅/);
  expect(theirs.content).toMatch(/^Nothing was changed/);
  expect(lastTournament(world).events.filter((event) => event.type === 'gameReported')).toMatchObject([
    { actor: judge.id, publicNote: 'from the judge' },
  ]);
});

describe('the audit log', () => {
  it('automatic decisions have an Undo button: the forfeit of a team that was not ready, with its no-shows', async () => {
    await begin(8);
    const [match, other] = liveMatches(world);
    await readyMatch(world, other);
    for (const player of match.red) await player.clickIn(match.channel, 'Ready Up!');
    await world.advance(TOURNAMENT_READY_MS + 1000);
    const post = postWith(world, 'Ready-up timed out');
    expect(stateOf(world).noShows).toHaveLength(2);
    await undo(world, judge, post);
    expect(stateOf(world).noShows).toEqual([]);
    expect(stateOf(world).encounters[match.encounterId].forfeit).toBeNull();
    expect(liveMatches(world).some((live) => live.encounterId === match.encounterId)).toBe(true);
  });

  it('the automatic postponement has one too, and is not simply made again', async () => {
    world = await World.start();
    judge = appoint(world, 'judge');
    players = world.players(...names(8));
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, players);
    // The bot is away for all of check-in and a bit longer.
    await world.killBot();
    await world.advance(FIRST_MATCHES_AT + MINUTE - Date.now());
    await world.boot();
    await world.advance(TICK_MS);
    const post = postWith(world, 'moved the start');
    expect(post.content).toContain('the bot moved the start');
    expect(activeTournament(world).meta.startAt).toBeGreaterThan(START_AT + 10 * MINUTE);

    // The old time has passed: ten minutes from now it is.
    await undo(world, judge, post);
    const { startAt } = activeTournament(world).meta;
    expect(startAt - Date.now()).toBeLessThanOrEqual(10 * MINUTE);
    await checkIn(world, players);
    await world.advance(drawsAt(world) - Date.now() + TICK_MS);
    expect(activeTournament(world).meta.phase).toBe('running');
  });

  it('a post that cannot be made or marked is tried again until it is there, once', async () => {
    await begin(8);
    const inCouncil = (channel: { id: string }): boolean => channel.id === councilChannel(world).id;
    const silent = world.discord.refuse('channel.send', inCouncil);
    const posts = () => auditPosts(world).filter((message) => message.content.includes('paused the tournament'));
    await decide(world, judge, 'Pause');
    await world.advance(10 * MINUTE);
    expect(posts()).toHaveLength(0);
    silent();
    await world.advance(3 * TICK_MS);
    expect(posts()).toHaveLength(1);

    const [post] = posts();
    const stuck = world.discord.refuse('message.edit', (message) => message.id === post.id);
    await undo(world, deputy, post);
    await world.advance(5 * MINUTE);
    expect(post.content).not.toContain('Undone');
    stuck();
    await world.advance(2 * TICK_MS);
    expect(post.content).toContain('Undone');
    // It and the undo.
    expect(posts()).toHaveLength(2);
  });

  it('a player who left by themselves is brought back by undoing it', async () => {
    await begin(8);
    const before = comparable(stateOf(world));
    const asked = await players[0].click(statusMessage(world), 'Withdraw');
    await players[0].click(asked.message!, 'Yes, withdraw me');
    await world.advance(MESSAGE_UPDATE_MS);
    await undo(world, judge, postWith(world, 'withdrew from'));
    expect(comparable(stateOf(world))).toEqual(before);
  });

  it('/tournament_log and /tournament_undo work without the posts, for the council and administrators', async () => {
    await begin(8);
    await decide(world, judge, 'Pause', [], { reason: 'dinner' });
    const id = lastTournament(world).events.find((event) => event.type === 'paused')!.id;
    await lastPost(world).delete();
    await world.restartBot();
    const log = await deputy.slash('tournament_log', { in: councilChannel(world) });
    expect(log.ephemeral).toBe(true);
    expect(log.content).toContain(`\`${id}\``);
    expect(log.content).toContain('dinner');
    const panel = await deputy.slash('tournament_undo', { in: councilChannel(world), options: { event: id } });
    await confirmMenu(world, deputy, panel);
    expect(stateOf(world).paused).toBeNull();
    expect(
      (await deputy.slash('tournament_undo', { in: councilChannel(world), options: { event: id } })).content,
    ).toContain('was undone already');
    expect(
      (await deputy.slash('tournament_undo', { in: councilChannel(world), options: { event: 'e1' } })).content,
    ).toContain('no decision');
  });

  it('the posts survive a restart, and are not posted twice', async () => {
    await begin(8);
    await decide(world, judge, 'Pause');
    const posts = auditPosts(world).length;
    await world.restartBot();
    await world.advance(3 * TICK_MS);
    expect(auditPosts(world)).toHaveLength(posts);
    await undo(world, deputy, postWith(world, 'paused the tournament'), { reason: 'mistake' });
    expect(lastPost(world).content).toContain('mistake');
    expect(auditPosts(world)).toHaveLength(posts + 1);
  });

  it('says who joined or left the council, and by whom when the bot may read that', async () => {
    await begin(8);
    world.discord.setOverwriteManually(
      councilChannel(world),
      world.player('newbie').user,
      { allow: 1024n },
      { by: world.admin().user },
    );
    await world.advance(TICK_MS);
    expect(lastPost(world).content).toBe(
      `➕ <@${world.player('newbie').id}> was added to the council by <@${world.admin().id}>.`,
    );
    dismiss(world, world.player('newbie'));
    await world.advance(TICK_MS);
    expect(lastPost(world).content).toContain('was removed from the council');
    const posts = auditPosts(world).length;
    await world.advance(5 * TICK_MS);
    expect(auditPosts(world)).toHaveLength(posts);
  });
});

describe('a storage that fails', () => {
  it('a decision whose answer is lost is done once and reported as done', async () => {
    await begin(8);
    const panel = await openMenu(world, judge, 'Pause');
    const store = (world.bot as any).tournaments.store;
    const original = store.appendEvents.bind(store);
    const lost = jest.spyOn(store, 'appendEvents').mockImplementationOnce(async (...args: unknown[]) => {
      await original(...args);
      throw new Error('the answer is lost');
    });
    expect((await confirmMenu(world, judge, panel)).content).toMatch(/^✅/);
    lost.mockRestore();
    expect(lastTournament(world).events.filter((event) => event.type === 'paused')).toHaveLength(1);
  });

  it('the same before the start, where the decision is not in the log of the core', async () => {
    world = await World.start();
    judge = appoint(world, 'judge');
    await createTournament(world, { name: 'Test Cup' });
    const panel = await openMenu(world, judge, 'Move the start', '=+60');
    const store = (world.bot as any).tournaments.store;
    const original = store.updateMeta.bind(store);
    const lost = jest.spyOn(store, 'updateMeta').mockImplementationOnce(async (...args: unknown[]) => {
      await original(...args);
      throw new Error('the answer is lost');
    });
    expect((await confirmMenu(world, judge, panel)).content).toMatch(/^✅/);
    lost.mockRestore();
    expect(activeTournament(world).meta.startAt).toBe(START_AT + 60 * MINUTE);
    expect(activeTournament(world).meta.council?.actions).toHaveLength(1);
  });

  it('a decision that is not stored is not claimed, and can be made again', async () => {
    await begin(8);
    const panel = await openMenu(world, judge, 'Pause');
    const store = (world.bot as any).tournaments.store;
    const broken = jest.spyOn(store, 'appendEvents').mockRejectedValueOnce(new Error('down'));
    expect((await confirmMenu(world, judge, panel)).content).toContain('may not have been saved');
    broken.mockRestore();
    expect(stateOf(world).paused).toBeNull();
    await decide(world, judge, 'Pause');
    expect(stateOf(world).paused).not.toBeNull();
  });
});
