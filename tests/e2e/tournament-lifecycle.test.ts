/**
 * Tournaments over time: the tick that opens check-in and closes it at the start, restarts of the bot in every phase, and
 * cancelling. Nothing here depends on a timer having survived: the deadlines are stored, the tick compares them
 * with the clock.
 */
import { EmulatedTextChannel, ScriptedPlayer, World } from '../emulator';
import { MESSAGE_UPDATE_MS, staleClick } from './helpers';
import {
  GRACE_MS,
  activeTournament,
  CHECKIN_AT,
  createTournament,
  dmTexts,
  enrol,
  HOUR,
  IDLE_TICK_MS,
  MINUTE,
  NOW,
  roster,
  service,
  statusFieldNames,
  statusFields,
  statusMessage,
  storedTournaments,
  TICK_MS,
  TWO_GAMEMODES,
  weeklyChannel,
  withdraw,
} from './tournament_helpers';

/** Today at 15:00 Berlin time: two hours after the worlds start. Check-in opens half an hour before. */
const SOON_TEXT = '2026-01-10 15:00';
const SOON_AT = NOW + 2 * HOUR;
const SOON_CHECKIN_AT = SOON_AT - 15 * MINUTE;
/** Check-in closes and the teams are drawn. */
const SOON_DRAW = SOON_AT + GRACE_MS;

const seconds = (at: number): number => Math.floor(at / 1000);

/** Everything a restart must neither lose nor double. */
function snapshot(world: World) {
  return {
    channels: world.channels().map((channel) => `${channel.id} ${channel.name}`),
    messages: world
      .channels()
      .filter((channel): channel is EmulatedTextChannel => channel instanceof EmulatedTextChannel)
      .map((channel) => `${channel.name}: ${channel.history.map((message) => message.id).join(',')}`),
    tournaments: storedTournaments(world).map(({ record, meta }) => ({
      id: record.id,
      status: record.status,
      cachedPhase: record.phase,
      phase: meta.phase,
      statusMessageId: meta.statusMessageId,
      announcements: meta.announcements,
      enrolments: meta.enrolments,
      nextSeq: meta.nextSeq,
      startAt: meta.startAt,
      checkinOpensAt: meta.checkinOpensAt,
      channels: meta.channels,
    })),
  };
}

const cancelPosts = (channel: EmulatedTextChannel): string[] =>
  channel.history.map((message) => message.content).filter((content) => content.includes('cancelled'));

/** Moves the clock to a point in time (the bot ticks on the way if it runs). */
async function advanceTo(world: World, at: number): Promise<void> {
  await world.advance(at - Date.now());
}

/** Everyone clicks Check in on the status message (check-in has to be open). */
async function checkIn(world: World, players: ScriptedPlayer[]): Promise<void> {
  for (const player of players) {
    expect((await player.click(statusMessage(world), 'Check in')).content).toContain('You are checked in');
  }
}

/** What the system says when it cancels Test Cup at the start (teams of one). */
const tooFew = (teams: string): string => `Only ${teams} checked in; at least 4 teams of 1 are needed.`;
/** The same as it is posted: names and reasons get a zero-width space after every dot, so nothing becomes a link. */
const tooFewPosted = (teams: string): string => `${tooFew(teams)}\u200b`;

const OVER = '**Test Cup** is over (cancelled); this button no longer does anything.';

