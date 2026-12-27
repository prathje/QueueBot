/**
 * Check-in around the advertised start: it opens before it and closes after it, when the teams are drawn. The reminders
 * that go with it, and the two parts of the map pool: proposals before check-in, votes during it.
 */
import { GamemodeConfig } from '../../src/types';
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, decide, openMenu, postWith, undo } from './council_helpers';
import {
  activeTournament,
  checkIn,
  CHECKIN_AT,
  coreState,
  createTournament,
  dmTexts,
  drawsAt,
  enrol,
  FIRST_MATCHES_AT,
  lastTournament,
  liveMatches,
  MINUTE,
  playToEnd,
  startNow,
  START_AT,
  statusFields,
  statusMessage,
  TICK_MS,
  weeklyChannel,
  withdraw,
} from './tournament_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import { advanceTo, startWithOneVote } from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];
const NAMES = ['ann', 'bob', 'cat', 'dan', 'eve'];

const withTournament = (tournament: GamemodeConfig['tournament']): GamemodeConfig[] =>
  TEST_GAMEMODES.map((mode) => (mode.id === 'duel' ? { ...mode, tournament } : mode));
const begin = async (names = NAMES, options = {}, tournament: GamemodeConfig['tournament'] = {}): Promise<void> => {
  world = await startWithOneVote({ gamemodes: withTournament(tournament) });
  players = world.players(...names);
  await createTournament(world, { name: 'Test Cup', team_size: 1, rated: false, ...options });
  await enrol(world, players);
};
const id = (): string => activeTournament(world).record.id;
const press = (player: ScriptedPlayer, action: string): Promise<InteractionResult> =>
  player.sendClick(statusMessage(world), `t:${id()}:${action}`);
const pick = (player: ScriptedPlayer, action: string, ...values: string[]): Promise<InteractionResult> =>
  player.sendSelect(statusMessage(world), `t:${id()}:${action}`, values);
const phase = (): string => lastTournament(world).meta.phase;
const playing = (): string[] =>
  coreState(lastTournament(world))
    .teams.flatMap((team) => team.players)
    .map((playerId) => world.playerById(playerId).name)
    .sort();
/** The reminders a player got: not the DM that check-in is open or that the start moved. */
const reminders = (player: ScriptedPlayer): string[] =>
  dmTexts(player).filter((text) => /^(⏰|🚨)/u.test(text) && !text.includes('now starts'));

afterEach(() => world.dispose());

