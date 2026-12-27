/**
 * Tournaments, stage 1, against a malicious player ("mallory") and against a world that fails: spam and races on
 * the buttons, forged and stale buttons, the waitlist, admin commands, a failing or slow store, and Discord
 * failures. Whatever mallory does, nobody else loses a place, nobody is told something that is not stored, and the
 * bot does not crash.
 */
import { PermissionFlagsBits } from 'discord.js';
import { EmulatedButtonInteraction, EmulatedMessage, ScriptedPlayer, World } from '../emulator';
import { MESSAGE_UPDATE_MS, findMatch, joinQueue, staleClick } from './helpers';
import {
  GRACE_MS,
  activeTournament,
  councilChannel,
  createTournament,
  dmTexts,
  enrol,
  HOUR,
  MINUTE,
  NOTICE_SETTLE_MS,
  NOW,
  roster,
  service,
  statusFieldNames,
  statusMessage,
  storedTournaments,
  TICK_MS,
  TWO_GAMEMODES,
  weeklyChannel,
  withdraw,
} from './tournament_helpers';

const SOON_TEXT = '2026-01-10 15:00';
const SOON_AT = NOW + 2 * HOUR;
const SOON_CHECKIN_AT = SOON_AT - 15 * MINUTE;
/** Check-in closes and the teams are drawn. */
const SOON_DRAW = SOON_AT + GRACE_MS;

const names = (count: number, prefix = 'p'): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);

/** A click with any custom id on a message, whether the message has such a button or not. */
const forged = (world: World, player: ScriptedPlayer, message: EmulatedMessage, customId: string) =>
  staleClick(world, player, message, customId).then((reply) => reply.content);

