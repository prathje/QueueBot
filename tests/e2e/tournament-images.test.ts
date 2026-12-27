/**
 * The pictures in the status message: what goes into them, when they are uploaded, and what is shown without them.
 * The drawing is `world.images`, a fake that records its inputs; the last tests use the real canvas.
 */
import { RegistrationEntry, tournamentImagesAvailable } from '../../src/tournament/image';
import { EmulatedUpload, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  activeTournament,
  checkIn,
  CLOSE_MS,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  liveMatches,
  MINUTE,
  passStart,
  playMatch,
  playToEnd,
  roster,
  runTournament,
  startNow,
  statusFieldNames,
  statusMessage,
  TICK_MS,
  weeklyChannel,
  withdraw,
} from './tournament_helpers';
import { weeklyGamemodes } from './weekly_helpers';

/** Long enough for a change to be drawn and uploaded. */
const UPLOAD_MS = 3 * 1000;
const WINDOW_MS = 2 * MINUTE;
const MAX_PER_WINDOW = 6;
const PAIRS = { name: 'Test Cup', team_size: 2 };
const ONES = { name: 'Test Cup', team_size: 1 };
const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);

let world: World;

beforeEach(async () => {
  world = await World.start();
});

afterEach(() => world.dispose());

const uploadsTo = (messageId: string): EmulatedUpload[] =>
  world.discord.uploads.filter((upload) => upload.message.id === messageId);
const uploads = (): EmulatedUpload[] => uploadsTo(statusMessage(world).id);
const list = () => world.images.registrations.at(-1)!;
const rows = (entries: Array<string | RegistrationEntry> | undefined): string[] =>
  (entries ?? []).map((entry) => (typeof entry === 'string' ? entry : entry.name));

/** The highest number of uploads within any window of WINDOW_MS. */
function busiest(all: EmulatedUpload[]): number {
  return Math.max(0, ...all.map(({ at }) => all.filter((other) => other.at >= at && other.at < at + WINDOW_MS).length));
}

/** Every text with a time of day in it, anywhere in the input of a picture. */
function timeTexts(value: unknown): string[] {
  if (typeof value === 'string') return /\d\d?:\d\d/.test(value) ? [value] : [];
  if (value && typeof value === 'object') return Object.values(value).flatMap(timeTexts);
  return [];
}

describe('the picture of the sign-ups', () => {
  it('lists the players and the waitlist in order', async () => {
    await createTournament(world, PAIRS);
    await enrol(world, world.players(...names(9)));
    await world.advance(UPLOAD_MS);
    expect(rows(list().enrolled)).toEqual(names(8));
    expect(rows(list().waitlist)).toEqual(['p9']);
    expect(list()).toMatchObject({ title: 'Test Cup', status: 'REGISTRATION OPEN', enrolledTitle: 'ENROLLED PLAYERS' });
    expect(list().layoutPreview).toMatch(/^4 teams · round robin, 3 rounds \+ final/);

    await withdraw(world, world.player('p1'));
    await world.advance(UPLOAD_MS + 5000);
    expect(rows(list().enrolled)).toEqual([...names(9).slice(1)]);
    expect(rows(list().waitlist)).toEqual([]);
  });

  it('has a hint that is true at every boundary', async () => {
    await world.dispose();
    world = await World.start({
      gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxTeams: 5 } } } }],
    });
    await createTournament(world, PAIRS);
    const hints: Record<number, string | undefined> = {};
    const players = world.players(...names(11));
    for (let count = 0; count <= 11; count++) {
      if (count > 0) await enrol(world, [players[count - 1]]);
      await world.advance(WINDOW_MS);
      hints[count] = list().hint;
    }
    expect(hints).toMatchObject({
      0: '8 more players needed for 4 teams',
      7: '1 more player needed for 4 teams',
      8: '2 more players unlock another team',
      9: '1 more player unlocks another team',
      10: 'all 5 teams are full, new sign-ups wait',
      11: 'all 5 teams are full, new sign-ups wait',
    });
    expect(rows(list().waitlist)).toEqual(['p11']);
  });

  it('comes with the planned bracket once there are enough teams, and without it before and after', async () => {
    await createTournament(world, ONES);
    const players = world.players(...names(4));
    await enrol(world, players.slice(0, 3));
    await world.advance(UPLOAD_MS);
    expect(world.images.plans).toEqual([]);
    expect(statusMessage(world).fileNames).toEqual(['sign-ups.png']);
    expect(list().layoutPreview).toBe('At least 4 teams are needed');

    await enrol(world, [players[3]]);
    await world.advance(UPLOAD_MS + 5000);
    expect(world.images.plans.at(-1)).toMatchObject({ title: 'Test Cup' });
    expect(statusMessage(world).fileNames).toEqual(['sign-ups.png', 'planned-bracket.png']);

    await withdraw(world, players[0]);
    await world.advance(UPLOAD_MS + 5000);
    expect(statusMessage(world).fileNames).toEqual(['sign-ups.png']);
  });

  it('shows during check-in who has checked in', async () => {
    await createTournament(world, ONES);
    const players = world.players(...names(4));
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, [players[1]]);
    await world.advance(UPLOAD_MS + 5000);
    expect(list().status).toBe('CHECK-IN OPEN');
    expect(list().hint).toMatch(/^1 of 4 checked in/);
    expect(list().enrolled.map((entry) => (entry as RegistrationEntry).detail)).toEqual([
      'not checked in yet',
      'checked in',
      'not checked in yet',
      'not checked in yet',
    ]);
  });
});