describe('the window', () => {
  it('opens 15 minutes before the start, and a player who arrives at the advertised time still plays', async () => {
    await begin();
    await advanceTo(world, CHECKIN_AT - 1000);
    expect((await press(players[0], 'checkin')).content).toContain('opens');
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    expect(phase()).toBe('checkin');
    await checkIn(world, players.slice(0, 3));
    await advanceTo(world, START_AT + 2 * MINUTE);
    expect(phase()).toBe('checkin');
    expect((await players[3].click(statusMessage(world), 'Check in')).content).toContain('You are checked in');
    // Also the sign-up is open until then.
    const late = world.player('late');
    await enrol(world, [late]);
    await checkIn(world, [late]);
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS + MESSAGE_UPDATE_MS);
    expect(phase()).toBe('running');
    expect(playing()).toEqual(['ann', 'bob', 'cat', 'dan', 'late']);
    expect(liveMatches(world).length).toBeGreaterThan(0);
    expect(world.logs.error).toEqual([]);
  });

  it('attack: a check-in a second before the end counts over a slow store, one a second after it never does', async () => {
    await begin();
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players.slice(0, 4));
    // The last tick before the end has run; the click below is stored slowly.
    await advanceTo(world, FIRST_MATCHES_AT - 1000);
    const gate = world.tournamentStore.pause('updateMeta');
    const inTime = press(players[4], 'checkin');
    await gate.reached;
    await world.advance(2000);
    const tooLate = press(world.player('mallory'), 'checkin');
    const enrolling = press(world.player('mallory'), 'enrol');
    await world.advance(1000);
    gate.release();
    expect((await inTime).content).toContain('You are checked in');
    for (const answer of [await tooLate, await enrolling]) expect(answer.content).toMatch(/closed|running|Enrol first/);
    await world.advance(2 * TICK_MS);
    expect(playing()).toEqual([...NAMES].sort());
  });

  it('checkin_minutes 0: check-in opens at the start itself', async () => {
    await begin(NAMES, { checkin_minutes: 0, grace_minutes: 10 });
    await advanceTo(world, START_AT - 1000);
    expect(phase()).toBe('registration');
    await advanceTo(world, START_AT + TICK_MS);
    expect(phase()).toBe('checkin');
    await checkIn(world, players);
    await advanceTo(world, START_AT + 10 * MINUTE + TICK_MS);
    expect(phase()).toBe('running');
  });

  it('a check-in of no length, and numbers out of range, are refused', async () => {
    world = await World.start();
    const create = async (options: Record<string, number>): Promise<string> =>
      (
        await world.admin().slash('tournament_create', {
          in: weeklyChannel(world),
          force: true,
          options: { start: '2026-01-17 19:30', ...options },
        })
      ).content;
    expect(await create({ checkin_minutes: 0, grace_minutes: 0 })).not.toContain('Created');
    expect(await create({ grace_minutes: 31 })).not.toContain('Created');
    expect(await create({ grace_minutes: -1 })).not.toContain('Created');
    expect(await create({ grace_minutes: 1.5 })).not.toContain('Created');
    expect(world.tournamentData.tournaments.size).toBe(0);
  });

  it('comes from the config of the gamemode', async () => {
    await begin(NAMES, {}, { checkinMinutes: 20, startGraceMinutes: 8 } as GamemodeConfig['tournament']);
    expect(activeTournament(world).meta).toMatchObject({
      checkinOpensAt: START_AT - 20 * MINUTE,
      checkinMinutes: 20,
      graceMinutes: 8,
    });
  });

  it('a tournament from before this change starts at its start, as it was announced', async () => {
    await begin();
    const stored = world.tournamentData.tournaments.get(id())!;
    const record = JSON.parse(stored.record);
    await world.killBot();
    delete record.meta.graceMinutes;
    stored.record = JSON.stringify(record);
    await world.boot();
    await advanceTo(world, CHECKIN_AT + TICK_MS + MESSAGE_UPDATE_MS);
    expect(JSON.stringify(statusMessage(world).embed)).not.toContain('First matches');
    await checkIn(world, players);
    await advanceTo(world, START_AT + TICK_MS);
    expect(phase()).toBe('running');
  });

  it('the council changes how long check-in goes on after the start, and another member undoes it', async () => {
    await begin();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await decide(world, judge, 'Settings', ['grace', '=12']);
    expect(drawsAt(world)).toBe(START_AT + 12 * MINUTE);
    await undo(world, deputy, postWith(world, 'set the time to check in'));
    expect(drawsAt(world)).toBe(FIRST_MATCHES_AT);
    // Too late to take it all away: check-in never closes at once.
    await advanceTo(world, START_AT + MINUTE);
    const panel = await openMenu(world, judge, 'Settings', 'grace', '=0');
    expect(panel.content).toContain('That does not work');
    expect(drawsAt(world)).toBe(FIRST_MATCHES_AT);
  });

  it.each([true, false])('a restart (killed: %s) within the time after the start changes nothing', async (kill) => {
    await begin();
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players.slice(0, 4));
    await advanceTo(world, START_AT + MINUTE);
    await world.restartBot({ kill });
    expect(phase()).toBe('checkin');
    await checkIn(world, players.slice(4));
    await advanceTo(world, FIRST_MATCHES_AT + 2 * TICK_MS);
    expect(playing()).toEqual([...NAMES].sort());
    expect(lastTournament(world).meta.startAt).toBe(START_AT);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('down over all of check-in: the start moves, and the time after it with it', async () => {
    await begin();
    await advanceTo(world, CHECKIN_AT - MINUTE);
    await world.killBot();
    await world.advance(FIRST_MATCHES_AT + MINUTE - Date.now());
    await world.boot();
    await world.advance(MESSAGE_UPDATE_MS);
    const { meta } = activeTournament(world);
    expect(meta).toMatchObject({ phase: 'checkin', checkin: { postponements: 1 }, graceMinutes: 5 });
    expect(drawsAt(world) - Date.now()).toBeGreaterThanOrEqual(10 * MINUTE);
    await checkIn(world, players);
    await advanceTo(world, drawsAt(world) + TICK_MS);
    expect(phase()).toBe('running');
  });
});

