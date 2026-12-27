/**
 * The score of a game: optional, entered by its players while the channel of the match is there, corrected by the
 * council. And players who try to enter it for others, against the result, too late, or all the time.
 */
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import {
  appoint,
  auditPosts,
  comparable,
  decide,
  openMenu,
  postWith,
  ratingRows,
  stateOf,
  undo,
} from './council_helpers';
import {
  activeTournament,
  CLOSE_MS,
  councilNotes,
  lastTournament,
  liveMatches,
  MINUTE,
  playMatch,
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

const BREAK_MS = 5 * MINUTE;
const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);

async function begin(count = 4, base: Record<string, unknown> = {}): Promise<void> {
  world = await World.start({ gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base } } }] });
  players = world.players(...names(count));
  await runTournament(world, players, { options: { team_size: 1 } });
  [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
}
afterEach(() => world.dispose());

const resultOf = (match: TournamentMatch) =>
  stateOf(world).encounters[match.encounterId].games[match.gameNumber - 1].result;
const press = (player: ScriptedPlayer, match: TournamentMatch): Promise<InteractionResult> =>
  player.clickIn(match.channel, 'Enter the score');
async function enter(player: ScriptedPlayer, match: TournamentMatch, red: number | string, blue: number | string) {
  return player.submit(await press(player, match), { a: String(red), b: String(blue) });
}
const channelExists = (match: TournamentMatch): boolean => world.channels().some(({ id }) => id === match.channel.id);
const said = (match: TournamentMatch): string => match.channel.history.map(({ content }) => content).join('\n');
/** The encounters with their results in the status message. */
const rounds = (): string => {
  const id = lastTournament(world).meta.statusMessageId;
  const message = weeklyChannel(world).history.find((candidate) => candidate.id === id)!;
  return (
    message.embed!.fields.flatMap(({ name, value }) => (/^(Round|Final)/.test(name) ? [name, value] : [])).join('\n') +
    '\n'
  );
};
const scoreEvents = () => lastTournament(world).events.filter(({ type }) => type === 'scoreEntered');
const councilSays = (text: string): string[] => councilNotes(world).filter((note) => note.includes(text));
/** The first match, won by Red. */
async function redWins(): Promise<TournamentMatch> {
  const [match] = liveMatches(world);
  await playMatch(world, match, 'red');
  return match;
}