describe('the tick', () => {
  let world: World;
  let players: ScriptedPlayer[];

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
    await createTournament(world, { name: 'Test Cup', team_size: 1, start: SOON_TEXT });
    players = world.players('alice', 'bob', 'carol', 'dave', 'erin');
  });

  afterEach(() => world.dispose());

  it('leaves the tournament in registration until check-in is due', async () => {
    await advanceTo(world, SOON_CHECKIN_AT - 1000);

    expect(activeTournament(world)).toMatchObject({
      record: { phase: 'registration' },
      meta: { phase: 'registration' },
    });
    expect(weeklyChannel(world).history).toHaveLength(1);
    expect(world.channel('duel-lfg').history).toHaveLength(1);
    expect(world.logs.error).toEqual([]);
  });

  it('opens check-in at the stored time, within one tick', async () => {
    await advanceTo(world, SOON_CHECKIN_AT - 1000);
    await world.advance(1000 + TICK_MS);

    const { record, meta } = activeTournament(world);
    expect(meta.phase).toBe('checkin');
    // The store's cached phase (what lists read) follows.
    expect(record).toMatchObject({ status: 'active', phase: 'checkin' });
    expect(world.logs.error).toEqual([]);
  });

  it('says so once in the weekly channel and once in the LFG channel, without pinging', async () => {
    await enrol(world, players.slice(0, 4));
    await advanceTo(world, SOON_CHECKIN_AT + TICK_MS);

    const weekly = weeklyChannel(world).history;
    const lfg = world.channel('duel-lfg').history;
    expect(weekly).toHaveLength(2);
    expect(weekly[0]).toBe(statusMessage(world));
    expect(weekly[1].content).toBe(
      `🟡 **Check-in is open for Test Cup.** It starts <t:${seconds(SOON_AT)}:R> (<t:${seconds(SOON_AT)}:t>). ` +
        `Check-in closes <t:${seconds(SOON_DRAW)}:t>: then the teams are drawn and the first matches start.\n` +
        '**Press Check in on the message above to play**: who has not checked in when check-in closes is out. ' +
        'You can still sign up; late sign-ups go to the end of the list.',
    );
    expect(lfg).toHaveLength(2);
    expect(lfg[1].content).toBe(
      `🟡 **Check-in is open for Test Cup.** It starts <t:${seconds(SOON_AT)}:R> (<t:${seconds(SOON_AT)}:t>). ` +
        `Check-in closes <t:${seconds(SOON_DRAW)}:t>: then the teams are drawn and the first matches start.\n` +
        `**Check in** in <#${weeklyChannel(world).id}> to play: who has not checked in when check-in closes is out. ` +
        'You can still sign up there; late sign-ups go to the end of the list.',
    );
    expect(lfg[1].content).not.toContain('<@&');
    expect(activeTournament(world).meta.announcements).toEqual({
      created: { lfgMessageId: lfg[0].id },
      checkin: { weeklyMessageId: weekly[1].id, lfgMessageId: lfg[1].id },
    });

    // The ticks that follow post nothing more.
    await world.advance(20 * TICK_MS);
    expect(weeklyChannel(world).history).toHaveLength(2);
    expect(world.channel('duel-lfg').history).toHaveLength(2);
  });

  it('shows the phase in the status message, which stays the same message', async () => {
    const before = statusMessage(world);
    await advanceTo(world, SOON_CHECKIN_AT + TICK_MS + MESSAGE_UPDATE_MS);

    const message = statusMessage(world);
    expect(message).toBe(before);
    expect(message.embed?.description).toBe(
      [
        '**Rated**',
        `**Start:** <t:${seconds(SOON_AT)}:F> (<t:${seconds(SOON_AT)}:R>)`,
        `**Check-in closes:** <t:${seconds(SOON_DRAW)}:F> (<t:${seconds(SOON_DRAW)}:R>)`,
        `**First matches:** <t:${seconds(SOON_DRAW)}:t>, when the teams are drawn`,
        '**Phase:** 🟡 Check-in is open',
        '**Checked in:** 0 of 0 — 0 teams if it started now (**at least 4 are needed**)',
      ].join('\n'),
    );
    expect(message.embed?.footer?.text).toBe(
      'Check in to play: who has not checked in when check-in closes is out. Late sign-ups go to the end of the list.',
    );
    expect(message.buttons.map((button) => [button.label, button.disabled])).toEqual([
      ['Enrol', false],
      ['Withdraw', false],
      ['Check in', false],
      ['Undo check-in', false],
      ['🔄 Refresh', false],
      ['🗺️ Maps', false],
      ['🗳️ Council', false],
    ]);
  });

  it('counts on the status message who has checked in, and says when that is enough', async () => {
    const line = (): string | undefined => statusMessage(world).embed?.description?.split('\n').at(-1);
    await enrol(world, players);
    await advanceTo(world, SOON_CHECKIN_AT + TICK_MS);

    await checkIn(world, players.slice(0, 1));
    await world.advance(MESSAGE_UPDATE_MS);
    expect(line()).toBe('**Checked in:** 1 of 5 — 1 team if it started now (**at least 4 are needed**)');

    await checkIn(world, players.slice(1, 4));
    await world.advance(MESSAGE_UPDATE_MS);
    expect(line()).toBe('**Checked in:** 4 of 5 — 4 teams if it started now');
  });

  it('tells everybody who is signed up by DM that check-in is open, once, also across a restart', async () => {
    const [alice, bob, carol, dave] = players;
    await enrol(world, [alice, bob, carol]);
    await withdraw(world, carol);
    await advanceTo(world, SOON_CHECKIN_AT + TICK_MS);
    await world.restartBot({ kill: true });
    await world.advance(5 * TICK_MS);

    const at = seconds(SOON_AT);
    for (const player of [alice, bob]) {
      expect(dmTexts(player).filter((text) => text.includes('Check-in is open'))).toEqual([
        `🟡 Check-in is open for **Test Cup** (start <t:${at}:F> (<t:${at}:R>)). Press **Check in** in ` +
          `<#${weeklyChannel(world).id}> to confirm that you are there: who has not checked in when check-in closes at ` +
          `<t:${seconds(SOON_DRAW)}:t> is out.`,
      ]);
    }
    expect(dmTexts(carol).join('\n')).not.toContain('Check-in is open');
    expect(dmTexts(dave)).toEqual([]);
  });

  it('does not cancel when there are too few players at check-in, but says it clearly', async () => {
    await enrol(world, players.slice(0, 2));
    await advanceTo(world, SOON_CHECKIN_AT + TICK_MS + MESSAGE_UPDATE_MS);

    expect(activeTournament(world)).toMatchObject({ record: { status: 'active' }, meta: { phase: 'checkin' } });
    const warning = '⚠️ Only 2 teams so far: **2 more players needed**, or it cannot run (at least 4 teams of 1).';
    expect(weeklyChannel(world).history[1].content.split('\n')[1]).toBe(warning);
    expect(world.channel('duel-lfg').history[1].content.split('\n')[1]).toBe(warning);
    expect(statusFields(statusMessage(world))['To run']).toBe(
      '⚠️ **2 more players needed to run** (at least 4 teams of 1).\n1 more player unlocks another team.',
    );
  });

  it('lets players sign up late during check-in, at the end of the list, and withdraw', async () => {
    await enrol(world, players.slice(0, 3));
    await advanceTo(world, SOON_CHECKIN_AT + TICK_MS);

    const late = await players[3].click(statusMessage(world), 'Enrol');
    const gone = await withdraw(world, players[0]);

    expect(late.content).toBe('✅ You are enrolled in **Test Cup**.');
    expect(gone.content).toContain('You have withdrawn from **Test Cup**');
    expect(roster(world)).toEqual({ in: ['bob', 'carol', 'dave'], waiting: [] });
    expect(activeTournament(world).meta.enrolments[players[3].id]).toMatchObject({ seq: 3, signedUpAt: Date.now() });
  });

  it('closes the sign-up at the start time: the tournament runs with other buttons and an old click is refused', async () => {
    await enrol(world, players.slice(0, 3));
    const message = statusMessage(world);
    const enrolId = message.button('Enrol').customId;
    const withdrawId = message.button('Withdraw').customId;
    await advanceTo(world, SOON_DRAW - 1000);
    expect((await players[3].click(message, 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
    await checkIn(world, players.slice(0, 4));

    await world.advance(1000 + TICK_MS + MESSAGE_UPDATE_MS);

    expect(activeTournament(world)).toMatchObject({ record: { phase: 'running' }, meta: { phase: 'running' } });
    expect(statusMessage(world)).toBe(message);
    expect(message.buttons.map((button) => [button.label, button.disabled])).toEqual([
      ['My match', false],
      ['Withdraw', false],
      ['🔄 Refresh', false],
    ]);
    // Clicks that were on their way, or crafted ones:
    const before = JSON.stringify(activeTournament(world));
    const tooLate = await staleClick(world, players[4], message, enrolId);
    const leaving = await staleClick(world, players[0], message, withdrawId);
    expect(tooLate.content).toBe('**Test Cup** is running: the sign-up is closed.');
    expect(leaving.content).toBe(tooLate.content);
    expect(JSON.stringify(activeTournament(world))).toBe(before);
    expect(roster(world).in).toEqual(['alice', 'bob', 'carol', 'dave']);
    expect(world.logs.error).toEqual([]);
  });

  it('cancels at the start time when too few have checked in, and tells the channels and the players, once', async () => {
    const [alice, , , dave, erin] = players;
    await enrol(world, players.slice(0, 4));
    const message = statusMessage(world);
    const enrolId = message.button('Enrol').customId;
    await advanceTo(world, SOON_CHECKIN_AT + TICK_MS + MESSAGE_UPDATE_MS);
    // Four are signed up, which would do; three of them are there.
    await checkIn(world, players.slice(0, 3));

    await advanceTo(world, SOON_DRAW + 5 * TICK_MS);

    const [{ record, meta }] = storedTournaments(world);
    expect(record).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(meta.cancellation).toMatchObject({ by: 'system', reason: tooFew('3 teams') });
    const post = `🚫 **Test Cup has been cancelled.** Reason: ${tooFewPosted('3 teams')}`;
    expect(cancelPosts(weeklyChannel(world))).toEqual([post]);
    expect(cancelPosts(world.channel('duel-lfg'))).toEqual([post]);
    // Also the player who had not checked in.
    for (const player of [alice, dave]) {
      expect(dmTexts(player).filter((text) => text.includes('cancelled'))).toEqual([
        `🚫 **Test Cup**, which you signed up for, has been cancelled. Reason: ${tooFewPosted('3 teams')}`,
      ]);
    }
    expect(message.buttons).toEqual([]);
    expect((await staleClick(world, erin, message, enrolId)).content).toBe(OVER);
    expect(world.logs.error).toEqual([]);
  });

  it('closes the sign-up by the stored start time, not by the tick: a click in the very second is refused', async () => {
    // The ticks count from the start of the bot: ten seconds later than the full half minute, so that the first
    // tick after the start time comes ten seconds after it.
    await world.advance(10_000);
    await world.restartBot({ kill: true });
    const message = statusMessage(world);
    await enrol(world, [players[1]]);
    await advanceTo(world, SOON_DRAW - 1);
    await world.advance(1);
    expect(Date.now()).toBe(SOON_DRAW);

    const joining = await players[0].click(message, 'Enrol');
    const leaving = await players[1].click(message, 'Withdraw');

    // No tick yet: only the clock says that it is over.
    expect(activeTournament(world).meta.phase).toBe('checkin');
    expect(joining.content).toBe(
      '**Test Cup** is starting: the sign-up is closed. Tell the council if you have to drop out.',
    );
    expect(leaving.content).toBe(joining.content);
    expect(roster(world)).toEqual({ in: ['bob'], waiting: [] });

    // The tick then finds that nobody has checked in.
    await world.advance(TICK_MS);
    expect(storedTournaments(world)[0]).toMatchObject({
      record: { status: 'cancelled' },
      meta: { cancellation: { by: 'system', reason: tooFew('0 teams') } },
    });
  });

  it('handles each gamemode on its own', async () => {
    await createTournament(world, { name: 'Later Cup', start: '2026-01-10 18:00' }, 'solo');

    await advanceTo(world, SOON_CHECKIN_AT + TICK_MS);

    expect(activeTournament(world, 'duel').meta.phase).toBe('checkin');
    expect(activeTournament(world, 'solo').meta.phase).toBe('registration');
    expect(weeklyChannel(world, 'solo').history).toHaveLength(1);
  });

  it('keeps going when the store fails during a tick: the next one does the work', async () => {
    await advanceTo(world, SOON_CHECKIN_AT - TICK_MS);
    world.tournamentStore.failNext('updateMeta');

    await world.advance(2 * TICK_MS);
    expect(world.logs.error.join('\n')).toContain('Tournament tick failed for gamemode duel');

    await world.advance(TICK_MS);
    expect(activeTournament(world).meta.phase).toBe('checkin');
    expect(weeklyChannel(world).history).toHaveLength(2);
    expect(world.channel('duel-lfg').history).toHaveLength(2);
  });

  it('tells the administrators when a tick fails', async () => {
    world.tournamentStore.failNext('findActiveByGamemode');

    await world.advance(TICK_MS);

    expect(world.channel('queuebot-alerts').history.map((message) => message.content)).toEqual([
      expect.stringContaining('TOURNAMENT TICK FAILED: gamemode duel'),
    ]);
  });

  it('does not run two ticks at once when the store is slow', async () => {
    const gate = world.tournamentStore.pause('findActiveByGamemode');

    await world.advance(5 * TICK_MS);
    const waiting = world.tournamentStore.ops.filter((op) => op === 'findActiveByGamemode').length;
    gate.release();
    await world.settle();

    // The five ticks that came while the first one hung did not pile up behind it.
    expect(
      world.tournamentStore.ops.filter((op) => op === 'findActiveByGamemode').length - waiting,
    ).toBeLessThanOrEqual(2);
    expect(world.logs.error).toEqual([]);
  });
});

describe('the tick without a tournament', () => {
  let world: World;
  const reads = (): number => world.tournamentStore.ops.filter((op) => op === 'findActiveByGamemode').length;

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none' });
  });

  afterEach(() => world.dispose());

  it('runs every five minutes only: thirty idle days cost a few thousand ticks, not a tick every 30 seconds', async () => {
    const before = reads();

    await world.advance(30 * 24 * HOUR);

    const ticks = reads() - before;
    expect(ticks).toBeGreaterThanOrEqual((30 * 24 * HOUR) / IDLE_TICK_MS - 1);
    expect(ticks).toBeLessThanOrEqual((30 * 24 * HOUR) / IDLE_TICK_MS + 1);
    expect(world.logs.error).toEqual([]);
  });

  it('is back on 30 seconds as soon as a tournament is created, and slow again once it is over', async () => {
    await world.advance(IDLE_TICK_MS - 10_000);
    await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
    const created = reads();

    await world.advance(4 * TICK_MS);
    expect(reads() - created).toBe(4);

    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'test' } });
    const cancelled = reads();
    await world.advance(IDLE_TICK_MS + TICK_MS);
    // One short tick that finds nothing, then the long interval.
    expect(reads() - cancelled).toBeLessThanOrEqual(2);
  });

  it('picks a tournament up that a restarted bot finds in the store, on the short interval', async () => {
    await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
    await world.restartBot({ kill: true });
    const booted = reads();

    await world.advance(3 * TICK_MS);

    expect(reads() - booted).toBe(3);
  });

  it('goes slow while registration is open for days and nothing happens, and is back for a change and for check-in', async () => {
    await createTournament(world, { name: 'Test Cup' }); // in a week
    await world.advance(HOUR);
    const quiet = reads();
    await world.advance(24 * HOUR);
    expect(reads() - quiet).toBeGreaterThanOrEqual((24 * HOUR) / IDLE_TICK_MS - 1);
    expect(reads() - quiet).toBeLessThanOrEqual((24 * HOUR) / IDLE_TICK_MS + 1);

    await enrol(world, [world.player('ann')]);
    const changed = reads();
    await world.advance(4 * TICK_MS);
    expect(reads() - changed).toBeGreaterThanOrEqual(3);

    await advanceTo(world, CHECKIN_AT - 1000);
    expect(activeTournament(world).meta.phase).toBe('registration');
    await world.advance(TICK_MS + 1000);
    expect(activeTournament(world).meta.phase).toBe('checkin');
  });

  it('keeps the short interval while the store fails: whether there is a tournament is not known then', async () => {
    world.tournamentStore.failNext('findActiveByGamemode');
    await world.advance(IDLE_TICK_MS);
    const failed = reads();

    await world.advance(TICK_MS);

    expect(reads() - failed).toBe(1);
  });
});

