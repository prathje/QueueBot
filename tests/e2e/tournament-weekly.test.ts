/** The weekly cycle: time poll, lock or skip, the running number, and what a restart or a failure does to it. */
import { ScriptedPlayer, World } from '../emulator';
import { appoint, postWith } from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  GRACE_MS,
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  dmTexts,
  HOUR,
  lastTournament,
  MINUTE,
  playToEnd,
  roster,
  statusMessage,
  storedTournaments,
  TICK_MS,
  weeklyChannel,
} from './tournament_helpers';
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
let players: ScriptedPlayer[];

const begin = async (weekly = {}, tournament?: Parameters<typeof weeklyGamemodes>[1]): Promise<void> => {
  world = await World.start({ gamemodes: weeklyGamemodes(weekly, tournament) });
  players = world.players('ann', 'bob', 'cat', 'dan', 'eve', 'fay');
};
const active = () => storedTournaments(world).filter(({ record }) => record.status === 'active');

afterEach(() => world.dispose());

describe('the poll', () => {
  it('is not there unless the gamemode has a weekly tournament', async () => {
    world = await World.start();
    await world.advance(HOUR);
    expect(world.tournamentData.gamemodes.size).toBe(0);
    expect(weeklyChannel(world).history).toEqual([]);
  });

  it('opens when the weekly is enabled, closes Monday 20:00 and offers the nine times of the weekend', async () => {
    await begin();
    const message = pollMessage(world);
    expect(pollOf(world)).toMatchObject({ closesAt: POLL_CLOSE, decidesAt: POLL_CLOSE, state: 'open' });
    expect(message.select().options.map((option) => option.label)).toEqual([
      'Fri 16 Jan, 19:00 CET',
      'Fri 16 Jan, 20:00 CET',
      'Fri 16 Jan, 21:00 CET',
      'Sat 17 Jan, 19:00 CET',
      'Sat 17 Jan, 20:00 CET',
      'Sat 17 Jan, 21:00 CET',
      'Sun 18 Jan, 19:00 CET',
      'Sun 18 Jan, 20:00 CET',
      'Sun 18 Jan, 21:00 CET',
    ]);
    expect(message.text).toContain(`<t:${POLL_CLOSE / 1000}:F>`);
    expect(message.text).toContain('at least **4 players**');
    expect(world.logs.error).toEqual([]);
  });

  it('takes any number of picks, shows the standings, and lets everybody change or clear their own', async () => {
    await begin();
    const [ann, bob] = players;
    expect((await pick(world, ann, 0, 1, 5)).content).toMatch(/^Your picks:\n<t:.*\n<t:.*\n<t:.*\nYou can change/);
    await pick(world, bob, 1);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(pollMessage(world).text).toContain(`**<t:${FRIDAY_20 / 1000}:F>: 2 players**`);
    expect(pollMessage(world).text).toContain('1 player\n');

    expect((await ann.click(pollMessage(world), 'My picks')).content).toMatch(/Your picks/);
    expect((await ann.click(pollMessage(world), 'Clear my picks')).content).toBe('You have not picked a time.');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(Object.keys(pollOf(world).votes)).toEqual([bob.id]);
    expect(pollMessage(world).embed?.footer?.text).toContain('1 player voted');
  });

  it('is posted again when somebody deletes it, with its votes', async () => {
    await begin();
    await pickAll(world, players, 1);
    world.discord.deleteMessageManually(pollMessage(world));
    await world.advance(5 * MINUTE);
    expect(pollMessage(world).text).toContain('6 players');
  });
});