describe('the message around the pictures', () => {
  it('keeps the essentials and leaves the lists to the picture', async () => {
    await createTournament(world, PAIRS);
    await enrol(world, world.players(...names(9)));
    await world.advance(UPLOAD_MS);
    const message = statusMessage(world);
    expect(message.embed?.description).toContain('**Start:** <t:');
    expect(message.embed?.description).toContain('**Phase:** 🟢');
    expect(statusFieldNames(message)).toEqual([
      'Format',
      'Players',
      'Maps (the first 5 are played)',
      'Council election (3 seats, 3 votes needed)',
      'To run',
    ]);
    expect(message.buttons.map((button) => button.label)).toContain('Enrol');
  });

  it('shows the live overview while running: one upload per result, none without one', async () => {
    const players = world.players(...names(4));
    await runTournament(world, players, { options: ONES });
    await world.advance(UPLOAD_MS);
    const message = statusMessage(world);
    expect(message.fileNames).toEqual(['tournament.png']);

    let before = uploads().length;
    await world.advance(3 * TICK_MS);
    expect(uploads()).toHaveLength(before);

    for (const match of liveMatches(world)) {
      before = uploads().length;
      await playMatch(world, match, 'red');
      await world.advance(UPLOAD_MS + 5000);
      expect(uploads()).toHaveLength(before + 1);
      const { state } = world.images.overviews.at(-1)!;
      expect(state.encounters[match.encounterId].games[0].result).toBeTruthy();
    }
  });

  it('is replaced, not added to: the message never has more than the current pictures', async () => {
    await createTournament(world, ONES);
    for (const player of world.players(...names(6))) {
      await enrol(world, [player]);
      await world.advance(30 * 1000);
    }
    expect(uploads().length).toBeGreaterThan(3);
    expect(statusMessage(world).fileNames).toEqual(['sign-ups.png', 'planned-bracket.png']);
    expect(statusMessage(world).files[0].data.toString()).toBe(`registration ${world.images.registrations.length}`);
  });

  it('is left alone while nothing changes, tick after tick', async () => {
    await createTournament(world, ONES);
    await enrol(world, world.players('p1'));
    await world.advance(UPLOAD_MS);
    const before = uploads().length;
    const edits = world.discord.calls.filter((call) => call === 'message.edit').length;
    await world.advance(60 * MINUTE);
    expect(uploads()).toHaveLength(before);
    expect(world.discord.calls.filter((call) => call === 'message.edit')).toHaveLength(edits);
  });

  it('a storm of sign-ups is one upload with everybody in it', async () => {
    await createTournament(world, ONES);
    await world.advance(MINUTE);
    const before = uploads().length;
    const message = statusMessage(world);
    await Promise.all(world.players(...names(50)).map((player) => player.click(message, 'Enrol')));
    await world.advance(UPLOAD_MS);
    expect(uploads()).toHaveLength(before + 1);
    expect(list().enrolled).toHaveLength(50);
    await world.advance(MINUTE);
    expect(uploads()).toHaveLength(before + 1);
  });

  it('a restart attaches to the message and replaces the picture; no second message', async () => {
    await createTournament(world, ONES);
    await enrol(world, world.players(...names(4)));
    await world.advance(UPLOAD_MS);
    const message = statusMessage(world);
    for (const kill of [false, true]) {
      await world.restartBot({ kill });
      await world.advance(UPLOAD_MS);
      expect(weeklyChannel(world).history).toEqual([message]);
      expect(message.fileNames).toEqual(['sign-ups.png', 'planned-bracket.png']);
      expect(rows(list().enrolled)).toEqual(names(4));
    }
  });

  it('a cancelled tournament has no picture any more', async () => {
    await createTournament(world, ONES);
    await world.advance(UPLOAD_MS);
    const message = statusMessage(world);
    expect(message.fileNames).toHaveLength(1);
    await world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'x' } });
    expect(lastTournament(world).record.status).toBe('cancelled');
    expect(message.fileNames).toEqual([]);
    expect(message.embed?.description).toContain('Cancelled');
  });

  it('the final picture is on the status message and on the posts in the weekly, the results and the LFG channel', async () => {
    await runTournament(world, world.players(...names(4)), { options: ONES });
    const status = statusMessage(world);
    await playToEnd(world);
    const posts = world
      .channels()
      .filter((channel) => 'history' in channel)
      .flatMap((channel) => (channel as ReturnType<typeof weeklyChannel>).history)
      .filter((message) => message.content.includes('Test Cup is over'));
    expect(posts.map((post) => (post.channel as unknown as { name: string }).name).sort()).toEqual([
      'duel-lfg',
      'duel-results',
      'duel-weekly',
    ]);
    for (const message of [status, ...posts]) expect(message.fileNames).toEqual(['tournament.png']);
    const pictures = [status, ...posts].map((message) => message.files[0].data.toString());
    expect(new Set(pictures).size).toBe(1);
    expect(status.embed?.description).toContain('Completed');
  });

  it('the final picture is refused with a post: the post goes out as text', async () => {
    await runTournament(world, world.players(...names(4)), { options: ONES });
    let refused = 0;
    world.discord.refuse('channel.send', (channel) => channel.name === 'duel-lfg' && refused++ === 0);
    await playToEnd(world);
    const post = world.channel('duel-lfg').history.at(-1)!;
    expect(post.content).toContain('Test Cup is over');
    expect(post.fileNames).toEqual([]);
  });
});

