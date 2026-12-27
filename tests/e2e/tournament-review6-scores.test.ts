/** Review 6: scores against finals that are being played, against undo, against the completion. */
import { ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import {
  appoint,
  comparable,
  confirmMenu,
  consoleOf,
  decide,
  expectRatingsFollowLog,
  openMenu,
  postWith,
  ratingRows,
  stateOf,
  undo,
} from './council_helpers';
import {
  councilNotes,
  dmTexts,
  lastTournament,
  liveMatches,
  MINUTE,
  playMatch,
  readyMatch,
  RESULT_STAYS_MS,
  runTournament,
  statusMessage,
  TICK_MS,
  TournamentMatch,
  weeklyChannel,
} from './tournament_helpers';

let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;
async function begin(count = 4, base: Record<string, unknown> = {}): Promise<void> {
  world = await World.start({ gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base } } }] });
  players = world.players(...Array.from({ length: count }, (_, i) => `p${i + 1}`));
  await runTournament(world, players, { options: { team_size: 1 } });
  [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
}
afterEach(() => world.dispose());
async function enter(player: ScriptedPlayer, match: TournamentMatch, red: number, blue: number) {
  return player.submit(await player.clickIn(match.channel, 'Enter the score'), { a: String(red), b: String(blue) });
}
const resultOf = (m: TournamentMatch) => stateOf(world).encounters[m.encounterId].games[m.gameNumber - 1].result;

/** Four 1v1 teams: A wins all, the others beat each other in a circle; Q (best seed) meets A in round 3 and is in the final by the seed. */
async function toFinal() {
  const teams = () => stateOf(world).teams;
  const [q] = [...teams()].sort((a, b) => a.seed - b.seed);
  const idOf = (m: TournamentMatch, side: 'red' | 'blue') => teams().find((t) => t.players[0] === m[side][0].id)!.id;
  const play = async (win: (a: string, b: string) => string) => {
    const now = liveMatches(world);
    for (const m of now)
      await playMatch(world, m, win(idOf(m, 'red'), idOf(m, 'blue')) === idOf(m, 'red') ? 'red' : 'blue');
    return now;
  };
  const wait = async (n: number) => {
    for (let i = 0; i < 40 && (stateOf(world).rounds.length < n || liveMatches(world).length < 2); i++)
      await world.advance(TICK_MS);
  };
  const r1 = await play((a, b) => (a === q.id ? a : b === q.id ? b : a));
  const c = r1
    .map((m) => [idOf(m, 'red'), idOf(m, 'blue')])
    .find((p) => p.includes(q.id))!
    .find((id) => id !== q.id)!;
  await wait(2);
  const r2p = liveMatches(world).map((m) => [idOf(m, 'red'), idOf(m, 'blue')]);
  const d = r2p.find((p) => p.includes(q.id))!.find((id) => id !== q.id)!;
  const a = teams()
    .map((t) => t.id)
    .find((id) => ![q.id, c, d].includes(id))!;
  // Round 1 was a against d: a has to have won it.
  const first = Object.values(stateOf(world).encounters).find((e) => e.round === 1 && [e.teamA, e.teamB].includes(a))!;
  if ((first.teamA === a ? 'A' : 'B') !== first.games[0].result!.winner) {
    await decide(world, judge, 'Matches & results', [first.id, `over:1:${first.teamA === a ? 'A' : 'B'}`]);
  }
  // Q beat C, D beats Q, C beats D.
  await play((x, y) => ([x, y].includes(a) ? a : d));
  await wait(3);
  const r3 = await play((x, y) => ([x, y].includes(a) ? a : c));
  const last = r3.find((m) => [idOf(m, 'red'), idOf(m, 'blue')].includes(c))!;
  return {
    q,
    a,
    c,
    d,
    last,
    winner: last.red[0].id === teams().find((t) => t.id === c)!.players[0] ? last.red[0] : last.blue[0],
  };
}

/** The two teams of the final, sorted; null while it is not paired. */
const finalists = (): string[] | null => {
  const { final, encounters } = stateOf(world);
  return final && [encounters[final.encounterId].teamA, encounters[final.encounterId].teamB as string].sort();
};
async function toLiveFinal(): Promise<TournamentMatch> {
  for (let i = 0; i < 40 && liveMatches(world).length === 0; i++) await world.advance(TICK_MS / 2);
  const [final] = liveMatches(world);
  expect(final.encounterId).toBe(stateOf(world).final!.encounterId);
  return final;
}