describe('the lock', () => {
  it('creates the weekly for the time with the most votes, enrols its voters in order and announces it', async () => {
    await begin();
    const [ann, bob, cat, dan, eve, fay] = players;
    await pick(world, fay, 4);
    await pickAll(world, [cat, ann, dan, bob], 1, 4);
    await pick(world, eve, 0);
    await pick(world, fay, 1, 4);
    await passClose(world);

    const { record, meta } = activeTournament(world);
    // Five votes for both times: the earlier one wins.
    expect(record).toMatchObject({ kind: 'weekly', number: 1, name: 'Duel Weekly #1', slug: 'duel-weekly-1' });
    expect(meta.startAt).toBe(FRIDAY_20);
    expect(record.id).toBe(pollOf(world).tournamentId);
    expect(roster(world)).toEqual({ in: ['cat', 'ann', 'dan', 'bob', 'fay'], waiting: [] });
    expect(statusMessage(world).text).toContain('Duel Weekly #1');
    expect(pollMessage(world).text).toContain('**Duel Weekly \\#1** starts');
    expect(pollMessage(world).components).toEqual([]);
    expect(world.channel('duel-lfg').history.filter((m) => m.content.includes('Duel Weekly \\#1'))).toHaveLength(1);
    expect(dmTexts(ann).filter((text) => text.includes('The time you picked won'))).toHaveLength(1);
    expect(dmTexts(eve)).toEqual([]);
    expect(await world.tournamentStore.nextWeeklyNumber('duel', { consume: false })).toBe(2);
    // No second poll while it is on.
    await world.advance(HOUR);
    expect(pollOf(world).state).toBe('decided');
    expect(world.logs.error).toEqual([]);
  });

  it('only opens the registration when voters are not enrolled automatically', async () => {
    await begin({ autoEnrolVoters: false });
    await pickAll(world, players, 1);
    await passClose(world);
    expect(roster(world)).toEqual({ in: [], waiting: [] });
    expect(dmTexts(players[0])).toEqual([]);
  });

  it('is 2v2, and nothing offers a vote on the team size', async () => {
    await begin({}, { settings: {} });
    expect(pollMessage(world).text).toContain('teams of 2');
    await pickAll(world, [...players, ...world.players('gus', 'hal')], 1);
    await passClose(world);
    expect(statusMessage(world).text).toContain('Teams of 2');
    // The council can convert it with a button of its own.
    const said = weeklyChannel(world).history.flatMap((message) => [
      message.text,
      ...message.buttons.map(({ label }) => label),
    ]);
    expect(said.filter((text) => /team size|vote.{0,30}(1v1|2v2|3v3)|size of the teams/i.test(text ?? ''))).toEqual([]);
  });

  it('respects the capacity: later voters wait, and are told so', async () => {
    await begin({}, { teamSize: 1, settings: { base: { maxTeams: 4 } } });
    await pickAll(world, players, 1);
    await passClose(world);
    expect(roster(world)).toEqual({ in: ['ann', 'bob', 'cat', 'dan'], waiting: ['eve', 'fay'] });
    expect(dmTexts(players[4]).join()).toMatch(/waitlist/);
    expect(dmTexts(players[4]).join()).not.toMatch(/you picked won/);
  });

  it('uses its own name, time zone, check-in and minimum', async () => {
    await begin({
      nameTemplate: '{mode} Cup {number}',
      timezone: 'Europe/London',
      checkInMinutes: 45,
      minTeams: 2,
      slots: [{ weekday: 'wednesday', time: '18:00' }],
    });
    expect(pollMessage(world).select().options[0].label).toBe('Wed 14 Jan, 18:00 GMT');
    await pickAll(world, players.slice(0, 2), 0);
    await passClose(world);
    const { record, meta } = activeTournament(world);
    expect(record.name).toBe('Duel Cup 1');
    expect(meta).toMatchObject({ checkinMinutes: 45, timezone: 'Europe/London' });
    expect(record.config.settings?.base?.minTeams).toBe(2);
  });

  it('skips the week when too few picked one time, says so, and opens the next poll', async () => {
    await begin();
    await pickAll(world, players.slice(0, 3), 1);
    const old = pollMessage(world);
    const oldId = pollOf(world).id;
    await passClose(world);
    expect(active()).toEqual([]);
    expect(weeklyTexts(world).filter((text) => text.includes('No Duel weekly this week'))).toHaveLength(1);
    expect(weeklyTexts(world).join()).toContain('4 are needed at one time, the best had 3');
    expect(old.components).toEqual([]);
    expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE + WEEK, votes: {} });
    expect(cycle(world)?.past).toEqual([oldId]);
    expect(await world.tournamentStore.nextWeeklyNumber('duel', { consume: false })).toBe(1);
  });

  it('waits for a manual tournament, keeps the votes, and decides when that is over', async () => {
    await begin();
    await pickAll(world, players, 1, 7);
    await createTournament(world, { name: 'Test Cup' });
    await passClose(world);
    await world.advance(HOUR);
    expect(active().map(({ record }) => record.name)).toEqual(['Test Cup']);
    expect(weeklyTexts(world).filter((text) => text.includes('**Test Cup** is still on'))).toHaveLength(1);
    expect(pollMessage(world).text).toContain('Another tournament is still on');
    expect((await players[0].sendSelect(pollMessage(world), `t:${pollOf(world).id}:pv`, ['2'])).content).toMatch(
      /closed/,
    );

    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'test over' } });
    await world.advance(TICK_MS);
    expect(activeTournament(world).record).toMatchObject({ name: 'Duel Weekly #1', number: 1 });
    expect(activeTournament(world).meta.startAt).toBe(FRIDAY_20);
  });

  it('picks from the times that are left when it had to wait too long, and skips when none is', async () => {
    await begin();
    await pickAll(world, players, 1, 7);
    await createTournament(world, { name: 'Test Cup', start: '2026-01-20 20:00' });
    await world.killBot();
    await advanceTo(world, FRIDAY_20 + HOUR);
    await world.boot();
    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'test over' } });
    await world.advance(TICK_MS);
    expect(activeTournament(world).meta.startAt).toBe(FRIDAY_20 + 48 * HOUR);
    await world.dispose();

    await begin();
    await pickAll(world, players, 1);
    await createTournament(world, { name: 'Test Cup', start: '2026-01-20 20:00' });
    await world.killBot();
    await advanceTo(world, Date.UTC(2026, 0, 18, 20, 0));
    await world.boot();
    expect(weeklyTexts(world).join()).toContain('none of its times was left');
    expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE + WEEK });
  });
});