describe('without a picture', () => {
  it.each(['null', 'throw', 'hang'] as const)('the full text is shown when drawing fails (%s)', async (mode) => {
    world.images.mode = mode;
    await runTournament(world, world.players(...names(4)), { options: ONES });
    await world.advance(MINUTE);
    const message = statusMessage(world);
    expect(message.fileNames).toEqual([]);
    expect(message.embed?.description).toContain('```');
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    expect(message.buttons).toEqual([]);
  });

  it('a failed upload falls back to the full text, and the next change brings the picture back', async () => {
    await createTournament(world, ONES);
    await enrol(world, world.players('p1'));
    await world.advance(UPLOAD_MS + 5000);
    const message = statusMessage(world);
    expect(message.fileNames).toEqual(['sign-ups.png']);

    await enrol(world, world.players('p2'));
    await world.advance(MESSAGE_UPDATE_MS + 100);
    world.discord.failNext('message.edit');
    await world.advance(UPLOAD_MS);
    expect(message.fileNames).toEqual([]);
    expect(statusFieldNames(message)).toContain('Enrolled (2 players, 2 teams)');

    await enrol(world, world.players('p3'));
    await world.advance(UPLOAD_MS + 5000);
    expect(message.fileNames).toEqual(['sign-ups.png']);
    expect(statusFieldNames(message)).toEqual([
      'Format',
      'Players',
      'Maps (the first 5 are played)',
      'Council election (3 seats, 3 votes needed)',
      'To run',
    ]);
  });

  it('clicks are answered while a picture is being drawn', async () => {
    world.images.mode = 'hang';
    await createTournament(world, ONES);
    await world.advance(UPLOAD_MS);
    const [reply] = await enrol(world, world.players('p1'));
    expect(reply.content).toBe('✅ You are enrolled in **Test Cup**.');
    expect(roster(world).in).toEqual(['p1']);
  });
});