describe('a malicious player', () => {
  let world: World;
  let mallory: ScriptedPlayer;

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
    mallory = world.player('mallory');
  });

  afterEach(async () => {
    // Whatever was tried: the bot never threw out of a handler.
    expect(world.logs.error.filter((line) => /unhandled|Unhandled/.test(line))).toEqual([]);
    await world.dispose();
  });

  describe('clicking fast', () => {
    beforeEach(async () => {
      await createTournament(world, { name: 'Test Cup', team_size: 2 });
    });

    it('is signed up once however often Enrol is clicked at the same moment', async () => {
      const message = statusMessage(world);

      const replies = await Promise.all(Array.from({ length: 20 }, () => mallory.click(message, 'Enrol')));

      const { meta } = activeTournament(world);
      expect(Object.keys(meta.enrolments)).toEqual([mallory.id]);
      expect(meta.enrolments[mallory.id]).toMatchObject({ status: 'waitlisted', seq: 0, signUps: 1 });
      expect(meta.nextSeq).toBe(1);
      expect(replies.filter((reply) => reply.content.startsWith('🕐 You are signed up'))).toHaveLength(1);
      expect(replies.filter((reply) => reply.content.startsWith('You are already signed up'))).toHaveLength(19);
      // One confirmation by DM, not twenty.
      expect(dmTexts(mallory)).toHaveLength(1);
    });

    it('is withdrawn once however often Withdraw is clicked at the same moment', async () => {
      const message = statusMessage(world);
      await enrol(world, [mallory]);

      const replies = await Promise.all(Array.from({ length: 20 }, () => mallory.click(message, 'Withdraw')));

      expect(replies.filter((reply) => reply.content.startsWith('You have withdrawn'))).toHaveLength(1);
      expect(replies.filter((reply) => reply.content === 'You are not signed up for this tournament.')).toHaveLength(
        19,
      );
      expect(activeTournament(world).meta.enrolments[mallory.id]).toMatchObject({ status: 'withdrawn', signUps: 1 });
    });

    it('ends in the state of the last click when Enrol and Withdraw arrive in the same tick', async () => {
      const message = statusMessage(world);

      const [first, second, third] = await Promise.all([
        mallory.click(message, 'Enrol'),
        mallory.click(message, 'Withdraw'),
        mallory.click(message, 'Enrol'),
      ]);

      // Handled one after the other, in the order they arrived; each answer is true at its moment.
      expect(first.content).toContain('You are signed up for **Test Cup**');
      expect(second.content).toContain('You have withdrawn');
      expect(third.content).toContain('You are signed up for **Test Cup**');
      expect(activeTournament(world).meta.enrolments[mallory.id]).toMatchObject({
        status: 'waitlisted',
        seq: 1,
        signUps: 2,
      });
      expect(roster(world)).toEqual({ in: [], waiting: ['mallory'] });
    });

    it('does not edit the status message more than once a second by clicking Refresh', async () => {
      const message = statusMessage(world);
      const edits = () => world.discord.calls.filter((call) => call === 'message.edit').length;
      const before = edits();

      const replies = await Promise.all(Array.from({ length: 30 }, () => mallory.click(message, 'Refresh')));
      await world.advance(MESSAGE_UPDATE_MS);

      expect(new Set(replies.map((reply) => reply.content))).toEqual(new Set(['The message is up to date.']));
      expect(edits() - before).toBeLessThanOrEqual(1);
      expect(weeklyChannel(world).history).toHaveLength(1);
    });

    it('cannot sign up more than ten times: flapping in and out ends', async () => {
      const message = statusMessage(world);
      for (let round = 0; round < 10; round++) {
        await mallory.click(message, 'Enrol');
        await mallory.click(message, 'Withdraw');
      }

      const reply = await mallory.click(message, 'Enrol');

      expect(reply.content).toBe(
        'You have signed up for this tournament 10 times already; that is the limit. Ask the council if you still want to play.',
      );
      expect(activeTournament(world).meta.enrolments[mallory.id]).toMatchObject({ status: 'withdrawn', signUps: 10 });
      // The store did not grow with it: one record for the player.
      expect(Object.keys(activeTournament(world).meta.enrolments)).toHaveLength(1);
    });

    it('cannot make the bot spam another player with DMs by flapping next to them', async () => {
      const alice = world.player('alice');
      const message = statusMessage(world);
      await enrol(world, [alice]);
      expect(dmTexts(alice)).toHaveLength(1);

      // Every sign-up of mallory completes alice's team, every withdrawal breaks it again.
      for (let round = 0; round < 10; round++) {
        await mallory.click(message, 'Enrol');
        await world.advance(1000);
        await mallory.click(message, 'Withdraw');
        await world.advance(1000);
      }
      await world.advance(NOTICE_SETTLE_MS + TICK_MS);

      // alice is where she was told she is: no further DM.
      expect(roster(world)).toEqual({ in: [], waiting: ['alice'] });
      expect(dmTexts(alice)).toHaveLength(1);
    });

    it('causes at most one DM per lasting change to another player when flapping slowly', async () => {
      const alice = world.player('alice');
      const message = statusMessage(world);
      await enrol(world, [alice]);

      for (let round = 0; round < 3; round++) {
        await mallory.click(message, 'Enrol');
        await world.advance(NOTICE_SETTLE_MS + TICK_MS);
        await mallory.click(message, 'Withdraw');
        await world.advance(NOTICE_SETTLE_MS + TICK_MS);
      }

      // Three times up, three times down: six true messages, and that is the most ten sign-ups can cause times two.
      expect(
        dmTexts(alice)
          .slice(1)
          .map((text) => text.includes('moved up')),
      ).toEqual([true, false, true, false, true, false]);
    });
  });

  describe('at the capacity boundary', () => {
    it('many players enrolling at once: nobody is lost, nobody is twice, the order is the order of arrival', async () => {
      await createTournament(world, { name: 'Trios', team_size: 3 });
      const players = world.players(...names(31));
      const message = statusMessage(world);

      const replies = await Promise.all(players.map((player) => player.click(message, 'Enrol')));

      const { meta } = activeTournament(world);
      expect(Object.keys(meta.enrolments)).toHaveLength(31);
      expect(meta.nextSeq).toBe(31);
      expect(players.map((player) => meta.enrolments[player.id].seq)).toEqual(
        Array.from({ length: 31 }, (_, index) => index),
      );
      // Ten complete teams; the 31st waits.
      expect(roster(world)).toEqual({ in: names(30), waiting: ['p31'] });
      expect(replies[30].content).toContain('on the waitlist at position 1');
      // What each one was told at the moment of the click was true then: every third completed a team.
      expect(replies.map((reply) => reply.content.startsWith('✅'))).toEqual(
        Array.from({ length: 31 }, (_, index) => index % 3 === 2),
      );
      await world.advance(MESSAGE_UPDATE_MS);
      expect(statusFieldNames(statusMessage(world))).toContain('Enrolled (30 players, 10 teams)');
    });

    it('with a team limit: the places go to the first, also when clicks and withdrawals are mixed', async () => {
      await world.dispose();
      world = await World.start({
        tournamentImages: 'none',
        gamemodes: [{ ...TWO_GAMEMODES[0], tournament: { teamSize: 1, settings: { base: { maxTeams: 4 } } } }],
      });
      mallory = world.player('mallory');
      await createTournament(world, { name: 'Four' });
      const players = world.players(...names(8));
      const message = statusMessage(world);

      await Promise.all([
        ...players.slice(0, 5).map((player) => player.click(message, 'Enrol')),
        players[1].click(message, 'Withdraw'),
        ...players.slice(5).map((player) => player.click(message, 'Enrol')),
        mallory.click(message, 'Enrol'),
      ]);

      expect(roster(world)).toEqual({ in: ['p1', 'p3', 'p4', 'p5'], waiting: ['p6', 'p7', 'p8', 'mallory'] });
      const statuses = Object.values(activeTournament(world).meta.enrolments).map((enrolment) => enrolment.status);
      expect(statuses.filter((status) => status === 'enrolled')).toHaveLength(4);
      expect(statuses).toHaveLength(9);
    });

    it('cannot jump the waitlist by withdrawing and signing up again: that goes to the back', async () => {
      await world.dispose();
      world = await World.start({
        tournamentImages: 'none',
        gamemodes: [{ ...TWO_GAMEMODES[0], tournament: { teamSize: 1, settings: { base: { maxTeams: 4 } } } }],
      });
      mallory = world.player('mallory');
      await createTournament(world, { name: 'Four' });
      const players = world.players(...names(4));
      const [alice, bob] = world.players('alice', 'bob');
      await enrol(world, [...players, mallory, alice, bob]);
      expect(roster(world).waiting).toEqual(['mallory', 'alice', 'bob']);

      await withdraw(world, mallory);
      const reply = await mallory.click(statusMessage(world), 'Enrol');

      expect(reply.content).toContain('on the waitlist at position 3');
      expect(roster(world).waiting).toEqual(['alice', 'bob', 'mallory']);
      // And a place that opens goes to who waited longest.
      await withdraw(world, players[0]);
      expect(roster(world)).toEqual({ in: ['p2', 'p3', 'p4', 'alice'], waiting: ['bob', 'mallory'] });
    });

    it('cannot keep a place warm for a friend: the place a withdrawal frees goes to the head of the waitlist', async () => {
      await world.dispose();
      world = await World.start({
        tournamentImages: 'none',
        gamemodes: [{ ...TWO_GAMEMODES[0], tournament: { teamSize: 1, settings: { base: { maxTeams: 4 } } } }],
      });
      mallory = world.player('mallory');
      await createTournament(world, { name: 'Four' });
      const [alice, friend] = world.players('alice', 'friend');
      await enrol(world, [mallory, ...world.players(...names(3)), alice]);
      const message = statusMessage(world);

      // mallory leaves and the friend clicks in the same instant.
      await Promise.all([mallory.click(message, 'Withdraw'), friend.click(message, 'Enrol')]);

      expect(roster(world)).toEqual({ in: ['p1', 'p2', 'p3', 'alice'], waiting: ['friend'] });
    });
  });

  describe('with buttons that are not there', () => {
    let message: EmulatedMessage;
    let id: string;

    beforeEach(async () => {
      await createTournament(world, { name: 'Test Cup', start: SOON_TEXT });
      message = statusMessage(world);
      id = activeTournament(world).record.id;
    });

    it.each([
      ['t:'],
      ['t::enrol'],
      ['t:not-a-uuid:enrol'],
      ['t:00000000-0000-4000-8000-00000000000:enrol'],
      ['t:../../etc/passwd:enrol'],
      ['t:$where:enrol'],
      ['t:__proto__:enrol'],
      [`t:${'a'.repeat(90)}:enrol`],
    ])('answers a malformed id %p politely and does nothing', async (customId) => {
      expect(await forged(world, mallory, message, customId)).toBe(
        'This button does not belong to a tournament the bot knows.',
      );
      expect(activeTournament(world).meta.enrolments).toEqual({});
    });

    it('answers malformed actions and ids with too many parts', async () => {
      for (const customId of [
        `t:${id}`,
        `t:${id}:`,
        `t:${id}:ENROL`,
        `t:${id}:en rol`,
        `t:${id}:enrol2much${'x'.repeat(30)}`,
        `t:${id}:__proto__`,
      ]) {
        expect(await forged(world, mallory, message, customId)).toBe(
          'This button does not belong to a tournament the bot knows.',
        );
      }
      expect(activeTournament(world).meta.enrolments).toEqual({});
    });

    it.each([['constructor'], ['tostring'], ['hasownproperty'], ['start'], ['cancel'], ['remove'], ['delete']])(
      'answers the unknown action %p and does nothing',
      async (action) => {
        expect(await forged(world, mallory, message, `t:${id}:${action}`)).toBe(
          'The bot does not know this button. It may be from an older version of this message.',
        );
        expect(activeTournament(world)).toMatchObject({
          record: { status: 'active' },
          meta: { phase: 'registration', enrolments: {} },
        });
      },
    );

    it('cannot check in before check-in is open, with a forged button: it says when it opens and does nothing', async () => {
      await enrol(world, [mallory]);
      const before = JSON.stringify(activeTournament(world));
      const opens = Math.floor(SOON_CHECKIN_AT / 1000);

      for (const player of [mallory, world.player('stranger')]) {
        expect(await forged(world, player, message, `t:${id}:checkin`)).toBe(
          `Check-in for **Test Cup** opens <t:${opens}:F> (<t:${opens}:R>).`,
        );
      }

      expect(JSON.stringify(activeTournament(world))).toBe(before);
      expect(activeTournament(world).meta.phase).toBe('registration');
    });

    it('answers an id of a tournament that does not exist', async () => {
      const reply = await forged(world, mallory, message, 't:11111111-2222-4333-8444-555555555555:enrol');

      expect(reply).toBe('This tournament does not exist (any more).');
      expect(activeTournament(world).meta.enrolments).toEqual({});
    });

    it('is not kept waiting by buttons of other features, and theirs are not answered by the tournament listener', async () => {
      const before = world.tournamentStore.ops.length;

      // "t" alone, a prefix that only looks alike, another feature's id: not the tournament listener's business.
      for (const customId of ['t', 'tournament:enrol', 'T:x:enrol', 'queue_join_nonexistent']) {
        const result = await staleClick(world, mallory, message, customId);
        expect(result.content).not.toContain('tournament');
      }

      expect(world.tournamentStore.ops).toHaveLength(before);
      expect(activeTournament(world).meta.enrolments).toEqual({});
    });

    it('signs up for the tournament the id names, whichever message or channel the click comes from', async () => {
      await createTournament(world, { name: 'Solo Cup', start: SOON_TEXT, team_size: 1 }, 'solo');
      const soloId = activeTournament(world, 'solo').record.id;

      // The id of the solo tournament, sent as a click on the duel message.
      const reply = await forged(world, mallory, message, `t:${soloId}:enrol`);

      // That is a sign-up for the solo tournament, as if clicked there: the id alone decides, and it is public.
      expect(reply).toBe('✅ You are enrolled in **Solo Cup**.');
      expect(roster(world, 'solo')).toEqual({ in: ['mallory'], waiting: [] });
      expect(activeTournament(world, 'duel').meta.enrolments).toEqual({});
    });

    it("cannot act for somebody else: a click is always the clicker's own", async () => {
      const alice = world.player('alice');
      await enrol(world, [alice]);

      // There is no id form that names a player; an extra argument is ignored by enrol and withdraw.
      const reply = await forged(world, mallory, message, `t:${id}:withdraw:${alice.id}`);

      expect(reply).toBe('You are not signed up for this tournament.');
      expect(activeTournament(world).meta.enrolments[alice.id].status).toBe('waitlisted');
      expect(activeTournament(world).meta.enrolments[mallory.id]).toBeUndefined();
    });

    it('answers the buttons of a cancelled tournament politely, also after a new one was created', async () => {
      const enrolId = message.button('Enrol').customId;
      const withdrawId = message.button('Withdraw').customId;
      await enrol(world, [mallory]);
      await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'test' } });
      const cancelled = JSON.stringify(storedTournaments(world)[0]);

      const stale = '**Test Cup** is over (cancelled); this button no longer does anything.';
      expect(await forged(world, mallory, message, enrolId)).toBe(stale);
      expect(await forged(world, mallory, message, withdrawId)).toBe(stale);
      expect(await forged(world, mallory, message, `t:${id}:refresh`)).toBe(stale);

      await createTournament(world, { name: 'Next Cup', start: SOON_TEXT });
      expect(await forged(world, mallory, message, enrolId)).toBe(stale);
      expect(await forged(world, mallory, message, withdrawId)).toBe(stale);

      // Neither the cancelled tournament nor the new one was touched.
      expect(JSON.stringify(storedTournaments(world).find(({ record }) => record.id === id))).toBe(cancelled);
      expect(activeTournament(world).meta.enrolments).toEqual({});
      // The cancelled message is not edited back to life either.
      await world.advance(TICK_MS + MESSAGE_UPDATE_MS);
      expect(message.buttons).toEqual([]);
    });

    it('answers the buttons of a cancelled tournament after a restart, when no service remembers it', async () => {
      const enrolId = message.button('Enrol').customId;
      await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'test' } });
      await world.restartBot({ kill: true });

      expect(await forged(world, mallory, message, enrolId)).toBe(
        '**Test Cup** is over (cancelled); this button no longer does anything.',
      );
    });

    it('cannot make a stale click cost more than one read of the store', async () => {
      await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'test' } });
      const before = world.tournamentStore.ops.length;

      await Promise.all(Array.from({ length: 10 }, () => forged(world, mallory, message, `t:${id}:enrol`)));

      const ops = world.tournamentStore.ops.slice(before);
      expect(ops).toEqual(Array(10).fill('load'));
    });
  });

  describe('at the wrong time', () => {
    beforeEach(async () => {
      await createTournament(world, { name: 'Test Cup', team_size: 1, start: SOON_TEXT });
    });

    it('signing up during check-in is allowed and goes to the end of the list', async () => {
      await enrol(world, world.players(...names(3)));
      await world.advance(SOON_CHECKIN_AT - Date.now() + TICK_MS);
      expect(activeTournament(world).meta.phase).toBe('checkin');

      const reply = await mallory.click(statusMessage(world), 'Enrol');

      expect(reply.content).toBe('✅ You are enrolled in **Test Cup**.');
      expect(roster(world).in).toEqual(['p1', 'p2', 'p3', 'mallory']);
    });

    /** The players of the drafted teams, by name, from the tournament's log. */
    const drafted = (): string[] =>
      activeTournament(world)
        .events.flatMap((event) => (event.type === 'teamsFinalised' ? event.teams.flatMap((team) => team.players) : []))
        .map((playerId) => world.playerById(playerId).name)
        .sort();

    /** p1 to p4 sign up and check in: enough for the tournament to run. */
    async function fourCheckedIn(): Promise<ScriptedPlayer[]> {
      const players = world.players(...names(4));
      await enrol(world, players);
      await world.advance(SOON_CHECKIN_AT - Date.now() + TICK_MS + MESSAGE_UPDATE_MS);
      for (const player of players) {
        expect((await player.click(statusMessage(world), 'Check in')).content).toContain('You are checked in');
      }
      return players;
    }

    it('cannot sign up or withdraw once the start time has passed, with an old button or a forged one', async () => {
      const [p1] = await fourCheckedIn();
      const message = statusMessage(world);
      const id = activeTournament(world).record.id;
      const enrolId = message.button('Enrol').customId;
      const withdrawId = message.button('Withdraw').customId;
      expect([enrolId, withdrawId]).toEqual([`t:${id}:enrol`, `t:${id}:withdraw`]);
      await world.advance(SOON_DRAW - Date.now() + TICK_MS);
      expect(activeTournament(world).meta.phase).toBe('running');
      const before = JSON.stringify(activeTournament(world));

      const closed = '**Test Cup** is running: the sign-up is closed.';
      expect(await forged(world, mallory, message, enrolId)).toBe(closed);
      // A player who is in does not get out through the old button either: leaving a running tournament is `drop`.
      expect(await forged(world, p1, message, withdrawId)).toBe(closed);
      expect(await forged(world, mallory, message, `t:${id}:checkin`)).toBe(
        '**Test Cup** is running; check-in is closed.',
      );
      expect(JSON.stringify(activeTournament(world))).toBe(before);
      expect(roster(world)).toEqual({ in: names(4), waiting: [] });
      expect(drafted()).toEqual(names(4));
    });

    it('cannot enrol in the last millisecond and be drafted without a check-in: the list is frozen at the start', async () => {
      await fourCheckedIn();
      const message = statusMessage(world);
      const id = activeTournament(world).record.id;
      await world.advance(SOON_DRAW - Date.now() - 1);

      const inTime = await mallory.click(message, 'Enrol');
      await world.advance(1);
      const lateSignUp = await forged(world, world.player('late'), message, `t:${id}:enrol`);
      const lateCheckIn = await forged(world, mallory, message, `t:${id}:checkin`);
      await world.advance(TICK_MS);

      expect(inTime.content).toBe('✅ You are enrolled in **Test Cup**.');
      expect(lateSignUp).toContain('the sign-up is closed');
      expect(lateCheckIn).toBe('**Test Cup** is running; check-in is closed.');
      expect(roster(world).in).toEqual([...names(4), 'mallory']);
      // On the list, but not in a team, and told so.
      expect(activeTournament(world).meta.phase).toBe('running');
      expect(drafted()).toEqual(names(4));
      expect(dmTexts(mallory).at(-1)).toBe('**Test Cup** has started without you: you did not check in.');
    });
  });

  describe('from an unusual position', () => {
    beforeEach(async () => {
      await createTournament(world, { name: 'Test Cup', team_size: 1 });
    });

    it('can enrol while in a queue and while in a queue match; neither is touched (the start has to sort it out)', async () => {
      await joinQueue(world.channel('duel-2v2'), [mallory]);
      const match = await findMatch(world, 'duel-1v1', ['alice', 'bob']);
      const [alice] = match.players;

      expect((await mallory.click(statusMessage(world), 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
      expect((await alice.click(statusMessage(world), 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');

      expect(world.playerDoc(mallory)).toMatchObject({ currentQueues: ['duel_2v2'] });
      expect(world.playerDoc(alice)).toMatchObject({ currentMatch: match.id });
      expect(roster(world).in).toEqual(['mallory', alice.name]);
    });

    it('cannot enrol after leaving the server', async () => {
      const message = statusMessage(world);
      const id = activeTournament(world).record.id;
      mallory.leaveGuild();

      const reply = await forged(world, mallory, message, `t:${id}:enrol`);

      expect(reply).toBe('You have to be a member of this server to take part in a tournament.');
      expect(activeTournament(world).meta.enrolments).toEqual({});
    });

    it('stays on the list after leaving the server (check-in drops who does not show up) and can still withdraw', async () => {
      await enrol(world, [mallory, ...world.players(...names(2))]);
      const message = statusMessage(world);
      const id = activeTournament(world).record.id;
      mallory.leaveGuild();
      await world.advance(TICK_MS + MESSAGE_UPDATE_MS);

      expect(roster(world).in).toEqual(['mallory', 'p1', 'p2']);
      expect(world.logs.error).toEqual([]);

      expect(await forged(world, mallory, message, `t:${id}:withdraw`)).toContain('You have withdrawn');
      expect(roster(world).in).toEqual(['p1', 'p2']);
    });

    it('is not sent DMs that fail loudly when the DMs are closed or the player is gone', async () => {
      await world
        .admin()
        .slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'pairs instead' } });
      await createTournament(world, { name: 'Pairs', team_size: 2 });
      const closed = world.player('closed', { dmsOpen: false });
      const leaver = world.player('leaver');
      const [alice, bob] = world.players('alice', 'bob');
      // closed waits; alice completes the team, which promotes closed: the DM about it fails quietly.
      await enrol(world, [closed, alice, leaver]);
      leaver.leaveGuild();
      await enrol(world, [bob]);
      await world.advance(NOTICE_SETTLE_MS + 2 * TICK_MS);

      expect(roster(world).in).toEqual(['closed', 'alice', 'leaver', 'bob']);
      expect(world.logs.error).toEqual([]);
      // The notice is not retried for ever: it counts as told.
      expect(activeTournament(world).meta.enrolments[closed.id].notified).toBe('enrolled');
      const dms = world.discord.calls.filter((call) => call === 'user.send').length;
      await world.advance(10 * TICK_MS);
      expect(world.discord.calls.filter((call) => call === 'user.send')).toHaveLength(dms);
    });
  });

  describe('using what is for administrators and the council', () => {
    beforeEach(async () => {
      await createTournament(world, { name: 'Test Cup' });
    });

    it('cannot create or cancel a tournament, however the command is sent', async () => {
      const weekly = weeklyChannel(world);
      const refused = 'You need to be an administrator to use this command.';

      const create = await mallory.slash('tournament_create', {
        in: weekly,
        force: true,
        options: { start: SOON_TEXT, gamemode: 'solo', name: 'Mine' },
      });
      const cancel = await mallory.slash('tournament_cancel', { in: weekly, force: true, options: { reason: 'lol' } });

      expect(create.content).toBe(refused);
      expect(cancel.content).toBe(refused);
      expect(storedTournaments(world).map(({ record }) => [record.name, record.status])).toEqual([
        ['Test Cup', 'active'],
      ]);
    });

    it('cannot read the debugging summary without being council', async () => {
      const reply = await mallory.slash('tournament_info', { in: weeklyChannel(world) });

      expect(reply.content).toBe('Only the tournament council and administrators can do that.');
      expect(reply.ephemeral).toBe(true);
    });

    it('the council and administrators can: ids, deadlines and counts', async () => {
      const alice = world.player('alice');
      world.discord.setOverwriteManually(councilChannel(world), alice.user, { allow: PermissionFlagsBits.ViewChannel });
      await enrol(world, [mallory, world.player('bob'), world.player('carol')]);
      const { record, meta } = activeTournament(world);

      const reply = await alice.slash('tournament_info', { in: weeklyChannel(world) });

      expect(reply.ephemeral).toBe(true);
      for (const expected of [
        '**Test Cup**',
        record.id,
        record.slug,
        'phase `registration`',
        `<t:${Math.floor(meta.startAt / 1000)}:f>`,
        `<t:${Math.floor(meta.checkinOpensAt / 1000)}:f>`,
        `<#${meta.channels.weeklyChannelId}>`,
        `<#${meta.channels.councilChannelId}>`,
        String(meta.statusMessageId),
        '2 enrolled (1 team), 1 waiting',
      ]) {
        expect(reply.content).toContain(expected);
      }
      expect(reply.content.length).toBeLessThanOrEqual(2000);
      expect((await world.admin().slash('tournament_info', { in: weeklyChannel(world) })).content).toBe(reply.content);
    });

    it('cannot press a council-only button: the right is checked on every click, from the channel', async () => {
      const pressed: string[] = [];
      // Stage 1 has no council-only button yet; this is how the later stages add one.
      service(world).registerAction('council_probe', {
        councilOnly: true,
        run: async ({ interaction }) => {
          pressed.push(interaction.user.id);
          return 'done';
        },
      });
      const message = statusMessage(world);
      const customId = `t:${activeTournament(world).record.id}:council_probe`;

      expect(await forged(world, mallory, message, customId)).toBe(
        'Only the tournament council and administrators can do that.',
      );
      expect(await forged(world, world.admin(), message, customId)).toBe('done');

      world.discord.setOverwriteManually(councilChannel(world), mallory.user, {
        allow: PermissionFlagsBits.ViewChannel,
      });
      expect(await forged(world, mallory, message, customId)).toBe('done');

      world.discord.removeOverwriteManually(councilChannel(world), mallory.user);
      expect(await forged(world, mallory, message, customId)).toBe(
        'Only the tournament council and administrators can do that.',
      );
      expect(pressed).toEqual([world.admin().id, mallory.id]);
    });

    it('is not council through the council channel of another gamemode', async () => {
      service(world).registerAction('council_probe', { councilOnly: true, run: async () => 'done' });
      world.discord.setOverwriteManually(councilChannel(world, 'solo'), mallory.user, {
        allow: PermissionFlagsBits.ViewChannel,
      });

      const reply = await forged(
        world,
        mallory,
        statusMessage(world),
        `t:${activeTournament(world).record.id}:council_probe`,
      );

      expect(reply).toBe('Only the tournament council and administrators can do that.');
    });

    it('cannot write in the weekly channel or see the council channel, also after a restart', async () => {
      await world.restartBot();

      expect(world.discord.canSend(mallory.id, weeklyChannel(world))).toBe(false);
      expect(mallory.canSee(councilChannel(world))).toBe(false);
    });

    it('an action that throws answers politely and changes nothing', async () => {
      service(world).registerAction('broken', {
        run: async () => {
          throw new Error('boom');
        },
      });

      const reply = await forged(world, mallory, statusMessage(world), `t:${activeTournament(world).record.id}:broken`);

      expect(reply).toBe('⚠️ Something went wrong. Please try again in a moment.');
      expect(world.logs.error.join('\n')).toContain('Error handling tournament button broken');
    });
  });
});

describe('a store that fails or is slow', () => {
  let world: World;
  let alice: ScriptedPlayer;
  let message: EmulatedMessage;

  const notStored =
    '⚠️ That may not have been saved. Please try again in a moment (doing it twice does no harm); if it keeps failing, tell an administrator.';

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    alice = world.player('alice');
    message = statusMessage(world);
  });

  afterEach(() => world.dispose());

  it('a player is not told "enrolled" when the write failed, gets no DM, and a second click works', async () => {
    world.tournamentStore.failNext('updateMeta');

    const failed = await alice.click(message, 'Enrol');

    expect(failed.content).toBe(notStored);
    expect(activeTournament(world).meta.enrolments).toEqual({});
    expect(dmTexts(alice)).toEqual([]);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(statusFieldNames(message)).toContain('Enrolled (0 players, 0 teams)');

    const retried = await alice.click(message, 'Enrol');

    expect(retried.content).toBe('✅ You are enrolled in **Test Cup**.');
    expect(roster(world).in).toEqual(['alice']);
    expect(dmTexts(alice)).toEqual(['✅ You are enrolled in **Test Cup**.']);
  });

  it('when the read fails, nothing is promised either', async () => {
    world.tournamentStore.failNext('load');

    expect((await alice.click(message, 'Enrol')).content).toBe(notStored);
    expect(activeTournament(world).meta.enrolments).toEqual({});
    expect((await alice.click(message, 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
  });

  it('when the write arrived but the reply was lost: the player is told to retry, and the retry tells the truth', async () => {
    world.tournamentStore.failNext('updateMeta', { applied: true });

    const failed = await alice.click(message, 'Enrol');

    // The bot cannot know. It promises nothing; the message shows what is stored.
    expect(failed.content).toBe(notStored);
    expect(roster(world).in).toEqual(['alice']);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(statusFieldNames(message)).toContain('Enrolled (1 player, 1 team)');

    const retried = await alice.click(message, 'Enrol');
    expect(retried.content).toBe('You are already enrolled in **Test Cup**.');
    expect(activeTournament(world).meta.enrolments[alice.id]).toMatchObject({ seq: 0, signUps: 1 });
  });

  it('a failed withdrawal is not confirmed: the player is still in, and can withdraw with the next click', async () => {
    await enrol(world, [alice]);
    world.tournamentStore.failNext('updateMeta');

    expect((await alice.click(message, 'Withdraw')).content).toBe(notStored);
    expect(roster(world).in).toEqual(['alice']);

    expect((await alice.click(message, 'Withdraw')).content).toContain('You have withdrawn');
    expect(roster(world).in).toEqual([]);
  });

  it('a write that loses against another writer is repeated on the fresh state: nothing is overwritten', async () => {
    const bob = world.player('bob');
    const { record } = activeTournament(world);
    // Another writer (a second bot process, a migration script) changes the meta between the bot's read and write.
    const gate = world.tournamentStore.pause('updateMeta');
    const click = alice.click(message, 'Enrol');
    await gate.reached;
    const direct = world.tournamentStore.restart();
    const loaded = await direct.load(record.id);
    const meta = loaded!.record.meta as Record<string, unknown>;
    const changed = await direct.updateMeta(record.id, loaded!.record.metaVersion, { ...meta, marker: 'kept' });
    expect(changed.ok).toBe(true);
    gate.release();

    const reply = await click;

    expect(reply.content).toBe('✅ You are enrolled in **Test Cup**.');
    expect(activeTournament(world).meta).toMatchObject({ marker: 'kept' });
    expect(roster(world).in).toEqual(['alice']);
    // And the bot keeps working with the key it does not know.
    expect((await bob.click(message, 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
    expect(activeTournament(world).meta).toMatchObject({ marker: 'kept' });
  });

  it('a later stage changes the meta through the service: serialised with the clicks, and kept by them', async () => {
    const { record } = activeTournament(world);
    const bob = world.player('bob');
    await enrol(world, [alice]);

    const [changed] = await Promise.all([
      service(world).change(
        record.id,
        (meta) => ({ ...meta, stage2: { checkedIn: Object.keys(meta.enrolments) } }) as never,
      ),
      bob.click(message, 'Enrol'),
      alice.click(message, 'Withdraw'),
    ]);

    // It saw a consistent list, and the writes of the clicks that followed did not drop the key they do not know.
    expect((changed.meta as unknown as { stage2: unknown }).stage2).toEqual({ checkedIn: [alice.id] });
    expect(activeTournament(world).meta).toMatchObject({ stage2: { checkedIn: [alice.id] } });
    expect(roster(world).in).toEqual(['bob']);
    await world.restartBot();
    expect(activeTournament(world).meta).toMatchObject({ stage2: { checkedIn: [alice.id] } });
    expect((await alice.click(message, 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
    expect(activeTournament(world).meta).toMatchObject({ stage2: { checkedIn: [alice.id] } });
  });

  it('with a slow store, clicks queue up and are answered in order; nobody is lost', async () => {
    const players = world.players(...names(6));
    const gate = world.tournamentStore.pause('updateMeta');

    const clicks = players.map((player) => player.click(message, 'Enrol'));
    await gate.reached;
    // Nothing is stored and nobody is answered while the store hangs.
    expect(activeTournament(world).meta.enrolments).toEqual({});
    gate.release();
    const replies = await Promise.all(clicks);

    expect(replies.map((reply) => reply.content)).toEqual(Array(6).fill('✅ You are enrolled in **Test Cup**.'));
    expect(roster(world).in).toEqual(names(6));
  });

  it('with a slow store, a click was acknowledged before the store was asked', async () => {
    const gate = world.tournamentStore.pause('load');
    const interaction = new EmulatedButtonInteraction(
      world.discord,
      alice.user,
      message,
      message.button('Enrol').customId,
    );

    const click = world.interact(interaction);
    await gate.reached;

    expect(interaction.deferred).toBe(true);
    gate.release();
    expect((await click).content).toBe('✅ You are enrolled in **Test Cup**.');
  });

  it('creating is not confirmed when the store fails, leaves nothing behind, and works when repeated', async () => {
    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'again' } });
    const posts = weeklyChannel(world).history.length;
    world.tournamentStore.failNext('create');

    const failed = await createTournament(world, { name: 'Second Cup' });

    expect(failed.content).toBe(
      '⚠️ The tournament may not have been saved (the storage failed). Check with /tournament_info in a moment: if it is not there, please try again.',
    );
    expect(storedTournaments(world)).toHaveLength(1);
    expect(weeklyChannel(world).history).toHaveLength(posts);

    expect((await createTournament(world, { name: 'Second Cup' })).content).toContain('Created **Second Cup**');
    expect(weeklyChannel(world).history).toHaveLength(posts + 1);
  });

  it('cancelling is not confirmed when the decision could not be stored, and the tournament goes on', async () => {
    world.tournamentStore.failNext('updateMeta');

    const reply = await world
      .admin()
      .slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'x' } });

    expect(reply.content).toBe(
      '⚠️ The cancellation of **Test Cup** may not have been saved (the storage failed). Check with /tournament_info in a moment: if it is not cancelled, please try again.',
    );
    expect(activeTournament(world).meta.phase).toBe('registration');
    expect(weeklyChannel(world).history).toHaveLength(1);
    expect((await alice.click(message, 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
  });

  it('the bot starts with a tournament it cannot read (newer data version): it leaves it alone and says so', async () => {
    const { record } = activeTournament(world);
    await enrol(world, [alice]);
    await world.killBot();
    const direct = world.tournamentStore.restart();
    const loaded = await direct.load(record.id);
    await direct.updateMeta(record.id, loaded!.record.metaVersion, { ...(loaded!.record.meta as object), v: 99 });
    const stored = JSON.stringify(storedTournaments(world)[0]);

    await world.boot();
    await world.advance(3 * TICK_MS);

    // Not rewritten, not cancelled, no second one possible, and the queues work.
    expect(JSON.stringify(storedTournaments(world)[0])).toBe(stored);
    expect(
      world
        .channel('queuebot-alerts')
        .history.map((post) => post.content)
        .join('\n'),
    ).toContain('TOURNAMENT NOT LOADED');
    expect((await createTournament(world, { name: 'Another' })).content).toContain('already has an active tournament');
    // A click on its old message promises nothing and writes nothing.
    const reply = await staleClick(world, alice, message, `t:${record.id}:withdraw`);
    expect(reply.content).toBe(notStored);
    expect(JSON.stringify(storedTournaments(world)[0])).toBe(stored);
    await joinQueue(world.channel('duel-1v1'), [alice]);
    expect(world.playerDoc(alice)).toMatchObject({ currentQueues: ['duel_1v1'] });
  });

  it('the bot starts although the tournament store is down, and picks the tournament up when it is back', async () => {
    await enrol(world, [alice]);
    await world.killBot();

    await world.boot({
      prepareTournamentStore: (store) => {
        // Both gamemodes ask at startup: three times each for the queue block, and once in the first tick.
        for (let i = 0; i < 8; i++) store.failNext('findActiveByGamemode');
      },
    });
    expect(service(world).getActive()).toBeNull();
    await joinQueue(world.channel('duel-1v1'), [alice]);
    expect(world.playerDoc(alice)).toMatchObject({ currentQueues: ['duel_1v1'] });

    await world.advance(TICK_MS);
    expect(service(world).getActive()?.record.name).toBe('Test Cup');
    expect((await world.player('bob').click(message, 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
  });
});

describe('Discord failing', () => {
  let world: World;
  let alice: ScriptedPlayer;

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    alice = world.player('alice');
  });

  afterEach(() => world.dispose());

  it('the status message is deleted by an administrator: the next tick posts a new one, with working buttons', async () => {
    await enrol(world, [alice]);
    const old = statusMessage(world);
    world.discord.deleteMessageManually(old);

    await world.advance(TICK_MS);

    const message = statusMessage(world);
    expect(message.id).not.toBe(old.id);
    expect(weeklyChannel(world).history).toEqual([message]);
    expect(statusFieldNames(message)).toContain('Enrolled (1 player, 1 team)');
    expect((await world.player('bob').click(message, 'Enrol')).content).toBe('✅ You are enrolled in **Test Cup**.');
    // Not announced a second time.
    expect(world.channel('duel-lfg').history).toHaveLength(1);
  });

  it('the status message is deleted and somebody clicks Refresh on a copy: it is recreated at once', async () => {
    const old = statusMessage(world);
    const refreshId = old.button('Refresh').customId;
    world.discord.deleteMessageManually(old);

    const reply = await staleClick(world, alice, old, refreshId);

    expect(reply.content).toBe('The message is up to date.');
    expect(weeklyChannel(world).history).toEqual([statusMessage(world)]);
    expect(statusMessage(world).id).not.toBe(old.id);
  });

  it('a click that was on its way to the deleted message still counts', async () => {
    const old = statusMessage(world);
    const enrolId = old.button('Enrol').customId;
    world.discord.deleteMessageManually(old);

    const reply = await staleClick(world, alice, old, enrolId);

    expect(reply.content).toBe('✅ You are enrolled in **Test Cup**.');
    await world.advance(TICK_MS + MESSAGE_UPDATE_MS);
    expect(statusFieldNames(statusMessage(world))).toContain('Enrolled (1 player, 1 team)');
  });

  it('the weekly channel is deleted by an administrator: it is recreated with the status message, and admins are told', async () => {
    await enrol(world, [alice]);
    const old = weeklyChannel(world);
    world.discord.deleteChannelManually(old);

    await world.advance(TICK_MS);

    const weekly = weeklyChannel(world);
    expect(weekly.id).not.toBe(old.id);
    expect(world.textChannels('duel-weekly')).toHaveLength(1);
    expect(activeTournament(world).meta.channels.weeklyChannelId).toBe(weekly.id);
    expect(weekly.history).toEqual([statusMessage(world)]);
    expect(roster(world).in).toEqual(['alice']);
    expect(world.discord.canSend(alice.id, weekly)).toBe(false);
    expect(
      world
        .channel('queuebot-alerts')
        .history.map((post) => post.content)
        .join('\n'),
    ).toContain('TOURNAMENT CHANNEL RECREATED');
    // Once: the ticks that follow leave it alone.
    await world.advance(5 * TICK_MS);
    expect(world.textChannels('duel-weekly')).toHaveLength(1);
    expect(weekly.history).toHaveLength(1);
  });

  it('the council channel is deleted: the new one is private, and nobody is council by accident', async () => {
    const bob = world.player('bob');
    world.discord.setOverwriteManually(councilChannel(world), bob.user, { allow: PermissionFlagsBits.ViewChannel });
    world.discord.deleteChannelManually(councilChannel(world));

    // Between the deletion and the repair nobody but administrators is council.
    expect(await service(world).isCouncil(bob.id)).toBe(false);
    expect(await service(world).isCouncil(world.admin().id)).toBe(true);
    await world.advance(TICK_MS);

    expect(bob.canSee(councilChannel(world))).toBe(false);
    expect(await service(world).isCouncil(bob.id)).toBe(false);
    expect(alice.canSee(councilChannel(world))).toBe(false);
  });

  it('the voice channels are deleted: they come back', async () => {
    world.discord.deleteChannelManually(world.voiceChannel('Weekly Lounge', 'Duel Arena'));
    world.discord.deleteChannelManually(world.voiceChannel('Weekly Council', 'Duel Arena'));

    await world.advance(TICK_MS);

    expect(world.voiceChannel('Weekly Lounge', 'Duel Arena').connectableBy(alice.user)).toBe(true);
    expect(world.voiceChannel('Weekly Council', 'Duel Arena').connectableBy(alice.user)).toBe(false);
    expect(activeTournament(world).meta.channels).toMatchObject({
      loungeVoiceId: world.voiceChannel('Weekly Lounge', 'Duel Arena').id,
      councilVoiceId: world.voiceChannel('Weekly Council', 'Duel Arena').id,
    });
  });

  it('creating the channel again fails too: the administrators are told and the next tick tries again', async () => {
    world.discord.deleteChannelManually(weeklyChannel(world));
    world.discord.failNext('channels.create');

    await world.advance(TICK_MS);
    expect(world.textChannels('duel-weekly')).toHaveLength(0);
    expect(world.logs.error.join('\n')).toContain('could not repair the deleted channel duel-weekly');

    await world.advance(TICK_MS);
    expect(world.textChannels('duel-weekly')).toHaveLength(1);
    expect(weeklyChannel(world).history).toHaveLength(1);
  });

  it('an edit of the status message fails: the next change shows the right state', async () => {
    const [bob] = world.players('bob');
    world.discord.failNext('message.edit');
    await enrol(world, [alice]);
    await world.advance(MESSAGE_UPDATE_MS);

    await enrol(world, [bob]);
    await world.advance(MESSAGE_UPDATE_MS);

    expect(statusFieldNames(statusMessage(world))).toContain('Enrolled (2 players, 2 teams)');
  });
});