describe('the reminders', () => {
  it('60, 30 and 15 minutes before for everybody; then only who has not checked in, the last a minute before the end', async () => {
    await begin([...NAMES, 'fay']);
    const [ann, bob, cat] = players;
    const seen: Array<[number, string[]]> = [];
    const watch = async (at: number): Promise<void> => {
      await advanceTo(world, START_AT + at * MINUTE + TICK_MS + 2000);
      seen.push([
        at,
        players
          .filter((player) => reminders(player).length + opened(player) > (counts.get(player) ?? 0))
          .map((p) => p.name),
      ]);
      for (const player of players) counts.set(player, reminders(player).length + opened(player));
    };
    const opened = (player: ScriptedPlayer): number =>
      dmTexts(player).filter((text) => text.includes('Check-in is open')).length;
    const counts = new Map<ScriptedPlayer, number>();
    const all = players.map((player) => player.name);
    await watch(-62);
    await watch(-60);
    await watch(-30);
    await watch(-15);
    await checkIn(world, [ann]);
    await watch(-10);
    await watch(-5);
    await checkIn(world, [bob]);
    await watch(0);
    await checkIn(world, [cat]);
    await watch(2);
    await watch(4);
    const without = (...names: string[]) => all.filter((name) => !names.includes(name));
    expect(seen).toEqual([
      [-62, []],
      [-60, all],
      [-30, all],
      [-15, all],
      [-10, []],
      [-5, without('ann')],
      [0, without('ann', 'bob')],
      [2, without('ann', 'bob', 'cat')],
      [4, without('ann', 'bob', 'cat')],
    ]);
    // 15 minutes before is the DM that check-in is open, not a second one beside it.
    expect(reminders(ann)).toHaveLength(2);
    expect(reminders(ann)[0]).toMatch(
      new RegExp(`https://discord.com/channels/\\d+/${weeklyChannel(world).id}/${statusMessage(world).id}$`),
    );
    const last = reminders(players[5]);
    expect(last).toHaveLength(6);
    expect(last[5]).toContain('Last call');
    expect(last[5]).toContain(`<t:${FIRST_MATCHES_AT / 1000}:R>`);
  });

  it('nothing is sent twice over restarts, and what passed while the bot was down is left out, not sent in a burst', async () => {
    await begin();
    await advanceTo(world, START_AT - 60 * MINUTE + TICK_MS);
    await world.restartBot({ kill: true });
    await world.restartBot();
    await world.advance(3 * TICK_MS);
    expect(reminders(players[0])).toHaveLength(1);
    await world.killBot();
    await world.advance(START_AT - 25 * MINUTE - Date.now());
    await world.boot();
    await world.advance(3 * TICK_MS);
    expect(reminders(players[0])).toHaveLength(1);
    await advanceTo(world, START_AT - 5 * MINUTE + TICK_MS);
    await world.restartBot({ kill: true });
    await world.advance(2 * TICK_MS);
    expect(reminders(players[0])).toHaveLength(2);
  });

  it('follow a start that is moved: a moment that comes again is about another time, and is told again', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    await advanceTo(world, START_AT - 58 * MINUTE);
    expect(reminders(players[0])).toHaveLength(1);
    const { meta } = activeTournament(world);
    expect(meta.startAt).toBe(START_AT);
    await decide(world, judge, 'Move the start', ['=2026-01-17 21:00']);
    const moved = activeTournament(world).meta.startAt;
    expect(moved).toBe(START_AT + 90 * MINUTE);
    await advanceTo(world, START_AT - 29 * MINUTE);
    expect(reminders(players[0])).toHaveLength(1);
    await advanceTo(world, moved - 60 * MINUTE + TICK_MS);
    expect(reminders(players[0])).toHaveLength(2);
  });

  it('moments that a tournament does not have are left out', async () => {
    await begin(NAMES, { grace_minutes: 0 });
    await startNow(world, 20);
    await advanceTo(world, activeTournament(world).meta.startAt - 16 * MINUTE);
    expect(reminders(players[0])).toEqual([]);
    await advanceTo(world, drawsAt(world) - 1000);
    // 15 and 5 minutes before, and the last call; nothing at or after the start, when it is over.
    expect(reminders(players[0])).toHaveLength(3);
    expect(reminders(players[0])[2]).toContain('Last call');
  });

  it('closed DMs and a player who withdrew are passed over silently', async () => {
    await begin();
    players[0].user.dmsOpen = false;
    await withdraw(world, players[1]);
    await advanceTo(world, START_AT - 59 * MINUTE);
    expect(reminders(players[0])).toEqual([]);
    expect(reminders(players[1])).toEqual([]);
    expect(reminders(players[2])).toHaveLength(1);
    expect(world.logs.error).toEqual([]);
  });

  it('64 players and a slow Discord: check-in is answered while the DMs go out, and everybody gets one', async () => {
    await begin(Array.from({ length: 64 }, (_, n) => `p${n + 1}`));
    await advanceTo(world, CHECKIN_AT + 2 * TICK_MS);
    await advanceTo(world, START_AT - 5 * MINUTE - 1000);
    const gate = world.discord.pause('user.send');
    await world.advance(TICK_MS + 1000);
    await gate.reached;
    const answer = await press(players[63], 'checkin');
    expect(answer.content).toContain('You are checked in');
    gate.release();
    await world.advance(TICK_MS);
    const late = players.map((player) => reminders(player).filter((text) => text.includes('not checked in')).length);
    // The one who checked in meanwhile is not told to any more.
    expect(late).toEqual([...Array(63).fill(1), 0]);
  });
});