describe('the players', () => {
  it('enter the score; it is said in the channel and shown with the result; the ratings do not change', async () => {
    await begin();
    const match = await redWins();
    const ratings = ratingRows(world);
    const opened = await press(match.blue[0], match);
    expect(opened.modal).toMatchObject({ title: 'Enter the score' });
    expect(opened.modal!.inputs.map(({ label }) => label)).toEqual([
      `Red: ${match.red[0].name}`,
      `Blue: ${match.blue[0].name}`,
    ]);
    const reply = await match.blue[0].submit(opened, { a: '10', b: '7' });
    expect(reply.content).toBe('Thanks, the score is stored.');
    expect(reply.message!.ephemeral).toBe(true);
    expect(resultOf(match)).toMatchObject({ winner: 'A', score: { a: 10, b: 7 } });
    await world.settle();
    expect(said(match)).toContain('**10:7**');
    await world.advance(TICK_MS);
    expect(rounds()).toContain(`**${match.red[0].name}** 1:0 ${match.blue[0].name} (10:7)`);
    expect(ratingRows(world)).toEqual(ratings);
    // Nothing for the council to do.
    expect(councilSays('score')).toEqual([]);
  });

  it('do not have to: the round goes on without, and nobody waits in a match for it', async () => {
    await begin();
    const matches = liveMatches(world);
    for (const match of matches) await playMatch(world, match, 'red');
    await world.advance(1000);
    // Every encounter is there, with a score or without.
    for (const { red, blue } of matches) expect(rounds()).toContain(`**${red[0].name}** 1:0 ${blue[0].name}\n`);
    await world.advance(CLOSE_MS);
    // Free for whatever comes next, while the channel is still there.
    for (const player of players) expect(world.bot!.getTournamentBridge('duel')!.isInMatch(player.id)).toBe(false);
    expect(matches.map(channelExists)).toEqual([true, true]);
    await world.advance(RESULT_STAYS_MS);
    expect(matches.map(channelExists)).toEqual([false, false]);
    await world.advance(BREAK_MS);
    expect(liveMatches(world)).toHaveLength(2);
    expect(scoreEvents()).toEqual([]);
  });

  it('the channel goes early when one of its players has to play again', async () => {
    await begin(4, { breakMinutes: 0 });
    const matches = liveMatches(world);
    for (const match of matches) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    expect(matches.map(channelExists)).toEqual([false, false]);
    expect(liveMatches(world)).toHaveLength(2);
  });

  it('the first entry stands; the other team may agree, the own team cannot change it', async () => {
    await begin();
    const match = await redWins();
    await enter(match.red[0], match, 10, 7);
    expect((await enter(match.blue[0], match, 10, 7)).content).toContain('entered already');
    expect((await enter(match.red[0], match, 20, 0)).content).toContain('entered already');
    expect(resultOf(match)!.score).toEqual({ a: 10, b: 7 });
    expect(scoreEvents()).toHaveLength(1);
  });

  it('two different scores: none is stored, the council is told once and sets it, and undoes that', async () => {
    await begin();
    const match = await redWins();
    await enter(match.red[0], match, 10, 7);
    expect((await enter(match.blue[0], match, 10, 9)).content).toContain('different score');
    expect(resultOf(match)).toMatchObject({ winner: 'A', scoreDisputed: true });
    expect(resultOf(match)!.score).toBeUndefined();
    // It is not a game of who has the last word.
    for (const player of [match.red[0], match.blue[0]]) {
      expect((await enter(player, match, 10, 7)).content).toContain('council decides');
    }
    await world.settle();
    const [note, ...more] = councilSays('entered different scores');
    expect(more).toEqual([]);
    expect(note).toContain(`<@${match.red[0].id}> says`);
    expect(note).toContain('**10:7**');
    expect(note).toContain('**10:9**');

    const before = comparable(stateOf(world));
    await decide(world, judge, 'Matches & results', ['R1 M1', 'score:1', '=10:8']);
    expect(resultOf(match)).toMatchObject({ winner: 'A', score: { a: 10, b: 8 } });
    // The word of the council stands.
    expect((await enter(match.red[0], match, 10, 7)).content).toContain('council decides');
    await undo(world, deputy, postWith(world, 'set the score of'));
    expect(comparable(stateOf(world))).toEqual(before);
  });

  it('of a best of three: the score of game 1 can still be entered in the channel of game 2', async () => {
    await begin(4, { bestOf: 3 });
    const first = await redWins();
    await world.advance(CLOSE_MS + TICK_MS);
    const second = liveMatches(world).find(({ encounterId }) => encounterId === first.encounterId)!;
    expect(second.gameNumber).toBe(2);
    expect(said(second)).toContain('the score of **game 1**');
    await enter(first.red[0], second, 10, 3);
    expect(resultOf(first)!.score).toEqual({ a: 10, b: 3 });
    expect(second.doc().state).toBe('ready_up');
    await playMatch(world, second, 'red');
    await world.settle();
    expect(resultOf(second)).toMatchObject({ winner: 'A' });
    expect(resultOf(second)!.score).toBeUndefined();
  });

  it('of the final, also when the tournament is over but its last channel is still there', async () => {
    await begin();
    let match = liveMatches(world)[0];
    for (let step = 0; step < 60 && lastTournament(world).meta.phase === 'running'; step++) {
      for (const live of liveMatches(world)) await playMatch(world, (match = live), 'red');
      if (lastTournament(world).meta.phase === 'running') await world.advance(TICK_MS);
    }
    expect(match.encounterId).toBe(stateOf(world).final!.encounterId);
    await world.advance(CLOSE_MS);
    expect(channelExists(match)).toBe(true);
    const posts = weeklyChannel(world).history.map(({ content }) => content);
    expect((await enter(match.red[0], match, 5, 2)).content).toBe('Thanks, the score is stored.');
    expect(resultOf(match)!.score).toEqual({ a: 5, b: 2 });
    await world.advance(RESULT_STAYS_MS + 2 * TICK_MS);
    expect(lastTournament(world).record.status).toBe('completed');
    expect(channelExists(match)).toBe(false);
    expect(rounds()).toContain('5:2');
    // Nothing is announced a second time: the ranking is the same.
    expect(weeklyChannel(world).history.map(({ content }) => content)).toEqual(posts);
  });

  it('switched off by the council: no button, and the channel closes as before', async () => {
    await begin();
    await decide(world, judge, 'Settings', ['base', 'scoreEntryMinutes', '=0']);
    // For matches that start from then on; one that is running says nothing about scores either.
    const match = await redWins();
    expect(said(match)).not.toContain('score');
    expect(match.channel.history.flatMap(({ buttons }) => buttons.map(({ label }) => label))).not.toContain(
      'Enter the score',
    );
  });
});