describe('closing the poll early', () => {
  it('is for an administrator; it is decided ten minutes later', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    await pickAll(world, players, 1);
    await closePoll(world);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(postWith(world, 'closed the weekly poll early').content).toContain(world.admin().mention);
    expect(pollMessage(world).components).toEqual([]);
    expect(active()).toEqual([]);
    await world.advance(11 * MINUTE);
    expect(activeTournament(world).record.name).toBe('Duel Weekly #1');
    expect((await judge.click(postWith(world, 'closed the weekly poll early'), 'Undo')).content).toMatch(
      /cancel the tournament/,
    );
  });

  it('takes that back, by another member, and the votes go on', async () => {
    await begin();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await pickAll(world, players, 1);
    await closePoll(world);
    const post = postWith(world, 'closed the weekly poll early');
    const { customId } = post.button('Undo');
    expect((await deputy.click(post, 'Undo')).content).toMatch(/^Undone/);
    expect((await judge.sendClick(post, customId)).content).toMatch(/undone already/);
    // The council took it back, and cannot close it.
    await world.advance(HOUR);
    expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE, decidesAt: POLL_CLOSE });
    await pick(world, players[0], 2);
    expect(pollConsole(world).button('Log').disabled).toBe(false);
  });

  it('is not for the council: no button, no command, and no forged click of an old console', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    await pickAll(world, players, 1);
    expect(pollConsole(world).buttons.map(({ label }) => label)).not.toContain('Close the poll now');
    expect(pollConsole(world).embed?.description).toContain('/tournament_close_poll');
    const { id } = pollOf(world);
    expect((await judge.sendClick(pollConsole(world), `t:${id}:pc`)).content).toMatch(/Only an administrator/);
    expect((await players[0].sendClick(pollMessage(world), `t:${id}:pc`)).content).toMatch(/Only an administrator/);
    // Not with the panel of an administrator either.
    const panel = await world.admin().slash('tournament_close_poll', { in: councilChannel(world) });
    await judge.sendClick(pollConsole(world), panel.message!.button('Close the poll now').customId);
    expect((await judge.slash('tournament_close_poll', { in: councilChannel(world), force: true })).content).toMatch(
      /administrator/,
    );
    expect(pollOf(world)).toMatchObject({ closesAt: POLL_CLOSE, actions: [] });
  });

  it('a close by a council member that is stored from before still counts, and is undone as ever', async () => {
    await begin();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await pickAll(world, players, 1);
    const now = Date.now();
    const stored = world.tournamentData.gamemodes.get('duel')!;
    const data = JSON.parse(stored.data);
    data.poll.actions = [
      {
        id: 'p1',
        type: 'closed',
        at: now,
        by: judge.id,
        before: { closesAt: data.poll.closesAt, decidesAt: data.poll.decidesAt },
        decidesAt: now + 10 * MINUTE,
      },
    ];
    Object.assign(data.poll, { closesAt: now, decidesAt: now + 10 * MINUTE });
    stored.data = JSON.stringify(data);
    await world.restartBot({ kill: true });
    await world.advance(2 * TICK_MS);
    const post = postWith(world, 'closed the weekly poll early');
    expect(post.content).toContain(judge.mention);
    expect((await deputy.click(post, 'Undo')).content).toMatch(/^Undone/);
    expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE });
  });

  it('cannot take the week away: with too few votes the poll goes on to its regular end', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    await closePoll(world);
    await world.advance(12 * MINUTE);
    expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE });
    expect(postWith(world, 'Too few votes').content).toContain('open again');
    await pickAll(world, players, 1);
    await passClose(world);
    expect(activeTournament(world).record.number).toBe(1);
  });
});