it('every time in every picture has its zone, and the day where it is needed', async () => {
  const players = world.players(...names(4));
  await createTournament(world, ONES);
  await enrol(world, players);
  await world.advance(UPLOAD_MS);
  expect(list().startText).toMatch(/^Starts Sat 17 Jan, 19:30 CET/);
  expect(list().footer).toMatch(/Updated Sat 10 Jan, 13:0\d CET/);
  await startNow(world);
  await checkIn(world, players);
  await passStart(world);
  await playToEnd(world);

  const { registrations, plans, overviews } = world.images;
  const labels = overviews.map(({ options }) => options.labels);
  const texts = timeTexts([registrations, plans.map((plan) => plan.labels), labels]);
  expect(texts.length).toBeGreaterThan(20);
  for (const text of texts) {
    const times = text.match(/\d\d?:\d\d/g)!.length;
    expect([text, text.match(/\d\d?:\d\d CET/g)?.length]).toEqual([text, times]);
  }
  for (const label of labels) {
    expect(label?.date).toBe('Sat 10 Jan');
    expect(label?.footer).toMatch(/Updated Sat 10 Jan, \d\d:\d\d CET/);
  }
});

describe('a malicious player', () => {
  let mallory: ScriptedPlayer;

  beforeEach(async () => {
    mallory = world.player('mallory');
    await createTournament(world, ONES);
    await enrol(world, world.players(...names(4)));
    await world.advance(5 * MINUTE);
  });

  it('cannot make the bot upload continuously by enrolling and withdrawing', async () => {
    for (let i = 0; i < 300; i++) {
      await mallory.click(statusMessage(world), i % 2 === 0 ? 'Enrol' : 'Withdraw');
      await world.advance(i % 7 === 0 ? 6000 : 1500);
    }
    expect(busiest(uploads())).toBeLessThanOrEqual(MAX_PER_WINDOW);
    // And when it is over, the picture is right.
    await world.advance(WINDOW_MS + UPLOAD_MS);
    expect(rows(list().enrolled)).toEqual(roster(world).in);
  });

  it('nor by checking in and out, although the opening of check-in is shown at once', async () => {
    await enrol(world, [mallory]);
    await startNow(world, 30);
    await world.advance(5 * MINUTE);
    const before = uploads().length;
    for (let i = 0; i < 200; i++) {
      await mallory.click(statusMessage(world), i % 2 === 0 ? 'Check in' : 'Undo check-in');
      await world.advance(2100);
    }
    expect(busiest(uploads().slice(before))).toBeLessThanOrEqual(MAX_PER_WINDOW);
  });

  it('nor with Refresh, not being in the tournament: no upload at all, and few edits', async () => {
    const before = uploads().length;
    const edits = () => world.discord.calls.filter((call) => call === 'message.edit').length;
    const editsBefore = edits();
    for (let i = 0; i < 60; i++) {
      expect((await mallory.click(statusMessage(world), /Refresh/)).content).toBe('The message is up to date.');
      await world.advance(1000);
    }
    expect(uploads()).toHaveLength(before);
    expect(edits() - editsBefore).toBeLessThanOrEqual(13);
  });

  it('nor with Refresh while the drawing fails', async () => {
    world.images.mode = 'throw';
    await enrol(world, [mallory]);
    const before = world.images.registrations.length;
    for (let i = 0; i < 240; i++) {
      await mallory.click(statusMessage(world), /Refresh/);
      await world.advance(1000);
    }
    // Four minutes: two windows and the start of a third.
    expect(world.images.registrations.length - before).toBeLessThanOrEqual(3 * MAX_PER_WINDOW);
  });

  it('nor by changing the nickname all the time', async () => {
    await enrol(world, [mallory]);
    await world.advance(5 * MINUTE);
    const before = uploads().length;
    for (let i = 0; i < 50; i++) {
      mallory.member!.nickname = `mallory ${i}`;
      await mallory.click(statusMessage(world), 'Enrol');
      await mallory.click(statusMessage(world), /Refresh/);
      await world.advance(5000);
    }
    expect(uploads()).toHaveLength(before);
  });

  it('cannot break the picture or the text with a name', async () => {
    const evil = [
      '```\n@everyone',
      '\u202Eevil\u202C\u200B\u0000',
      `<@&${world.discord.guild.id}> [x](http://evil.example)`,
      `${'a\u0301\u0302\u0303\u0304\u0305'.repeat(6)}`,
      '   ',
    ].map((nickname, index) => {
      const player = world.player(`evil${index}`);
      player.member!.nickname = nickname;
      return player;
    });
    await enrol(world, evil);
    await world.advance(UPLOAD_MS);
    const shown = rows(list().enrolled);
    expect(shown).toHaveLength(9);
    for (const name of shown) {
      expect(name).not.toMatch(/[\n\r\u0000-\u001F\u200B-\u200F\u202A-\u202E\u2066-\u2069`]/);
      expect(name.trim()).not.toBe('');
      expect(name.length).toBeLessThanOrEqual(40);
    }
    // The same names as text, when there is no picture: no mention, no way out of the code block.
    world.images.mode = 'null';
    await startNow(world);
    await checkIn(world, [...world.players(...names(4)), ...evil]);
    await passStart(world);
    const description = statusMessage(world).embed?.description ?? '';
    expect(description.match(/```/g)!.length % 2).toBe(0);
    expect(description).toContain("''' @everyone");
    expect(statusMessage(world).fileNames).toEqual([]);
  });
});

describe('the real canvas', () => {
  const real = tournamentImagesAvailable() ? it : it.skip;
  const isPng = (data: Buffer): boolean => data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';

  beforeEach(async () => {
    await world.dispose();
    world = await World.start({ tournamentImages: 'real' });
  });

  real('draws the sign-ups, the planned bracket, the overview and the final state', async () => {
    const players = world.players(...names(4));
    await createTournament(world, ONES);
    await enrol(world, players);
    await world.advance(UPLOAD_MS);
    const message = statusMessage(world);
    expect(message.fileNames).toEqual(['sign-ups.png', 'planned-bracket.png']);
    expect(message.files.every((file) => isPng(file.data))).toBe(true);

    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    await world.advance(UPLOAD_MS);
    expect(message.fileNames).toEqual(['tournament.png']);
    expect(isPng(message.files[0].data)).toBe(true);

    await playToEnd(world);
    await world.advance(CLOSE_MS);
    expect(message.fileNames).toEqual(['tournament.png']);
    expect(message.embed?.description).toContain('Completed');
  });
});

it('the council channel gets no pictures', async () => {
  await runTournament(world, world.players(...names(4)), { options: ONES });
  expect(activeTournament(world).meta.phase).toBe('running');
  expect(councilChannel(world).history.flatMap((message) => message.fileNames)).toEqual([]);
});

it('the sign-up picture shows who made a team, and says how the others get one', async () => {
  const players = world.players(...names(5));
  await createTournament(world, { ...ONES, team_size: 2 });
  await enrol(world, players);
  await world.advance(UPLOAD_MS);
  expect(list().footer).toContain('complete teams stay together, the rest is drafted when check-in closes');
  const { id } = activeTournament(world).record;
  await players[0].sendModal(weeklyChannel(world), `t:${id}:tn`, { name: 'Night Shift' });
  await world.advance(UPLOAD_MS);
  const details = (): Array<string | undefined> => list().enrolled.map((entry) => (entry as RegistrationEntry).detail);
  expect(details()).toEqual(['Team Night Shift', undefined, undefined, undefined, undefined]);
  // Every team has its place in the picture, also one that still looks for somebody.
  expect(list().teams).toEqual([{ name: 'Night Shift', detail: 'p1 · 1 of 2' }]);
  await startNow(world);
  await checkIn(world, players.slice(0, 1));
  await world.advance(WINDOW_MS);
  expect(details().slice(0, 2)).toEqual(['checked in · Night Shift', 'not checked in yet']);
});

it('without premade teams the sign-up picture says that all teams are drafted', async () => {
  await world.dispose();
  world = await World.start({
    gamemodes: weeklyGamemodes({ enabled: false }, { settings: { base: { extra: { premadeTeams: false } } } }),
  });
  await createTournament(world, { ...ONES, team_size: 2 });
  await enrol(world, world.players(...names(2)));
  await world.advance(UPLOAD_MS);
  expect(list().teams).toBeUndefined();
  expect(list().footer).toContain('teams of 2 are drafted when check-in closes');
});
