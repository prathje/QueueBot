/** Players who are not in the council try to break or bend the weekly cycle; and four weeks in a row. */
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import {
  GRACE_MS,
  activeTournament,
  checkIn,
  createTournament,
  HOUR,
  lastTournament,
  MINUTE,
  playMatch,
  playToEnd,
  liveMatches,
  roster,
  storedTournaments,
  TICK_MS,
  weeklyChannel,
  councilChannel,
} from './tournament_helpers';
import { appoint } from './council_helpers';
import {
  advanceTo,
  cycle,
  FRIDAY_20,
  passClose,
  pick,
  pickAll,
  POLL_CLOSE,
  pollConsole,
  pollMessage,
  pollOf,
  WEEK,
  weeklyGamemodes,
  weeklyTexts,
  closePoll,
} from './weekly_helpers';

let world: World;
const begin = async (weekly = {}): Promise<void> => {
  world = await World.start({ gamemodes: weeklyGamemodes(weekly) });
};
const names = (): string[] => storedTournaments(world).map((stored) => stored.record.name);
const SATURDAY_20 = FRIDAY_20 + 24 * HOUR;
/** The menu of the poll offers its times by their place. */
const [FRI, SAT] = [1, 4];
const HONEST = ['ann', 'bob', 'cat', 'dan'];
const FAKES = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];

afterEach(() => world.dispose());

describe('the poll under attack', () => {
  it('votes for every time that are taken back just before the close leave the week to the others', async () => {
    await begin();
    const honest = world.players(...HONEST);
    const fakes = world.players(...FAKES);
    await pickAll(world, fakes, ...pollOf(world).slots.keys());
    await pickAll(world, honest, SAT);
    await advanceTo(world, POLL_CLOSE - 1000);
    for (const fake of fakes) await fake.select(pollMessage(world), []);
    await passClose(world);
    expect(activeTournament(world).meta.startAt).toBe(SATURDAY_20);
    expect(roster(world).in).toEqual(HONEST);
  });

  it('votes that go when their players leave the server cannot force a time or an empty tournament', async () => {
    await begin();
    const fakes = world.players(...FAKES);
    await pickAll(world, fakes, FRI);
    await pickAll(world, world.players(...HONEST), SAT);
    for (const fake of fakes) fake.leaveGuild();
    await passClose(world);
    expect(activeTournament(world).meta.startAt).toBe(SATURDAY_20);
  });

  it('one account is one vote, however often it votes, clears, or sends the same time twice', async () => {
    await begin();
    const [mallory] = world.players('mallory');
    const message = pollMessage(world);
    const { id } = pollOf(world);
    for (let n = 0; n < 5; n++) {
      await pick(world, mallory, FRI);
      await mallory.select(message, []);
    }
    await mallory.sendSelect(message, `t:${id}:pv`, [String(FRI), String(FRI)]);
    await passClose(world);
    expect(storedTournaments(world)).toEqual([]);
  });

  it('made-up times and buttons change nothing', async () => {
    await begin();
    const [mallory] = world.players('mallory');
    const message = pollMessage(world);
    const { id } = pollOf(world);
    const votes = JSON.stringify(pollOf(world).votes);
    for (const values of [['9'], ['-1'], ['0.5'], ['NaN'], [''], ['__proto__'], [String(FRIDAY_20 + 1)], ['1e99']]) {
      expect((await mallory.sendSelect(message, `t:${id}:pv`, values)).content).not.toMatch(/^✅|Your picks/);
    }
    for (const action of ['pc', 'pu', 'pu:p1', 'enrol', 'tm', 'c_cancel']) {
      expect((await mallory.sendClick(message, `t:${id}:${action}`)).content).not.toMatch(/^✅|Your picks/);
    }
    expect(JSON.stringify(pollOf(world).votes)).toBe(votes);
    expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE, actions: [] });
  });

  it('the real undo of an early close is not for players', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    const [mallory] = world.players('mallory');
    await closePoll(world);
    const answer = await mallory.sendClick(pollMessage(world), `t:${pollOf(world).id}:pu:p1`);
    expect(answer.content).toMatch(/council/i);
    expect(pollOf(world).actions).toMatchObject([{ id: 'p1' }]);
    expect(pollOf(world).actions[0].undoneBy).toBeUndefined();
  });

  it("last week's poll cannot be voted in, closed, or used for this week's", async () => {
    await begin();
    const old = pollMessage(world);
    const oldId = pollOf(world).id;
    await passClose(world);
    expect(pollOf(world).id).not.toBe(oldId);
    const [mallory] = world.players('mallory');
    const judge = appoint(world, 'judge');
    const answers: InteractionResult[] = [
      await mallory.sendSelect(old, `t:${oldId}:pv`, ['0']),
      await judge.sendClick(old, `t:${oldId}:pc`),
      await judge.sendClick(old, `t:${oldId}:pu:p1`),
    ];
    for (const answer of answers) expect(answer.content).not.toMatch(/^✅|Your picks/);
    expect(pollOf(world)).toMatchObject({ votes: {}, actions: [], state: 'open' });
  });

  it('votes in the moment of the close count or do not, but nothing breaks', async () => {
    await begin();
    const players = world.players(...HONEST, ...FAKES);
    await pickAll(world, players.slice(0, 4), FRI);
    await advanceTo(world, POLL_CLOSE - 50);
    const message = pollMessage(world);
    const { id } = pollOf(world);
    await Promise.all([
      world.advance(TICK_MS * 2),
      ...players.slice(4).map((player) => player.sendSelect(message, `t:${id}:pv`, [String(SAT)])),
    ]);
    await world.advance(2 * MINUTE);
    expect(names()).toEqual(['Duel Weekly #1']);
    expect((await players[0].sendSelect(message, `t:${id}:pv`, [String(SAT)])).content).not.toMatch(/^✅|Your picks/);
  });

  it('clicks while the bot restarts are answered and lose nothing', async () => {
    await begin();
    const players = world.players(...HONEST);
    const message = pollMessage(world);
    const { id } = pollOf(world);
    await pick(world, players[0], FRI);
    const restart = world.restartBot({ kill: true });
    const during = await players[1].sendSelect(message, `t:${id}:pv`, [String(FRI)]).catch(() => null);
    await restart;
    await pickAll(world, players.slice(2), FRI);
    expect(Object.keys(pollOf(world).votes)).toEqual(expect.arrayContaining([players[0].id, players[2].id]));
    // Whatever the click in between was told is what is stored.
    expect(players[1].id in pollOf(world).votes).toBe(during !== null && /^✅|Your picks/.test(during.content));
  });
});