describe.each([
  ['no break', { breakMinutes: 0 }, 2],
  ['five minutes break, ten minutes for the score', { breakMinutes: 5, extra: { scoreEntryMinutes: 10 } }, 10],
])('%s', (_n, base, minutes) => {
  it('D1 the final waits for the scores; a player who is not in it cannot end it by typing one', async () => {
    await begin(4, base);
    const { q, a, last, winner } = await toFinal();
    // Opened in time, sent when the final is played.
    const form = await winner.clickIn(last.channel, 'Enter the score');
    await world.advance(minutes * MINUTE - 5000);
    expect(stateOf(world).final).toBeNull();
    const final = await toLiveFinal();
    expect(finalists()).toEqual([a, q.id].sort());
    await readyMatch(world, final);
    await final.players[0].clickIn(final.channel, 'Red Wins');
    const red = last.red[0] === winner;
    const late = await winner.submit(form, { a: red ? '30' : '0', b: red ? '0' : '30' });
    expect(late.content).not.toContain('✅');
    await world.advance(TICK_MS);
    expect(resultOf(last)!.score).toBeUndefined();
    expect(finalists()).toEqual([a, q.id].sort());
    expect([final.doc().state, final.doc().outcome ?? null]).toEqual(['in_progress', null]);
  });
});

it('D1 the wait is part of the break and ends by itself, also when the bot restarts in it', async () => {
  await begin(4, { breakMinutes: 5 });
  await toFinal();
  const ended = Date.now();
  await world.advance(MINUTE);
  await world.restartBot({ kill: true });
  await world.advance(MINUTE + 2 * TICK_MS);
  expect(stateOf(world).final).not.toBeNull();
  const start = stateOf(world).final!.scheduledStart;
  expect(start - ended).toBeLessThanOrEqual(5 * MINUTE + 2 * TICK_MS);
  expect(start - ended).toBeGreaterThanOrEqual(5 * MINUTE - TICK_MS);
  await toLiveFinal();
});

it('undoing a changed result brings the old winner back, although somebody set the score meanwhile', async () => {
  await begin();
  const [match] = liveMatches(world);
  await playMatch(world, match, 'red');
  await world.advance(RESULT_STAYS_MS + TICK_MS);
  await decide(world, judge, 'Matches & results', ['R1 M1', 'over:1:B']);
  const post = postWith(world, 'changed the result');
  await decide(world, deputy, 'Matches & results', ['R1 M1', 'score:1', '=7:10']);
  const done = await undo(world, judge, post);
  await world.settle();
  await expectRatingsFollowLog(world);
  expect(resultOf(match)!.winner).toBe('A');
});

it('a score that is sent when the tournament is over: no second end, ratings the same', async () => {
  await begin(4, { breakMinutes: 0, extra: { scoreEntryMinutes: 10 } });
  const { last, winner } = await toFinal();
  const form = await winner.clickIn(last.channel, 'Enter the score');
  await playMatch(world, await toLiveFinal(), 'red');
  for (let i = 0; i < 30 && lastTournament(world).record.status !== 'completed'; i++) await world.advance(TICK_MS);
  const ratings = ratingRows(world);
  const dms = players.map((p) => dmTexts(p).length);
  const posts = weeklyChannel(world).history.length;
  const red = last.red[0] === winner;
  const late = await winner.submit(form, { a: red ? '30' : '0', b: red ? '0' : '30' });
  expect(late.content).not.toContain('✅');
  await world.advance(11 * MINUTE);
  expect(lastTournament(world).record.status).toBe('completed');
  expect(players.map((p) => dmTexts(p).length)).toEqual(dms);
  expect(weeklyChannel(world).history).toHaveLength(posts);
  expect(ratingRows(world)).toEqual(ratings);
  await expectRatingsFollowLog(world);
});

it('a match channel that waits for scores does not hold the forfeit of a short team up', async () => {
  world = await World.start({
    gamemodes: [
      {
        ...TEST_GAMEMODES[0],
        tournament: { settings: { base: { bestOf: 3, extra: { scoreEntryMinutes: 10, shortTeamWaitMinutes: 5 } } } },
      },
    ],
  });
  players = world.players('p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8');
  await runTournament(world, players);
  const [match] = liveMatches(world);
  await readyMatch(world, match);
  const asked = await match.red[0].click(statusMessage(world), 'Withdraw');
  await match.red[0].click(asked.message!, asked.message!.buttons[0].label);
  for (const p of [match.red[1], ...match.blue]) await p.clickIn(match.channel, 'Red Wins');
  await world.settle();
  await world.advance(6 * MINUTE);
  expect(stateOf(world).encounters[match.encounterId].games).toHaveLength(1);
  const at6 = stateOf(world).encounters[match.encounterId].forfeit;
  await world.advance(5 * MINUTE);
  expect(at6).not.toBeNull();
});