describe('the maps', () => {
  const MAPS = ['ctf_one', 'dm_two', 'ctf_three'];

  it('are proposed until check-in opens and voted while it is open, by who has checked in', async () => {
    await begin();
    const [ann, bob, cat, dan] = players;
    expect((await pick(ann, 'mv', 'ctf_one')).content).toMatch(/Voting is open while check-in is/);
    for (const [n, map] of MAPS.entries())
      expect((await pick(players[n], 'mp', map)).content).toContain('You proposed');
    expect(statusFields(statusMessage(world)).Maps).toContain('**Proposals** until');
    expect(activeTournament(world).meta.mapVote?.votes).toEqual({});

    await advanceTo(world, CHECKIN_AT + TICK_MS + MESSAGE_UPDATE_MS);
    expect(statusFields(statusMessage(world)).Maps).toContain('**Voting** until');
    expect((await pick(dan, 'mp', 'dm_one')).content).toContain('until check-in opened');
    expect((await press(dan, 'mm')).content).toContain('Check in first');
    expect((await pick(dan, 'mv', 'ctf_one')).content).toContain('Check in first');

    await checkIn(world, players);
    for (const player of [ann, bob, cat, dan]) await pick(player, 'mv', ...MAPS);
    // Without cat's and dan's votes nothing changes in the pool, but the count says who is there.
    await press(cat, 'uncheck');
    await withdraw(world, dan);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(statusFields(statusMessage(world)).Maps).toContain('` 2`');
    await press(cat, 'checkin');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(statusFields(statusMessage(world)).Maps).toContain('` 3`');
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS);
    expect(lastTournament(world).meta.run?.mapPool).toEqual(MAPS);
  });

  it('attack: proposing in the second after check-in was due to open, before the tick, is too late', async () => {
    await begin();
    await advanceTo(world, CHECKIN_AT - 1);
    expect((await pick(players[0], 'mp', 'ctf_one')).content).toContain('You proposed');
    await world.advance(1);
    expect((await pick(players[1], 'mp', 'dm_two')).content).toContain('until check-in opened');
    expect(activeTournament(world).meta.mapVote?.proposals).toHaveLength(1);
  });

  it('attack: votes of those who take their check-in back, or are taken out, choose nothing', async () => {
    await begin([...NAMES, 's1', 's2', 's3']);
    for (const [n, map] of MAPS.entries()) await pick(players[n], 'mp', map);
    await pick(players[5], 'mp', 'dm_one');
    const socks = players.slice(5);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players);
    for (const player of players.slice(0, 1)) await pick(player, 'mv', ...MAPS);
    for (const sock of socks) await pick(sock, 'mv', 'dm_one');
    await press(socks[0], 'uncheck');
    await withdraw(world, socks[1]);
    await decide(world, appoint(world, 'judge'), 'Players & teams', ['s3', 'Remove: banned']);
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS);
    expect(lastTournament(world).meta.run?.mapPool).toEqual(MAPS);
  });

  it('a start moved back into registration opens the proposals again without votes; undo brings the votes back', async () => {
    await begin();
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    await pick(players[0], 'mp', 'ctf_one');
    await startNow(world, 60);
    await checkIn(world, players);
    await pick(players[0], 'mv', 'ctf_one');
    await undo(world, judge, postWith(world, 'moved the start'));
    expect(activeTournament(world).meta.phase).toBe('registration');
    expect(activeTournament(world).meta.mapVote?.votes).toEqual({});
    expect((await pick(players[1], 'mp', 'dm_two')).content).toContain('You proposed');
    await undo(world, deputy, postWith(world, /^.*undid/));
    const { meta } = activeTournament(world);
    expect(meta.phase).toBe('checkin');
    expect(meta.mapVote).toMatchObject({ votes: { [players[0].id]: ['ctf_one'] } });
    expect(meta.mapVote?.proposals).toHaveLength(2);
  });
});