it('a click while the bot is starting up is answered or refused, and never half stored', async () => {
  await begin();
  const players = world.players(...HONEST);
  const message = pollMessage(world);
  const { id } = pollOf(world);
  await pick(world, players[0], FRI);
  await world.killBot();
  const booting = world.boot();
  const answers: Array<InteractionResult | null> = [];
  for (const player of players.slice(1)) {
    answers.push(await player.sendSelect(message, `t:${id}:pv`, [String(FRI)]).catch(() => null));
  }
  await booting;
  const { votes } = pollOf(world);
  expect(players[0].id in votes).toBe(true);
  players.slice(1).forEach((player, n) => {
    expect(player.id in votes).toBe(/Your picks/.test(answers[n]?.content ?? ''));
  });
  await pickAll(world, players, FRI);
  await passClose(world);
  expect(names()).toEqual(['Duel Weekly #1']);
});

describe('the number and the one tournament at a time', () => {
  it('a cancelled weekly keeps its number, the next one gets the next', async () => {
    await begin();
    const players = world.players(...HONEST);
    await pickAll(world, players, FRI);
    await passClose(world);
    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'x' } });
    await world.advance(10 * MINUTE);
    await pickAll(world, players, 0);
    await passClose(world);
    expect(names()).toEqual(['Duel Weekly #1', 'Duel Weekly #2']);
  });

  it('manual tournaments, skipped weeks and closing twice use up none', async () => {
    await begin();
    const players = world.players(...HONEST);
    await passClose(world); // nobody voted
    await createTournament(world, { name: 'Test Cup', team_size: 1, start: '2026-01-14 19:30' });
    await pickAll(world, players, 0);
    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'x' } });
    const panel = await world.admin().slash('tournament_close_poll', { in: councilChannel(world) });
    const { customId } = panel.message!.button('Close the poll now');
    await Promise.all([1, 2, 3].map(() => world.admin().sendClick(panel.message!, customId)));
    expect(pollOf(world).actions).toHaveLength(1);
    await world.advance(HOUR);
    expect(names()).toEqual(['Test Cup', 'Duel Weekly #1']);
  });

  it('a manual tournament created in the moment of the close: one of the two waits', async () => {
    await begin();
    await pickAll(world, world.players(...HONEST), FRI);
    await advanceTo(world, POLL_CLOSE - 10);
    await Promise.all([
      world.advance(TICK_MS),
      world
        .admin()
        .slash('tournament_create', {
          in: weeklyChannel(world),
          options: { gamemode: 'duel', name: 'Test Cup', start: '2026-01-14 19:30', team_size: 1 },
        })
        .catch(() => null),
    ]);
    await world.advance(5 * MINUTE);
    const active = storedTournaments(world).filter((stored) => stored.record.status === 'active');
    expect(active).toHaveLength(1);
  });

  it('voters who are signed up and never come only cost their own week', async () => {
    await begin();
    const honest = world.players(...HONEST);
    await pickAll(world, world.players(...FAKES), FRI);
    await pickAll(world, honest, SAT);
    await passClose(world);
    // The time of the fakes won, so the honest voters are not signed up: they were not there for it.
    for (const player of honest) expect(activeTournament(world).meta.enrolments[player.id]).toBeUndefined();
    await advanceTo(world, FRIDAY_20 + GRACE_MS + 2 * MINUTE);
    expect(lastTournament(world).meta.phase).toBe('cancelled');
    await world.advance(10 * MINUTE);
    expect(pollOf(world)).toMatchObject({ state: 'open', votes: {} });
  });
});

