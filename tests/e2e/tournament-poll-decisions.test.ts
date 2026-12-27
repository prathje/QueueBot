/**
 * What the council decides about the time poll, as part of the log; a config that breaks while a poll is open; votes
 * of accounts that never played; and the texts that have to fit into one message.
 */
import { decidedLines } from '../../src/tournament/service/render';
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, auditPosts, confirmMenu, postWith } from './council_helpers';
import {
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  MINUTE,
  passStart,
  startNow,
  statusMessage,
  storedTournaments,
  TICK_MS,
  weeklyChannel,
} from './tournament_helpers';
import {
  advanceTo,
  passClose,
  pick,
  pickAll,
  POLL_CLOSE,
  pollConsole,
  pollMessage,
  pollOf,
  weeklyGamemodes,
  weeklyTexts,
  closePoll,
  startWithOneVote,
} from './weekly_helpers';

let world: World;
const HONEST = ['ann', 'bob', 'cat', 'dan'];
const CLOSED = 'closed the weekly poll early';
const begin = async (config = {}): Promise<void> => {
  world = await World.start({ gamemodes: weeklyGamemodes(config) });
};
afterEach(() => world?.dispose());

describe('the council decisions about the poll', () => {
  it('are in /tournament_log and undone by /tournament_undo, before there was any tournament', async () => {
    await begin();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await closePoll(world);
    await world.advance(TICK_MS);
    const log = await deputy.slash('tournament_log', { in: councilChannel(world) });
    expect(log.content).toContain('`p1`');
    expect(log.content).toContain(CLOSED);
    const panel = await deputy.slash('tournament_undo', { in: councilChannel(world), options: { event: 'p1' } });
    expect((await deputy.click(panel.message!, 'Undo')).content).toMatch(/^Undone/);
    await world.advance(TICK_MS);
    expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE });
    // The post about the closing says that it was undone, and the undo has its own.
    expect(postWith(world, 'took back that').content).toContain(deputy.mention);
    expect(auditPosts(world).filter((post) => post.findButton('Undo'))).toEqual([]);
    const again = await judge.slash('tournament_undo', { in: councilChannel(world), options: { event: 'p1' } });
    expect(again.content).toContain('undone already');
    expect((await judge.click(pollConsole(world), 'Log')).content).toContain('`p1`');
  });

  it('have a post, once, also when Discord refused it and the bot was restarted', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    const council = councilChannel(world);
    const allow = world.discord.refuse('channel.send', (target: { id?: string }) => target?.id === council.id);
    await closePoll(world);
    await world.advance(TICK_MS);
    allow();
    await world.restartBot({ kill: true });
    await world.advance(3 * TICK_MS);
    await world.restartBot({ kill: true });
    await world.advance(3 * TICK_MS);
    expect(auditPosts(world).filter((post) => post.content.includes(CLOSED))).toHaveLength(1);
  });

  it('keep their post when the next poll is there before Discord takes it', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    const council = councilChannel(world);
    await advanceTo(world, POLL_CLOSE - 5 * MINUTE);
    const allow = world.discord.refuse('channel.send', (target: { id?: string }) => target?.id === council.id);
    const { id } = pollOf(world);
    await closePoll(world);
    await world.advance(12 * MINUTE);
    expect(pollOf(world).id).not.toBe(id);
    allow();
    await world.advance(3 * TICK_MS);
    expect(auditPosts(world).filter((post) => post.content.includes(CLOSED))).toHaveLength(1);
  });

  it('are out of reach for players', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    const [mallory] = world.players('mallory');
    await closePoll(world);
    const options = { in: weeklyChannel(world), options: { event: 'p1' } };
    const undone = await mallory.slash('tournament_undo', options);
    expect(undone.message?.components ?? []).toEqual([]);
    expect((await mallory.slash('tournament_log', { in: weeklyChannel(world) })).content).not.toContain('`p1`');
    expect(pollOf(world).actions[0].undoneBy).toBeUndefined();
  });
});

it('a broken config pauses the poll: votes are taken, nothing is decided, and it goes on when it is corrected', async () => {
  await begin();
  const players = world.players(...HONEST);
  await pickAll(world, players.slice(0, 3), 1);
  const { id } = pollOf(world);
  await world.killBot();
  (world as any).gamemodes = weeklyGamemodes({ timezone: 'Europe/Berln' });
  await world.boot();
  await pick(world, players[3], 1);
  await advanceTo(world, POLL_CLOSE + 10 * MINUTE);
  expect(pollOf(world)).toMatchObject({ id, state: 'open' });
  expect(storedTournaments(world)).toEqual([]);
  await world.killBot();
  (world as any).gamemodes = weeklyGamemodes();
  await world.boot();
  await world.advance(2 * MINUTE);
  expect(activeTournament(world).record.name).toBe('Duel Weekly #1');
});