describe('D3 the final and a score of the council', () => {
  /** Whether the winner of the last match, by 30:0, would be in the final instead of a finalist. */
  const lift = (last: TournamentMatch, winner: ScriptedPlayer) => (last.red[0] === winner ? '=30:0' : '=0:30');

  it.each(['in the break', 'while they ready up', 'while it is played'])('%s: it stands', async (when) => {
    await begin();
    const { last, winner, c } = await toFinal();
    while (!stateOf(world).final) await world.advance(TICK_MS);
    const before = finalists()!;
    expect(before).not.toContain(c);
    const final = when === 'in the break' ? null : await toLiveFinal();
    if (when === 'while it is played') await readyMatch(world, final!);
    const state = final?.doc().state;
    const panel = await openMenu(world, judge, 'Matches & results', last.encounterId, 'score:1', lift(last, winner));
    expect(panel.text).toContain('never changes who plays it');
    await confirmMenu(world, judge, panel);
    await world.advance(1000);
    expect(councilNotes(world).filter((note) => note.includes('A score changes who is on top'))).toHaveLength(1);
    await world.advance(TICK_MS);
    expect(finalists()).toEqual(before);
    if (final) expect([final.doc().state, final.doc().outcome ?? null]).toEqual([state, null]);
    expect(consoleOf(world).buttons.some(({ label }) => label === 'Warnings')).toBe(true);
    // Taking it back is told as well, and changes nothing about the final either.
    await undo(world, deputy, postWith(world, 'set the score of'));
    await world.advance(TICK_MS);
    expect(finalists()).toEqual(before);
    expect(councilNotes(world).filter((note) => note.includes('A score changes who is on top'))).toHaveLength(2);
    expect(consoleOf(world).buttons.some(({ label }) => label === 'Warnings')).toBe(false);
  });

  it('without a maximum 200:0 is stored; that it changes who is on top is told to the council at once', async () => {
    await begin();
    const { last, winner } = await toFinal();
    const red = last.red[0] === winner;
    const notes = councilNotes(world).length;
    expect((await enter(winner, last, red ? 200 : 0, red ? 0 : 200)).content).toBe('Thanks, the score is stored.');
    await world.advance(1000);
    const told = councilNotes(world).slice(notes).join('\n');
    expect(told).toContain('A score changes who is on top');
    expect(told).not.toContain('unusual score');
  });

  it('with a maximum of 30 an invented 200:0 is refused, and 30:0 is told to the council at once', async () => {
    await begin(4, { extra: { maxGameScore: 30 } });
    const { c, last, winner } = await toFinal();
    const red = last.red[0] === winner;
    expect((await enter(winner, last, red ? 200 : 0, red ? 0 : 200)).content).toContain('from 0 to 30');
    expect((await enter(winner, last, red ? 31 : 0, red ? 0 : 31)).content).toContain('from 0 to 30');
    expect(resultOf(last)!.score).toBeUndefined();
    const notes = councilNotes(world).length;
    await enter(winner, last, red ? 30 : 0, red ? 0 : 30);
    await world.advance(1000);
    const told = councilNotes(world).slice(notes).join('\n');
    expect(told).toContain('A score changes who is on top');
    expect(told).toContain('unusual score');
    // They have the time until the final is paired to correct it.
    expect(stateOf(world).final).toBeNull();
    await decide(world, judge, 'Matches & results', [last.encounterId, 'score:1', '=']);
    while (!stateOf(world).final) await world.advance(TICK_MS);
    expect(finalists()).not.toContain(c);
  });

  it('a changed RESULT still pairs the final again in the break, and not once it has its match', async () => {
    await begin();
    const { last, c } = await toFinal();
    while (!stateOf(world).final) await world.advance(TICK_MS);
    const before = finalists()!;
    const first = Object.values(stateOf(world).encounters).filter(
      (e) => e.stage === 'main' && e.teamB && [e.teamA, e.teamB].includes(c) && e.id !== last.encounterId,
    );
    const lost = first.find((e) => (e.teamA === c ? 'A' : 'B') !== e.games[0].result!.winner)!;
    await decide(world, judge, 'Matches & results', [lost.id, `over:1:${lost.teamA === c ? 'A' : 'B'}`]);
    await world.advance(TICK_MS);
    const after = finalists()!;
    expect(after).toContain(c);
    const final = await toLiveFinal();
    await undo(world, deputy, postWith(world, 'changed the result'));
    await world.advance(TICK_MS);
    expect(finalists()).toEqual(after);
    expect(finalists()).not.toEqual(before);
    expect(final.doc().outcome ?? null).toBeNull();
    expect(consoleOf(world).buttons.some(({ label }) => label === 'Warnings')).toBe(true);
  });
});

describe('D2 scores and results of the council, undone in any order', () => {
  it.each([
    [['result', 'score'], 'A'],
    [['score', 'result'], 'A'],
  ])('undo %j', async (order, winner) => {
    await begin();
    const [match] = liveMatches(world);
    await playMatch(world, match, 'red');
    await world.advance(RESULT_STAYS_MS + TICK_MS);
    const before = comparable(stateOf(world));
    await decide(world, judge, 'Matches & results', ['R1 M1', 'over:1:B']);
    await decide(world, deputy, 'Matches & results', ['R1 M1', 'score:1', '=7:10']);
    expect(resultOf(match)).toMatchObject({ winner: 'B', score: { a: 7, b: 10 } });
    const post = { result: postWith(world, 'changed the result'), score: postWith(world, 'set the score of') };
    await undo(world, judge, post[order[0] as 'score']);
    expect(resultOf(match)!.score).toBeUndefined();
    expect(resultOf(match)!.winner).toBe(order[0] === 'result' ? 'A' : 'B');
    await undo(world, judge, post[order[1] as 'score']);
    await world.settle();
    expect(resultOf(match)!.winner).toBe(winner);
    expect(comparable(stateOf(world))).toEqual(before);
    await expectRatingsFollowLog(world);
  });
});