describe('the council', () => {
  it('sets, corrects and removes a score later; every step has an audit post and an Undo', async () => {
    await begin();
    const match = await redWins();
    const ratings = ratingRows(world);
    await world.advance(RESULT_STAYS_MS + TICK_MS);
    const path = ['R1 M1', 'score:1'];
    await decide(world, judge, 'Matches & results', [...path, '=10:7'], { reason: 'demo' });
    expect(postWith(world, 'set the score of').content).toContain('**10:7**');
    await decide(world, deputy, 'Matches & results', [...path, '=12:7']);
    expect(resultOf(match)!.score).toEqual({ a: 12, b: 7 });
    await decide(world, deputy, 'Matches & results', [...path, '=']);
    expect(resultOf(match)!.score).toBeUndefined();
    await undo(world, judge, postWith(world, 'removed the score of'));
    expect(resultOf(match)!.score).toEqual({ a: 12, b: 7 });
    expect(resultOf(match)!.winner).toBe('A');
    expect(ratingRows(world)).toEqual(ratings);
  });

  it.each(['7:10', '10:10', '10', 'ten:7', '-1:4', '99999999:1'])(
    'cannot store "%s" for a win of Red',
    async (typed) => {
      await begin();
      const match = await redWins();
      const events = lastTournament(world).events.length;
      const posts = auditPosts(world).length;
      await decide(world, judge, 'Matches & results', ['R1 M1', 'score:1', `=${typed}`]).catch(() => undefined);
      expect(resultOf(match)!.score).toBeUndefined();
      expect(lastTournament(world).events).toHaveLength(events);
      expect(auditPosts(world)).toHaveLength(posts);
    },
  );
});