describe('minRatedMatchesToVote', () => {
  const played = async (players: ScriptedPlayer[], count: number, extra = {}): Promise<void> => {
    const { MatchResult } = (world as any).db.models;
    for (const player of players) {
      for (let n = 0; n < count; n++) {
        await MatchResult.insertMany([
          {
            matchId: `${player.id}-${n}-${JSON.stringify(extra)}`,
            queueId: 'q',
            gamemodeId: 'duel',
            winningTeam: 1,
            map: 'dm_one',
            teams: { team1: [player.id], team2: ['x'] },
            players: [player.id, 'x'],
            startedAt: new Date(),
            completedAt: new Date(),
            ...extra,
          },
        ]);
      }
    }
  };

  it('is off: accounts without a match decide like all others', async () => {
    await begin();
    await pickAll(world, world.players(...HONEST), 1);
    await passClose(world);
    expect(storedTournaments(world)).toHaveLength(1);
  });

  it('switched on, votes of accounts below it win nothing and sign nobody up', async () => {
    await begin({ minRatedMatchesToVote: 2 });
    const honest = world.players(...HONEST);
    const fakes = world.players('m1', 'm2', 'm3', 'm4', 'm5');
    await played(honest, 2);
    await played(fakes, 1);
    // None of these counts: another gamemode, unrated, a tournament.
    await played(fakes, 3, { gamemodeId: 'arena' });
    await played(fakes, 3, { rated: false });
    await played(fakes, 3, { tournamentId: 't', encounterId: 'e', gameNumber: 1 });
    expect(pollMessage(world).text).toContain('at least 2 rated queue matches');
    expect((await pick(world, fakes[0], 1)).content).toContain('1 of the 2');
    expect(pollOf(world).votes).toEqual({});
    await pickAll(world, fakes.slice(1), 1);
    expect((await pick(world, honest[0], 4)).content).not.toContain('do not count');
    await pickAll(world, honest.slice(1), 4);
    const slot = pollOf(world).slots[4];
    await passClose(world);
    const { meta } = activeTournament(world);
    expect(meta.startAt).toBe(slot);
    expect(Object.keys(meta.enrolments).sort()).toEqual(honest.map((player) => player.id).sort());
  });

  it('a week with votes of new accounts only is skipped; a failing database decides nothing', async () => {
    await begin({ minRatedMatchesToVote: 1 });
    const { MatchResult } = (world as any).db.models;
    const { find } = MatchResult;
    const { id } = pollOf(world);
    MatchResult.find = () => {
      throw new Error('away');
    };
    // Nobody is turned away because the bot cannot look: these votes are looked at when they are counted.
    await pickAll(world, world.players(...HONEST), 1);
    await passClose(world);
    expect(pollOf(world)).toMatchObject({ id, state: 'open' });
    MatchResult.find = find;
    await world.advance(2 * MINUTE);
    expect(pollOf(world).id).not.toBe(id);
    expect(storedTournaments(world)).toEqual([]);
  });
});

it('a player who writes what the bot would post does not keep it from posting', async () => {
  await begin({ lockDelayMinutes: 30 });
  const [mallory] = world.players('mallory');
  const text =
    '❌ **No Duel weekly this week.** Too few players: 4 are needed at one time, the best had 0. The next poll opens ' +
    'right away.';
  const channel = weeklyChannel(world) as any;
  await advanceTo(world, POLL_CLOSE + MINUTE);
  const forged = await channel.send({ content: text });
  forged.author = mallory.user;
  await world.restartBot({ kill: true });
  await passClose(world);
  expect(weeklyTexts(world).filter((content) => content.includes('No Duel weekly this week'))).toHaveLength(2);
});

it('the start of a large tournament: maps and council are named, no mention is cut, it is one message', async () => {
  world = await startWithOneVote();
  const players = world.players(...Array.from({ length: 80 }, (_, n) => `a-player-with-a-long-name-${n}`));
  await createTournament(world, { name: 'Test Cup', team_size: 2 });
  await enrol(world, players);
  const { id } = activeTournament(world).record;
  const send = (player: ScriptedPlayer, action: string, value: string): Promise<InteractionResult> =>
    player.sendSelect(statusMessage(world), `t:${id}:${action}`, [value]);
  for (const [n, map] of ['dm_one', 'dm_two', 'ctf_one'].entries()) await send(players[n], 'mp', map);
  for (const n of [0, 1, 2]) {
    await players[n].sendClick(statusMessage(world), `t:${id}:es`);
    await send(players[n + 10], 'ev', players[n].id);
  }
  await startNow(world);
  await checkIn(world, players.slice(0, 50));
  for (const map of ['dm_one', 'dm_two', 'ctf_one']) {
    const { proposals } = activeTournament(world).meta.mapVote!;
    await players[proposals.findIndex((proposal) => proposal.map === map)].sendSelect(
      statusMessage(world),
      `t:${id}:mv`,
      ['dm_one', 'dm_two', 'ctf_one'],
    );
  }
  await passStart(world);
  const winners = lastTournament(world).meta.election!.result!.winners.map((winner) => winner.playerId);
  expect(winners).toHaveLength(3);
  const posts = weeklyTexts(world).filter((text) => text.includes('has started'));
  expect(posts).toHaveLength(1);
  const [post] = posts;
  const last = post.split('\n').find((line) => line.includes('Elected into the council'))!;
  for (const winner of winners) expect(last).toContain(`<@${winner}>`);
  for (const map of ['dm_one', 'dm_two', 'ctf_one']) expect(post.replace(/\\/g, '')).toContain(map);
  expect(post.replace(/<@\d+>/g, '')).not.toMatch(/<@|\d{15}/);
  expect(post).toMatch(/\+\d+ more|and \d+ teams? more|\d+ more/);
  expect(post.length).toBeLessThanOrEqual(1900);
});

it('what was decided leaves room in the post about the start, also with 15 maps of the worst names and 9 seats', () => {
  const lines = decidedLines({
    run: { mapPool: Array.from({ length: 15 }, (_, n) => `${n}`.padEnd(80, '_')) },
    election: { result: { candidates: 9, winners: Array.from({ length: 9 }, () => ({ playerId: '9'.repeat(20) })) } },
  } as never);
  expect(lines.join('\n').length).toBeLessThan(1550);
  expect(lines[0].match(/, /g)).toHaveLength(15);
  expect(lines[1].match(/<@\d{20}>/g)).toHaveLength(9);
});