describe('restarts and failures', () => {
  it('keep the poll and its votes, whatever way the bot goes down', async () => {
    await begin();
    await pickAll(world, players.slice(0, 3), 1);
    const { id, messageId } = pollOf(world);
    await world.restartBot({ kill: true });
    await pickAll(world, players.slice(3), 1);
    await world.restartBot();
    expect(pollOf(world)).toMatchObject({ id, messageId });
    expect(Object.keys(pollOf(world).votes)).toHaveLength(6);
    expect(weeklyChannel(world).history).toHaveLength(1);
    expect(councilChannel(world).history).toHaveLength(1);
  });

  it('decide a poll that closed while the bot was down, for a time that is still ahead', async () => {
    await begin();
    await pickAll(world, players, 0, 4);
    await world.killBot();
    await advanceTo(world, FRIDAY_20);
    await world.boot();
    expect(activeTournament(world).meta.startAt).toBe(Date.UTC(2026, 0, 17, 19, 0));
  });

  it.each([
    ['create', 0],
    ['saveGamemodeData', 0],
    ['nextWeeklyNumber', 0],
    ['nextWeeklyNumber', 1],
    ['findActiveByGamemode', 0],
  ] as const)('create one weekly with one number although %s fails (after %d calls)', async (op, after) => {
    await begin();
    await pickAll(world, players, 1);
    await advanceTo(world, POLL_CLOSE - MINUTE);
    const real = world.tournamentStore[op].bind(world.tournamentStore) as (...args: never[]) => Promise<unknown>;
    let calls = 0;
    (world.tournamentStore as unknown as Record<string, unknown>)[op] = async (...args: never[]) => {
      if (calls++ === after) throw new Error('the storage is away');
      return real(...args);
    };
    await world.advance(5 * MINUTE);
    expect(storedTournaments(world).map(({ record }) => record.name)).toEqual(['Duel Weekly #1']);
    expect(roster(world).in).toHaveLength(6);
    // The next one is #2, also when the number could not be counted.
    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'next' } });
    await world.advance(TICK_MS);
    await pickAll(world, players, 1);
    await passClose(world);
    expect(storedTournaments(world).map(({ record }) => record.number)).toEqual([1, 2]);
  });

  it('do not create it again when the bot dies right after the creation', async () => {
    await begin();
    await pickAll(world, players, 1);
    await advanceTo(world, POLL_CLOSE - MINUTE);
    // The tournament is stored, and nothing after it.
    const create = world.tournamentStore.create.bind(world.tournamentStore);
    world.tournamentStore.create = async (input) => {
      await create(input);
      return new Promise(() => undefined);
    };
    await world.advance(2 * MINUTE);
    expect(pollOf(world).state).toBe('open');
    await world.restartBot({ kill: true });
    await world.advance(MINUTE);
    expect(storedTournaments(world)).toHaveLength(1);
    expect(pollOf(world)).toMatchObject({ state: 'decided', outcome: { startAt: FRIDAY_20, voters: 6 } });
    await world.advance(MINUTE);
    expect(dmTexts(players[0]).filter((text) => text.includes('you picked won'))).toHaveLength(1);
  });

  it('close the poll when the weekly is switched off', async () => {
    await begin();
    const message = pollMessage(world);
    await world.killBot();
    (world as unknown as { gamemodes: unknown }).gamemodes = weeklyGamemodes({ enabled: false });
    await world.boot();
    expect(message.text).toContain('switched off');
    expect(message.components).toEqual([]);
  });
});

it('goes from the final straight to the next poll', async () => {
  await begin();
  await pickAll(world, players.slice(0, 4), 1);
  await passClose(world);
  await advanceTo(world, FRIDAY_20 - 10 * MINUTE);
  await checkIn(world, players.slice(0, 4));
  await advanceTo(world, FRIDAY_20 + GRACE_MS + MINUTE);
  await playToEnd(world);
  expect(lastTournament(world).record.status).toBe('completed');
  await world.advance(TICK_MS);
  expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE + WEEK });
  expect(pollMessage(world).select().options).toHaveLength(9);
});