describe('the council moves the start while check-in is open', () => {
  const meta = () => activeTournament(world).meta;
  const checkedIn = (): string[] =>
    players.filter(({ id: playerId }) => meta().enrolments[playerId].checkedInAt != null).map(({ name }) => name);
  const about = (player: ScriptedPlayer, text: string): number =>
    dmTexts(player).filter((dm) => dm.includes(text)).length;
  let judge: ScriptedPlayer;
  const open = async (): Promise<void> => {
    await begin();
    judge = appoint(world, 'judge');
    await pick(players[0], 'mp', 'ctf_one');
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players.slice(0, 3));
    await pick(players[0], 'mv', 'ctf_one');
  };

  it('to another day: it closes, opens 15 minutes before the new start, and everybody is told once', async () => {
    await open();
    const panel = await openMenu(world, judge, 'Move the start', '=2026-01-18 19:30');
    const moved = START_AT + 24 * 60 * MINUTE;
    expect(panel.content).toContain(`Check-in closes now** and opens again <t:${(moved - 15 * MINUTE) / 1000}:f>`);
    expect(panel.content).toMatch(/not any more then: (<@\d+> ?){3}\n/);
    expect(panel.content).toContain('The vote on the maps closes with it');
    expect(panel.content).toContain('Undo restores the old start, the check-ins and the votes');
    await judge.click(panel.message!, 'Confirm');
    expect(meta()).toMatchObject({ phase: 'registration', startAt: moved, checkinOpensAt: moved - 15 * MINUTE });
    expect(meta().mapVote).toMatchObject({ votes: {}, proposals: [{ map: 'ctf_one' }] });
    expect(checkedIn()).toEqual([]);
    expect(dmTexts(players[0]).at(-1)).toContain('You have to check in again');
    expect(dmTexts(players[4]).at(-1)).not.toContain('again');
    expect(weeklyChannel(world).history.some((post) => post.content.includes('also who has already'))).toBe(true);
    // The two parts of the map pool follow check-in.
    expect((await pick(players[0], 'mv', 'ctf_one')).content).toContain('Voting is open while check-in is');
    expect((await pick(players[1], 'mp', 'dm_two')).content).toContain('You proposed');
    expect((await press(players[0], 'checkin')).content).toContain('opens');

    await world.restartBot({ kill: true });
    await advanceTo(world, moved - 16 * MINUTE);
    expect(phase()).toBe('registration');
    expect(players.map((player) => about(player, 'Check-in is open'))).toEqual([1, 1, 1, 1, 1]);
    await advanceTo(world, moved - 15 * MINUTE + TICK_MS);
    expect(phase()).toBe('checkin');
    expect(checkedIn()).toEqual([]);
    expect(players.map((player) => about(player, 'Check-in is open'))).toEqual([2, 2, 2, 2, 2]);
    await checkIn(world, players.slice(1));
    await advanceTo(world, moved + 5 * MINUTE + TICK_MS);
    expect(playing()).toEqual(['bob', 'cat', 'dan', 'eve']);
    // For each of the two starts those of its own: 60 and 30 minutes before, and what came up to the move or the check-in.
    expect(players.map((player) => reminders(player).length)).toEqual([8, 4, 4, 4, 4]);
    expect(world.logs.error).toEqual([]);
  });

  it('undo: check-in is open again with the check-ins and votes, also of who was removed and is back', async () => {
    await open();
    await decide(world, judge, 'Players & teams', ['bob', 'Remove: banned']);
    await decide(world, judge, 'Move the start', ['=+1440']);
    await decide(world, judge, 'Move the start', ['=+60']);
    await undo(world, judge, postWith(world, /removed .* from the sign-up list/));
    expect(checkedIn()).toEqual([]);
    // The older move first: the newer one still stands.
    const posts = ['m2', 'm3'];
    for (const event of posts) {
      const panel = await judge.slash('tournament_undo', {
        in: world.channel('duel-weekly-council'),
        options: { event },
      });
      if (event === 'm3') expect(panel.content).toContain('Check-in is open again then, with the check-ins');
      await judge.click(panel.message!, 'Confirm');
    }
    expect(meta()).toMatchObject({ phase: 'checkin', startAt: START_AT, checkinOpensAt: CHECKIN_AT });
    expect(checkedIn()).toEqual(['ann', 'bob', 'cat']);
    expect(meta().mapVote?.votes).toEqual({ [players[0].id]: ['ctf_one'] });
    // The undo undone: closed again, and taking that back brings them back once more.
    await undo(world, judge, postWith(world, /undid `m3`/));
    expect(phase()).toBe('registration');
    expect(checkedIn()).toEqual([]);
    await undo(world, judge, postWith(world, /the undo of `m3`/));
    expect(checkedIn()).toEqual(['ann', 'bob', 'cat']);
    await checkIn(world, [players[3]]);
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS);
    expect(playing()).toEqual(['ann', 'bob', 'cat', 'dan']);
  });

  it('by a few minutes, so that check-in would be open already: it stays open, and so do check-ins and votes', async () => {
    await open();
    await advanceTo(world, START_AT - 5 * MINUTE);
    const panel = await openMenu(world, judge, 'Move the start', '=+10');
    expect(panel.content).toContain('Check-in stays open; who has checked in stays checked in.');
    await judge.click(panel.message!, 'Confirm');
    expect(phase()).toBe('checkin');
    expect(checkedIn()).toEqual(['ann', 'bob', 'cat']);
    expect(meta().mapVote?.votes).toEqual({ [players[0].id]: ['ctf_one'] });
    // Again: check-in still opens 15 minutes before a start, not as long as it is open by now.
    await decide(world, judge, 'Move the start', ['=+120']);
    expect(meta().checkinOpensAt).toBe(START_AT + 115 * MINUTE);
    expect(phase()).toBe('registration');
  });

  it('shown before check-in opened and confirmed after: it is asked again, now that somebody has something to lose', async () => {
    await begin();
    judge = appoint(world, 'judge');
    await advanceTo(world, CHECKIN_AT - MINUTE);
    const panel = await openMenu(world, judge, 'Move the start', '=+1440');
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players);
    expect((await judge.click(panel.message!, 'Confirm')).content).toContain('Nothing was changed');
    expect(checkedIn()).toHaveLength(5);
  });
});