// Four weeks of fake time with real matches: 8 s of work on an idle machine, spread evenly. Room for a busy one.
it('four weeks in a row: played, skipped, played over a restart in the poll, played over a restart in a match', async () => {
  await begin();
  const players: ScriptedPlayer[] = world.players(...HONEST, 'eve', 'fay');
  const playWeek = async (restart: 'poll' | 'match' | null): Promise<void> => {
    const [, slot] = pollOf(world).slots;
    await pickAll(world, players.slice(0, 3), 1);
    if (restart === 'poll') await world.restartBot({ kill: true });
    await pickAll(world, players.slice(3), 1);
    await passClose(world);
    const { startAt } = activeTournament(world).meta;
    expect(startAt).toBe(slot);
    await advanceTo(world, startAt - 10 * MINUTE);
    await checkIn(world, players);
    await advanceTo(world, startAt + GRACE_MS + TICK_MS + 2000);
    expect(activeTournament(world).meta.phase).toBe('running');
    if (restart === 'match') {
      await playMatch(world, liveMatches(world)[0], 'red');
      await world.restartBot({ kill: true });
      await world.advance(TICK_MS);
    }
    await playToEnd(world);
    await world.advance(10 * MINUTE);
  };

  await playWeek(null);
  expect(pollOf(world).closesAt).toBe(POLL_CLOSE + WEEK);
  await pick(world, players[0], 0);
  await passClose(world);
  expect(weeklyTexts(world).filter((text) => /No .* weekly this week/.test(text))).toHaveLength(1);
  await playWeek('poll');
  await playWeek('match');

  expect(names()).toEqual(['Duel Weekly #1', 'Duel Weekly #2', 'Duel Weekly #3']);
  expect(storedTournaments(world).map((stored) => stored.record.status)).toEqual(Array(3).fill('completed'));
  const starts = storedTournaments(world).map((stored) => stored.meta.startAt);
  expect(starts).toEqual([FRIDAY_20, FRIDAY_20 + 2 * WEEK, FRIDAY_20 + 3 * WEEK]);
  expect(cycle(world)?.past.length).toBeGreaterThanOrEqual(3);
  expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE + 4 * WEEK });
  expect(world.logs.error).toEqual([]);
}, 90_000);