describe('restart', () => {
  let world: World;

  afterEach(() => world.dispose());

  describe.each([
    ['a graceful restart', false],
    ['a crash', true],
  ])('%s', (_name, kill) => {
    beforeEach(async () => {
      world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
    });

    it('without a tournament: nothing is created or posted', async () => {
      const before = snapshot(world);

      await world.restartBot({ kill });
      await world.advance(MESSAGE_UPDATE_MS);

      expect(snapshot(world)).toEqual(before);
      expect(world.logs.error).toEqual([]);
    });

    it('during registration: tournament, sign-ups, deadlines and messages are as before', async () => {
      await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
      const players = world.players('alice', 'bob', 'carol');
      await enrol(world, players);
      await withdraw(world, players[1]);
      await world.advance(MESSAGE_UPDATE_MS);
      const before = snapshot(world);
      const message = statusMessage(world);
      const shown = message.text;

      await world.restartBot({ kill });
      await world.advance(MESSAGE_UPDATE_MS);

      expect(snapshot(world)).toEqual(before);
      expect(statusMessage(world)).toBe(message);
      expect(message.text).toBe(shown);
      expect(roster(world)).toEqual({ in: ['alice', 'carol'], waiting: [] });
      expect(service(world).getActive()?.record.id).toBe(before.tournaments[0].id);
      expect(world.logs.error).toEqual([]);
    });

    it('during registration: the buttons of the old message work with the new bot', async () => {
      await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
      const [alice, bob] = world.players('alice', 'bob');
      await enrol(world, [alice]);
      const message = statusMessage(world);

      await world.restartBot({ kill });

      expect((await bob.click(message, 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
      expect((await alice.click(message, 'Withdraw')).content).toContain('You have withdrawn');
      await world.advance(MESSAGE_UPDATE_MS);
      expect(roster(world)).toEqual({ in: [], waiting: ['bob'] });
      expect(statusFieldNames(message)).toContain('Waitlist (1)');
      expect(weeklyChannel(world).history).toEqual([message]);
    });

    it('during check-in: phase, announcements and sign-ups are as before, nothing is announced twice', async () => {
      await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
      await enrol(world, world.players('alice', 'bob', 'carol'));
      await advanceTo(world, SOON_CHECKIN_AT + TICK_MS + MESSAGE_UPDATE_MS);
      const before = snapshot(world);
      expect(before.tournaments[0]).toMatchObject({ phase: 'checkin', cachedPhase: 'checkin' });

      await world.restartBot({ kill });
      await world.advance(5 * TICK_MS);

      expect(snapshot(world)).toEqual(before);
      expect(weeklyChannel(world).history).toHaveLength(2);
      expect(world.channel('duel-lfg').history).toHaveLength(2);
      expect(world.logs.error).toEqual([]);
    });

    it('after the start time, too few checked in: it stays cancelled, the sign-up stays closed', async () => {
      await createTournament(world, { name: 'Test Cup', team_size: 1, start: SOON_TEXT });
      const [alice, bob] = world.players('alice', 'bob');
      await enrol(world, [bob]);
      const message = statusMessage(world);
      const enrolId = message.button('Enrol').customId;
      const withdrawId = message.button('Withdraw').customId;
      await advanceTo(world, SOON_DRAW + TICK_MS + MESSAGE_UPDATE_MS);
      const before = snapshot(world);
      expect(before.tournaments).toEqual([expect.objectContaining({ status: 'cancelled', phase: 'cancelled' })]);
      const dms = dmTexts(bob);

      await world.restartBot({ kill });
      await world.advance(5 * TICK_MS);

      expect((await staleClick(world, alice, message, enrolId)).content).toBe(OVER);
      expect((await staleClick(world, bob, message, withdrawId)).content).toBe(OVER);
      expect(snapshot(world)).toEqual(before);
      expect(dmTexts(bob)).toEqual(dms);
      expect(message.buttons).toEqual([]);
    });

    it('after the start time, enough checked in: it goes on with the same teams, the sign-up stays closed', async () => {
      await createTournament(world, { name: 'Test Cup', team_size: 1, start: SOON_TEXT });
      const players = world.players('alice', 'bob', 'carol', 'dave');
      await enrol(world, players);
      const message = statusMessage(world);
      const enrolId = message.button('Enrol').customId;
      await advanceTo(world, SOON_CHECKIN_AT + TICK_MS + MESSAGE_UPDATE_MS);
      await checkIn(world, players);
      await advanceTo(world, SOON_DRAW + TICK_MS + MESSAGE_UPDATE_MS);
      const before = activeTournament(world);
      expect(before.meta.phase).toBe('running');

      await world.restartBot({ kill });
      await world.advance(MESSAGE_UPDATE_MS);

      expect((await staleClick(world, world.player('erin'), message, enrolId)).content).toBe(
        '**Test Cup** is running: the sign-up is closed.',
      );
      const after = activeTournament(world);
      expect(after.meta).toMatchObject({ phase: 'running', enrolments: before.meta.enrolments });
      // Drafted and paired once.
      expect(after.events).toEqual(before.events);
      expect(after.events.filter((event) => event.type === 'teamsFinalised')).toHaveLength(1);
      expect(statusMessage(world)).toBe(message);
    });

    it('after a cancellation: it stays cancelled, nothing is posted again, a new one can be created', async () => {
      await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
      await enrol(world, world.players('alice', 'bob'));
      await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'no servers' } });
      const before = snapshot(world);
      const dms = world.player('alice').dms().length;

      await world.restartBot({ kill });
      await world.advance(5 * TICK_MS);

      expect(snapshot(world)).toEqual(before);
      expect(world.player('alice').dms()).toHaveLength(dms);
      expect((await createTournament(world, { name: 'Next Cup', start: SOON_TEXT })).content).toContain(
        'Created **Next Cup**',
      );
    });

    it('with tournaments in two gamemodes: both are picked up', async () => {
      await createTournament(world, { name: 'Duel Cup', start: SOON_TEXT });
      await createTournament(world, { name: 'Solo Cup', start: SOON_TEXT }, 'solo');
      await enrol(world, world.players('alice'), 'solo');
      const before = snapshot(world);

      await world.restartBot({ kill });
      await world.advance(MESSAGE_UPDATE_MS);

      expect(snapshot(world)).toEqual(before);
      expect(service(world, 'duel').getActive()?.record.name).toBe('Duel Cup');
      expect(service(world, 'solo').getActive()?.record.name).toBe('Solo Cup');
    });
  });

  describe('what became due while the bot was down', () => {
    beforeEach(async () => {
      world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
      await createTournament(world, { name: 'Test Cup', team_size: 1, start: SOON_TEXT });
      await enrol(world, world.players('alice', 'bob'));
    });

    it('happens right at startup, exactly once: check-in is opened and announced', async () => {
      await advanceTo(world, SOON_CHECKIN_AT - 5 * MINUTE);
      await world.killBot();
      // The bot is down across the moment check-in opens.
      await world.advance(10 * MINUTE);
      expect(activeTournament(world).meta.phase).toBe('registration');

      await world.boot();

      // No tick has passed yet: the transition was made by the start itself.
      expect(activeTournament(world)).toMatchObject({ record: { phase: 'checkin' }, meta: { phase: 'checkin' } });
      expect(weeklyChannel(world).history).toHaveLength(2);
      expect(world.channel('duel-lfg').history).toHaveLength(2);
      await world.advance(MESSAGE_UPDATE_MS);
      expect(statusMessage(world).embed?.description).toContain('🟡 Check-in is open');

      // Neither the following ticks nor another restart do it again.
      await world.advance(5 * TICK_MS);
      await world.restartBot();
      await world.restartBot({ kill: true });
      await world.advance(5 * TICK_MS);
      expect(weeklyChannel(world).history).toHaveLength(2);
      expect(world.channel('duel-lfg').history).toHaveLength(2);
      expect(world.logs.error).toEqual([]);
    });

    it('also when the bot was down from before check-in until after the start: nobody checks in after two postponements, it is cancelled', async () => {
      const message = statusMessage(world);
      for (let round = 0; round < 3; round++) {
        await world.killBot();
        await advanceTo(world, activeTournament(world).meta.startAt + HOUR);
        await world.boot();
      }
      await world.advance(MESSAGE_UPDATE_MS);

      expect(storedTournaments(world)[0]).toMatchObject({
        record: { status: 'cancelled', phase: 'cancelled' },
        meta: { phase: 'cancelled', cancellation: { by: 'system', reason: tooFew('0 teams') } },
      });
      // The two new times and the cancellation are posted: no call to check in for a tournament that is over.
      const post = `🚫 **Test Cup has been cancelled.** Reason: ${tooFewPosted('0 teams')}`;
      const posts = weeklyChannel(world).history.map((entry) => entry.content);
      expect(posts).toEqual([
        '',
        expect.stringContaining('starts later'),
        expect.stringContaining('starts later'),
        post,
      ]);
      expect(dmTexts(world.player('alice')).at(-1)).toContain('has been cancelled');
      expect(message.buttons).toEqual([]);
    });

    it('finishes an announcement that was half done: the missing post is made, the other is not repeated', async () => {
      await advanceTo(world, SOON_CHECKIN_AT - TICK_MS);
      // The post in the weekly channel fails, the one in the LFG channel goes out, and then the bot dies.
      world.discord.failNext('channel.send');
      await world.advance(TICK_MS);
      expect(weeklyChannel(world).history).toHaveLength(1);
      expect(world.channel('duel-lfg').history).toHaveLength(2);
      expect(activeTournament(world).meta.announcements.checkin).toEqual({
        lfgMessageId: world.channel('duel-lfg').history[1].id,
      });
      await world.killBot();

      await world.boot();

      expect(weeklyChannel(world).history).toHaveLength(2);
      expect(world.channel('duel-lfg').history).toHaveLength(2);
      await world.restartBot();
      await world.advance(5 * TICK_MS);
      expect(weeklyChannel(world).history).toHaveLength(2);
      expect(world.channel('duel-lfg').history).toHaveLength(2);
    });
  });

  describe('what was deleted while the bot was down', () => {
    beforeEach(async () => {
      world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
      await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
      await enrol(world, world.players('alice', 'bob', 'carol'));
      await world.advance(MESSAGE_UPDATE_MS);
    });

    it('the status message: a new one is posted with the stored sign-ups, and its id is stored', async () => {
      const old = statusMessage(world);
      await world.killBot();
      world.discord.deleteMessageManually(old);

      await world.boot();

      const message = statusMessage(world);
      expect(message.id).not.toBe(old.id);
      expect(weeklyChannel(world).history).toEqual([message]);
      expect(statusFieldNames(message)).toContain('Enrolled (2 players, 1 team)');
      expect((await world.player('dave').click(message, 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
      // No second LFG post because of it.
      expect(world.channel('duel-lfg').history).toHaveLength(1);
    });

    it('the weekly channel: it is created again with a new status message; the sign-ups are kept', async () => {
      const old = weeklyChannel(world);
      await world.killBot();
      world.discord.deleteChannelManually(old);

      await world.boot();

      const weekly = weeklyChannel(world);
      expect(weekly.id).not.toBe(old.id);
      expect(activeTournament(world).meta.channels.weeklyChannelId).toBe(weekly.id);
      expect(weekly.history).toEqual([statusMessage(world)]);
      expect(roster(world)).toEqual({ in: ['alice', 'bob'], waiting: ['carol'] });
      expect(world.textChannels('duel-weekly')).toHaveLength(1);
    });

    it('the council channels: they are created again, private', async () => {
      await world.killBot();
      world.discord.deleteChannelManually(world.channel('duel-weekly-council'));
      world.discord.deleteChannelManually(world.voiceChannel('Weekly Council', 'Duel Arena'));

      await world.boot();

      const council = world.channel('duel-weekly-council');
      expect(world.player('alice').canSee(council)).toBe(false);
      expect(world.voiceChannel('Weekly Council', 'Duel Arena').connectableBy(world.player('alice').user)).toBe(false);
      expect(activeTournament(world).meta.channels).toMatchObject({
        councilChannelId: council.id,
        councilVoiceId: world.voiceChannel('Weekly Council', 'Duel Arena').id,
      });
    });
  });

  it('leaves no timers behind on shutdown, and the tournament is not cancelled by it', async () => {
    world = await World.start({ tournamentImages: 'none' });
    await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
    await enrol(world, world.players('alice', 'bob'));

    const { leftoverTimers } = await world.shutdownBot();

    expect(leftoverTimers).toBe(0);
    expect(activeTournament(world)).toMatchObject({ record: { status: 'active' }, meta: { phase: 'registration' } });
    // The last state is on the message although the bot went down right after the clicks.
    expect(statusFieldNames(statusMessage(world))).toContain('Enrolled (2 players, 1 team)');
    expect(
      world
        .player('alice')
        .dms()
        .map((dm) => dm.content)
        .join('\n'),
    ).not.toContain('cancelled');
  });

  it('a click while the bot is down fails like any click on a dead bot, and works after the start', async () => {
    world = await World.start({ tournamentImages: 'none' });
    await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
    const alice = world.player('alice');
    const message = statusMessage(world);
    await world.killBot();

    const down = await alice.tryClick(message, 'Enrol');
    await world.boot();
    const up = await alice.click(message, 'Enrol');

    expect(down.delivered).toBe(false);
    expect(up.content).toContain('You are signed up for **Test Cup**');
  });
});

describe('cancelling', () => {
  let world: World;
  let admin: ScriptedPlayer;
  let players: ScriptedPlayer[];

  const cancel = (reason = 'not enough game servers') =>
    admin.slash('tournament_cancel', { in: weeklyChannel(world), options: { reason } });

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
    admin = world.admin();
    await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
    players = world.players('alice', 'bob', 'carol', 'dave');
  });

  afterEach(() => world.dispose());

  it('is done by an administrator with a reason, and confirmed', async () => {
    const reply = await cancel();

    expect(reply.ephemeral).toBe(true);
    expect(reply.content).toBe(
      `**Test Cup** has been cancelled. It is announced in <#${weeklyChannel(world).id}> and the players who signed ` +
        'up are told by DM.',
    );
    expect(world.logs.error).toEqual([]);
  });

  it('closes the tournament in the store, with who cancelled and why in its log', async () => {
    await enrol(world, players.slice(0, 3));

    await cancel();

    const [{ record, meta, events }] = storedTournaments(world);
    expect(record).toMatchObject({ status: 'cancelled', phase: 'cancelled', eventCount: 1 });
    expect(meta).toMatchObject({
      phase: 'cancelled',
      cancellation: { at: NOW, by: admin.id, reason: 'not enough game servers', playersNotified: true },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'tournamentCancelled',
        reason: 'not enough game servers',
        actor: admin.id,
        role: 'council',
        at: NOW,
      }),
    ]);
    // The sign-ups are kept as they were.
    expect(Object.values(meta.enrolments).map((enrolment) => enrolment.status)).toEqual([
      'enrolled',
      'enrolled',
      'waitlisted',
    ]);
    expect(service(world).getActive()).toBeNull();
  });

  it('shows it on the status message, which loses its buttons at once', async () => {
    await enrol(world, players.slice(0, 2));
    const message = statusMessage(world);

    await cancel();

    expect(message.buttons).toEqual([]);
    expect(message.embed?.description).toContain('**Phase:** 🚫 Cancelled\n**Reason:** not enough game servers');
    expect(statusFieldNames(message)).toEqual(['Format', 'Enrolled (2 players, 1 team)', 'Waitlist (0)']);
  });

  it('announces it in the weekly channel and in the LFG channel, once', async () => {
    await cancel();
    await world.advance(5 * TICK_MS);

    const text = '🚫 **Test Cup has been cancelled.** Reason: not enough game servers';
    expect(weeklyChannel(world).history.map((message) => message.content)).toEqual(['', text]);
    expect(
      world
        .channel('duel-lfg')
        .history.map((message) => message.content)
        .slice(1),
    ).toEqual([text]);
  });

  it('tells everybody who is signed up by DM, not those who had withdrawn', async () => {
    const [alice, bob, carol, dave] = players;
    await enrol(world, [alice, bob, carol]);
    await withdraw(world, bob);

    await cancel();

    const text = '🚫 **Test Cup**, which you signed up for, has been cancelled. Reason: not enough game servers';
    expect(dmTexts(alice).at(-1)).toBe(text);
    expect(dmTexts(carol).at(-1)).toBe(text);
    expect(dmTexts(bob).join('\n')).not.toContain('cancelled');
    expect(dmTexts(dave)).toEqual([]);
  });

  it('is not held up by players who cannot be reached: closed DMs, left the server', async () => {
    const shy = world.player('shy', { dmsOpen: false });
    const [alice, bob] = players;
    await enrol(world, [shy, alice, bob]);
    bob.leaveGuild();

    const reply = await cancel();

    expect(reply.content).toContain('has been cancelled');
    expect(storedTournaments(world)[0].record.status).toBe('cancelled');
    expect(dmTexts(alice).at(-1)).toContain('has been cancelled');
    expect(world.logs.error).toEqual([]);
  });

  it('makes room for the next tournament of the gamemode', async () => {
    await cancel();

    const reply = await createTournament(world, { name: 'Second Cup', start: SOON_TEXT });

    expect(reply.content).toContain('Created **Second Cup**');
    expect(storedTournaments(world).map(({ record }) => [record.name, record.status])).toEqual(
      expect.arrayContaining([
        ['Test Cup', 'cancelled'],
        ['Second Cup', 'active'],
      ]),
    );
    // The cancelled one keeps its message; the new one has its own.
    expect(weeklyChannel(world).history).toHaveLength(3);
    expect(statusMessage(world).embed?.title).toBe('🏆 Second Cup');
  });

  it('can reuse the name of a cancelled tournament', async () => {
    await cancel();

    expect((await createTournament(world, { name: 'Test Cup', start: SOON_TEXT })).content).toContain(
      'Created **Test Cup**',
    );
  });

  it('works during check-in too', async () => {
    await enrol(world, players);
    await advanceTo(world, SOON_CHECKIN_AT + TICK_MS);

    await cancel('rained out');

    expect(storedTournaments(world)[0]).toMatchObject({
      record: { status: 'cancelled' },
      meta: { phase: 'cancelled' },
    });
    expect(weeklyChannel(world).history.at(-1)?.content).toBe('🚫 **Test Cup has been cancelled.** Reason: rained out');
  });

  it('says so when there is nothing to cancel, and cancels only the gamemode it is used for', async () => {
    await createTournament(world, { name: 'Solo Cup', start: SOON_TEXT }, 'solo');
    await cancel();

    const again = await cancel();

    expect(again.content).toBe('This gamemode has no active tournament.');
    expect(activeTournament(world, 'solo').record.name).toBe('Solo Cup');
  });

  it('is refused for somebody who is not an administrator, council or not', async () => {
    const [alice] = players;
    world.discord.setOverwriteManually(world.channel('duel-weekly-council'), alice.user, { allow: 1n << 10n });
    expect(await service(world).isCouncil(alice.id)).toBe(true);

    const reply = await alice.slash('tournament_cancel', {
      in: weeklyChannel(world),
      force: true,
      options: { reason: 'x' },
    });

    expect(reply.content).toBe('You need to be an administrator to use this command.');
    expect(activeTournament(world).record.status).toBe('active');
  });

  it('cannot be used to ping or to break the announcement through the reason', async () => {
    await enrol(world, players.slice(0, 1));

    await cancel('@everyone <@&1> see discord.gg/evil\n# HUGE');

    const announcement = weeklyChannel(world).history.at(-1)!.content;
    expect(announcement).not.toContain('@everyone');
    expect(announcement).not.toContain('<@&1>');
    expect(announcement).not.toContain('\n');
    expect(dmTexts(players[0]).at(-1)).not.toContain('@everyone');
  });

  it('removes the match category of the tournament with everything in it', async () => {
    const id = activeTournament(world).record.id;
    const category = await service(world).ensureMatchCategory(id);
    await world.discord.guild.channels.create({ name: 'match-1', parent: category.id });
    expect(activeTournament(world).meta.channels.matchCategoryId).toBe(category.id);
    // Asking again gives the same category.
    expect((await service(world).ensureMatchCategory(id)).id).toBe(category.id);
    expect(world.channels().filter((channel) => channel.name === 'Test Cup')).toHaveLength(1);

    await cancel();

    expect(world.channels().filter((channel) => channel.name === 'Test Cup' || channel.name === 'match-1')).toEqual([]);
    expect(storedTournaments(world)[0].meta.channels.matchCategoryId).toBeNull();
  });

  describe('when it cannot be finished at once', () => {
    it('the store fails while closing: the cancellation stands and the next tick finishes it, without repeating', async () => {
      await enrol(world, players.slice(0, 2));
      world.tournamentStore.failNext('appendEvents');

      const reply = await cancel();

      // Decided and stored; announced and told; only the status in the store is still open.
      expect(reply.content).toContain('has been cancelled');
      expect(storedTournaments(world)[0]).toMatchObject({ record: { status: 'active' }, meta: { phase: 'cancelled' } });
      expect(weeklyChannel(world).history[0].buttons).toEqual([]);
      const posts = weeklyChannel(world).history.length;
      const dms = players[0].dms().length;
      // Meanwhile nobody can sign up, and no new tournament can be created.
      const enrolId = `t:${storedTournaments(world)[0].record.id}:enrol`;
      expect((await staleClick(world, players[2], weeklyChannel(world).history[0], enrolId)).content).toBe(
        '**Test Cup** is over (cancelled); this button no longer does anything.',
      );
      expect((await createTournament(world, { name: 'Too Soon', start: SOON_TEXT })).content).toContain(
        'already has an active tournament',
      );

      await world.advance(TICK_MS);

      expect(storedTournaments(world)[0].record).toMatchObject({
        status: 'cancelled',
        phase: 'cancelled',
        eventCount: 1,
      });
      expect(weeklyChannel(world).history).toHaveLength(posts);
      expect(players[0].dms()).toHaveLength(dms);
      expect(
        world
          .channel('queuebot-alerts')
          .history.map((message) => message.content)
          .join('\n'),
      ).toContain('TOURNAMENT CANCELLATION NOT FINISHED');
    });

    it('Discord refuses the announcement: the tournament is not closed until it is announced, by the next tick', async () => {
      await enrol(world, players.slice(0, 2));
      world.discord.failNext('channel.send');

      const reply = await cancel('power cut');

      expect(reply.content).toContain('has been cancelled');
      expect(storedTournaments(world)[0]).toMatchObject({ record: { status: 'active' }, meta: { phase: 'cancelled' } });
      expect(weeklyChannel(world).history[0].buttons).toEqual([]);

      await world.advance(TICK_MS);

      expect(storedTournaments(world)[0].record.status).toBe('cancelled');
      expect(cancelPosts(weeklyChannel(world))).toEqual(['🚫 **Test Cup has been cancelled.** Reason: power cut']);
      expect(cancelPosts(world.channel('duel-lfg'))).toEqual(['🚫 **Test Cup has been cancelled.** Reason: power cut']);
      expect(dmTexts(players[0]).filter((text) => text.includes('cancelled'))).toHaveLength(1);
    });

    it('the bot dies with the cancellation decided but not announced: the next start finishes it, once', async () => {
      await enrol(world, players.slice(0, 2));
      world.discord.failNext('channel.send');
      await cancel('power cut');
      expect(storedTournaments(world)[0]).toMatchObject({ record: { status: 'active' }, meta: { phase: 'cancelled' } });
      await world.killBot();

      await world.boot();

      // Finished by the start itself, before any tick.
      expect(storedTournaments(world)[0].record.status).toBe('cancelled');
      await world.advance(2 * TICK_MS);
      await world.restartBot();
      expect(cancelPosts(weeklyChannel(world))).toEqual(['🚫 **Test Cup has been cancelled.** Reason: power cut']);
      expect(cancelPosts(world.channel('duel-lfg'))).toHaveLength(1);
      expect(dmTexts(players[0]).filter((text) => text.includes('cancelled'))).toHaveLength(1);
      expect(weeklyChannel(world).history[0].buttons).toEqual([]);
      expect((await createTournament(world, { name: 'Next Cup', start: SOON_TEXT })).content).toContain('Created');
    });

    it('gives up on an announcement Discord keeps refusing after five attempts and closes the tournament', async () => {
      // Every send fails for a while: the announcements, and the alerts about them.
      for (let failure = 0; failure < 40; failure++) world.discord.failNext('channel.send');

      await cancel();
      expect(storedTournaments(world)[0].record.status).toBe('active');
      await world.advance(8 * TICK_MS);

      expect(storedTournaments(world)[0]).toMatchObject({
        record: { status: 'cancelled' },
        meta: { announcements: { cancelled: { weeklyMessageId: null, lfgMessageId: null } } },
      });
      expect(cancelPosts(weeklyChannel(world))).toEqual([]);
      // Five attempts per channel, each one logged.
      expect(
        world.logs.error.filter((line) => line.includes('Could not post the cancelled announcement')),
      ).toHaveLength(10);
    });
  });
});