describe('the council checks players in and out', () => {
  const status = (player: ScriptedPlayer) => activeTournament(world).meta.enrolments[player.id];

  it('like the button of the player: with a post and an undo, and the player is told', async () => {
    await begin([...NAMES, 'fay']);
    const [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
    // Before check-in is open there is nothing to check in.
    expect((await openMenu(world, judge, 'Players & teams', 'ann')).message!.selects[0].options).toHaveLength(2);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players.slice(0, 4));

    await decide(world, judge, 'Players & teams', ['eve', 'Check in']);
    expect(status(players[4]).checkedInAt).toEqual(expect.any(Number));
    expect(dmTexts(players[4]).at(-1)).toContain('The council has checked you in');
    await decide(world, judge, 'Players & teams', ['ann', 'Take the check-in back']);
    expect(status(players[0]).checkedInAt).toBeUndefined();
    expect(dmTexts(players[0]).at(-1)).toContain('taken back your check-in');

    await undo(world, deputy, postWith(world, 'took the check-in of'));
    expect(status(players[0]).checkedInAt).toEqual(expect.any(Number));
    await undo(world, deputy, postWith(world, `checked ${players[4].mention} in`));
    expect(status(players[4]).checkedInAt).toBeUndefined();
    // They can do it themselves all the same.
    await checkIn(world, [players[4]]);
    await decide(world, judge, 'Players & teams', ['dan', 'Take the check-in back']);
    await checkIn(world, [players[3]]);
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS);
    expect(playing()).toEqual([...NAMES].sort());
  });

  it('keeps the order of the sign-ups: who waits is checked in and still waits, unless somebody is missing', async () => {
    const names = Array.from({ length: 10 }, (_, n) => `p${n + 1}`);
    await begin(names, { team_size: 2 }, { settings: { base: { maxTeams: 4 } } });
    const judge = appoint(world, 'judge');
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players.slice(0, 7));
    await decide(world, judge, 'Players & teams', ['p10', 'Check in']);
    await checkIn(world, [players[8]]);
    expect(status(players[9]).status).toBe('waitlisted');
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS);
    // p8 is missing: p9 signed up before p10.
    expect(playing()).toEqual([...names.slice(0, 7), 'p9'].sort());
    expect(coreState(lastTournament(world)).standby).toEqual([players[9].id]);
  });

  it('attack: a player presses the buttons of the council, and a decision that is confirmed too late does nothing', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(world, players.slice(1));
    const mallory = players[0];
    const panel = await openMenu(world, judge, 'Players & teams', 'ann', 'Check in');
    const before = JSON.stringify(activeTournament(world).meta);
    for (const { customId } of panel.message!.buttons) {
      await mallory.sendClick(statusMessage(world), customId!);
    }
    expect((await press(mallory, 'c_people')).content).toMatch(/council/i);
    expect(JSON.stringify(activeTournament(world).meta)).toBe(before);
    // The player was faster; then the menu says so instead of doing it again.
    await checkIn(world, [mallory]);
    expect((await judge.click(panel.message!, 'Confirm')).content).toContain('Nothing was changed');
    const late = await openMenu(world, judge, 'Players & teams', 'bob', 'Take the check-in back');
    await advanceTo(world, FIRST_MATCHES_AT);
    expect((await judge.click(late.message!, 'Confirm')).content).toContain('Nothing was changed');
    await world.advance(TICK_MS);
    expect(playing()).toEqual([...NAMES].sort());
  });
});