describe('attacks', () => {
  const form = (
    player: ScriptedPlayer,
    match: { channel: TournamentMatch['channel'] },
    matchId: string,
    a: string,
    b: string,
  ) => player.sendModal(match.channel, `t:${activeTournament(world).record.id}:sf:${matchId}`, { a, b });

  it('forged forms: another match, somebody who does not play, a spectator of the council, a made up id', async () => {
    await begin();
    const match = await redWins();
    const [other] = liveMatches(world);
    const events = lastTournament(world).events.length;
    const stranger = world.player('stranger');
    for (const player of [other.red[0], other.blue[0], stranger, judge]) {
      expect((await form(player, match, match.id, '10', '0')).content).toContain('Only the players of this match');
    }
    expect((await judge.clickIn(match.channel, 'Enter the score')).content).toContain('Only the players of this match');
    // Before the game is decided.
    expect((await form(other.red[0], other, other.id, '10', '0')).content).toContain('cannot be entered any more');
    expect((await form(match.red[0], match, 'nonsense', '10', '0')).content).toContain('cannot be entered any more');
    expect(lastTournament(world).events).toHaveLength(events);
  });

  it('a form that was opened in time and sent after the channel closed, or after the bot started again', async () => {
    await begin();
    const match = await redWins();
    const opened = await press(match.red[0], match);
    await world.advance(RESULT_STAYS_MS + TICK_MS);
    expect((await match.red[0].submit(opened, { a: '10', b: '0' })).content).toContain('cannot be entered any more');
    const second = await redWins();
    const again = await press(second.red[0], second);
    await world.restartBot();
    expect((await second.red[0].submit(again, { a: '10', b: '0' })).content).toContain('cannot be entered any more');
    expect(scoreEvents()).toEqual([]);
  });

  it('a score that says the other team won, a level one, and things that are no numbers', async () => {
    await begin();
    const match = await redWins();
    for (const [a, b] of [
      ['7', '10'],
      ['7', '7'],
      ['0', '0'],
    ]) {
      expect((await enter(match.blue[0], match, a, b)).content).toContain('does not fit to who won');
    }
    for (const [a, b] of [
      ['-1', '0'],
      ['1e2', '0'],
      ['1.5', '0'],
      [' ', '0'],
      ['１０', '0'],
    ]) {
      expect((await form(match.blue[0], match, match.id, a, b)).content).toContain('two whole numbers');
    }
    expect(scoreEvents()).toEqual([]);
  });

  it.each([31, 200, 9999])(
    '%i:0 is a score like any other: there is no maximum, and nothing is unusual',
    async (most) => {
      await begin();
      const match = await redWins();
      expect((await enter(match.red[0], match, most, 0)).content).toBe('Thanks, the score is stored.');
      expect(resultOf(match)!.score).toEqual({ a: most, b: 0 });
      await world.advance(TICK_MS);
      expect(councilSays('unusual')).toEqual([]);
      expect(rounds()).toContain(`(${most}:0)`);
    },
  );

  it('the form takes four digits, and so does the council', async () => {
    await begin();
    const match = await redWins();
    const opened = await press(match.red[0], match);
    expect(opened.modal!.inputs.map(({ maxLength }) => maxLength)).toEqual([4, 4]);
    const path = [match.encounterId, 'score:1'];
    const refused = await openMenu(world, judge, 'Matches & results', ...path, '=10000:0');
    expect(refused.text).toContain('at most 4 digits');
    await decide(world, judge, 'Matches & results', [...path, '=9999:0']);
    expect(resultOf(match)!.score).toEqual({ a: 9999, b: 0 });
  });

  it('the council can set a maximum and take it away again', async () => {
    await begin();
    const match = await redWins();
    await decide(world, judge, 'Settings', ['base', 'maxGameScore', '=30']);
    expect((await enter(match.red[0], match, 31, 0)).content).toContain('from 0 to 30');
    const refused = await openMenu(world, judge, 'Matches & results', match.encounterId, 'score:1', '=31:0');
    expect(refused.text).toContain('No score is higher than 30');
    await decide(world, judge, 'Settings', ['base', 'maxGameScore', '=']);
    expect((await enter(match.red[0], match, 31, 0)).content).toBe('Thanks, the score is stored.');
  });

  it('spam: a hundred entries make two events, two posts and one line for the council', async () => {
    await begin();
    const match = await redWins();
    const before = match.channel.history.length;
    await Promise.all(
      Array.from({ length: 50 }, (_, index) => [
        form(match.red[0], match, match.id, String(10 + (index % 20)), '1'),
        form(match.blue[0], match, match.id, String(10 + (index % 20)), '2'),
      ]).flat(),
    );
    await world.advance(1000);
    expect(scoreEvents()).toHaveLength(2);
    expect(match.channel.history.length - before).toBeLessThanOrEqual(2);
    expect(councilSays('entered different scores')).toHaveLength(1);
    expect(resultOf(match)).toMatchObject({ winner: 'A', scoreDisputed: true });
  });

  it('after the council turned the result around: the old score is gone and no player brings one back', async () => {
    await begin();
    const match = await redWins();
    await enter(match.red[0], match, 10, 0);
    await decide(world, judge, 'Matches & results', ['R1 M1', 'over:1:B']);
    expect(resultOf(match)).toMatchObject({ winner: 'B' });
    expect(resultOf(match)!.score).toBeUndefined();
    expect((await enter(match.red[0], match, 10, 0)).content).toMatch(/does not fit|council decides/);
    expect((await enter(match.blue[0], match, 0, 10)).content).toContain('council decides');
    await undo(world, deputy, postWith(world, 'changed the result'));
    expect(resultOf(match)).toMatchObject({ winner: 'A', score: { a: 10, b: 0 } });
  });

  it('a player who was taken out of the team has no word any more', async () => {
    world = await World.start({ gamemodes: TEST_GAMEMODES });
    players = world.players(...names(8));
    await runTournament(world, players);
    judge = appoint(world, 'judge');
    const match = await redWins();
    const gone = match.red[0];
    const asked = await gone.click(statusMessage(world), 'Withdraw');
    await gone.click(asked.message!, asked.message!.buttons[0].label);
    expect((await enter(gone, match, 10, 0)).content).toContain('Only the players of this match');
    expect((await enter(match.red[1], match, 10, 5)).content).toContain('Thanks');
  });
});
