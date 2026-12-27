/**
 * The tournament service when something around it fails: Discord refuses one thing, the store loses an answer, the
 * client's cache is out of date, the bot was down. Each test is a defect found in review: it fails without the fix.
 */
import { PermissionFlagsBits } from 'discord.js';
import type { TournamentRecord } from '../../src/tournament/storage';
import type { ServiceMeta } from '../../src/tournament/service/meta';
import { discordError, EmulatedMessage, InteractionResult, ScriptedPlayer, World } from '../emulator';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  GRACE_MS,
  RESULT_STAYS_MS,
  activeTournament,
  checkIn,
  CLOSE_MS,
  councilChannel,
  createTournament,
  dmTexts,
  enrol,
  lastTournament,
  liveMatches,
  MINUTE,
  passStart,
  playMatch,
  roster,
  runTournament,
  service,
  startNow,
  statusFieldNames,
  statusMessage,
  storedTournaments,
  TICK_MS,
  weeklyChannel,
} from './tournament_helpers';

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const ONES = { name: 'Test Cup', team_size: 1 };

let world: World;
let players: ScriptedPlayer[];

beforeEach(async () => {
  world = await World.start({ tournamentImages: 'none' });
  players = world.players(...names(4));
});

afterEach(() => world.dispose());

const alerts = (): string[] => world.channel('queuebot-alerts').history.map((message) => message.content);
const weekly = (): string[] => weeklyChannel(world).history.map((message) => message.content);
const lfg = (): string[] => world.channel('duel-lfg').history.map((message) => message.content);
const count = (texts: string[], part: string): number => texts.filter((text) => text.includes(part)).length;
const cancel = (): Promise<InteractionResult> =>
  world.admin().slash('tournament_cancel', { in: weeklyChannel(world), options: { reason: 'no servers' } });
const info = async (): Promise<string> =>
  (await world.admin().slash('tournament_info', { in: weeklyChannel(world) })).content;
/** A channel refuses new messages. */
const refuseSend = (...channels: string[]) =>
  world.discord.refuse('channel.send', (channel) => channels.includes(channel.name));

/** Plays every match until the log says the tournament is over (whether or not it could be closed). */
async function playAll(): Promise<void> {
  for (let i = 0; i < 100 && lastTournament(world).meta.phase === 'running'; i++) {
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(TICK_MS);
  }
  expect(lastTournament(world).meta.phase).toBe('completed');
}

/** Every write of the meta that the predicate picks fails (nothing is written) until the returned call. */
function refuseMeta(where: (meta: ServiceMeta) => boolean): () => void {
  const store = world.tournamentStore;
  const real = store.updateMeta.bind(store);
  const spy = jest.spyOn(store, 'updateMeta').mockImplementation(async (id, version, meta, at) => {
    if (where(meta as unknown as ServiceMeta)) throw new Error('simulated: the store does not take this');
    return real(id, version, meta, at);
  });
  return () => spy.mockRestore();
}

describe('one failing step does not stop the others (A1)', () => {
  it('the voice permissions of the council are refused: check-in opens all the same, and the admins are told once', async () => {
    await createTournament(world, ONES);
    await enrol(world, players);
    world.discord.refuse('permissionOverwrites.set', (channel) => channel.name === 'Weekly Council');
    world.discord.setOverwriteManually(councilChannel(world), players[0].user, {
      allow: PermissionFlagsBits.ViewChannel,
    });

    await startNow(world);
    await world.advance(3 * TICK_MS);

    expect(activeTournament(world).meta.phase).toBe('checkin');
    expect(count(lfg(), 'Check-in is open')).toBe(1);
    expect(count(alerts(), 'the permissions of the council voice channel')).toBe(1);
  });

  it('a deleted lounge cannot be created again: a cancellation still finishes; the lounge comes back later', async () => {
    await createTournament(world, ONES);
    const allow = world.discord.refuse('channels.create', (options) => options.name === 'Weekly Lounge');
    world.discord.deleteChannelManually(world.voiceChannel('Weekly Lounge'));
    const refusedSend = refuseSend('duel-lfg');
    await cancel();
    expect(lastTournament(world).record.status).toBe('active');
    refusedSend();

    await world.advance(TICK_MS);
    expect(lastTournament(world).record.status).toBe('cancelled');
    expect(world.voiceChannels('Weekly Lounge')).toHaveLength(0);

    allow();
    await world.advance(6 * MINUTE);
    expect(world.voiceChannels('Weekly Lounge')).toHaveLength(1);
  });

  it('the status message cannot be posted again: check-in is announced and the tournament starts', async () => {
    await createTournament(world, ONES);
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    world.discord.deleteMessageManually(statusMessage(world));
    const allow = refuseSend('duel-weekly');

    await passStart(world);
    expect(activeTournament(world).meta.phase).toBe('running');
    expect(liveMatches(world)).toHaveLength(2);

    allow();
    await world.advance(TICK_MS);
    expect(statusMessage(world).embed?.description).toContain('Running');
  });

  it('the queue block cannot be written: the matches are created', async () => {
    await createTournament(world, ONES);
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    const block = jest
      .spyOn(service(world)['ports'], 'syncQueueBlock')
      .mockRejectedValue(new Error('simulated: no player documents'));
    await passStart(world);
    expect(liveMatches(world)).toHaveLength(2);
    expect(count(alerts(), 'TOURNAMENT TICK FAILED')).toBeGreaterThan(0);
    block.mockRestore();
  });

  it('one encounter cannot be served: the others play', async () => {
    await createTournament(world, ONES);
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    const allow = world.discord.refuse('channels.create', (options) => /-r1-m1$/.test(options.name));
    await passStart(world);
    expect(liveMatches(world).map((match) => match.channel.name)).toEqual(['duel-test-cup-r1-m2']);
    // It is tried again with growing waits; the administrators are told once.
    await world.advance(4 * TICK_MS);
    expect(count(alerts(), 'TOURNAMENT MATCH CREATION FAILED')).toBeLessThanOrEqual(1);
    allow();
    await world.advance(5 * MINUTE + TICK_MS);
    expect(liveMatches(world).map((match) => match.channel.name)).toContain('duel-test-cup-r1-m1');
  });
});

describe('a post whose id cannot be stored is not posted again (A2)', () => {
  it('created, with its role ping', async () => {
    const allow = refuseMeta((meta) => meta.announcements.created?.lfgMessageId !== undefined);
    await createTournament(world, ONES);
    await world.advance(5 * TICK_MS);
    expect(lfg()).toHaveLength(1);

    allow();
    await world.advance(TICK_MS);
    expect(lfg()).toHaveLength(1);
    expect(activeTournament(world).meta.announcements.created).toEqual({
      lfgMessageId: world.channel('duel-lfg').history[0].id,
    });
  });

  it('check-in', async () => {
    await createTournament(world, ONES);
    await enrol(world, players);
    const allow = refuseMeta((meta) => meta.announcements.checkin !== undefined);
    await startNow(world);
    await world.advance(5 * TICK_MS);
    expect([count(weekly(), 'Check-in is open for Test Cup'), count(lfg(), 'Check-in is open for Test Cup')]).toEqual([
      1, 1,
    ]);
    allow();
    await world.advance(TICK_MS);
    expect([count(weekly(), 'Check-in is open for Test Cup'), count(lfg(), 'Check-in is open for Test Cup')]).toEqual([
      1, 1,
    ]);
    expect(activeTournament(world).meta.announcements.checkin?.weeklyMessageId).toEqual(expect.any(String));
  });

  it('a round', async () => {
    const allow = refuseMeta((meta) => typeof meta.run?.announced.r1 === 'string');
    await runTournament(world, players, { options: ONES });
    await world.advance(5 * TICK_MS);
    expect(count(weekly(), '▶️ **Round 1')).toBe(1);
    allow();
    await world.advance(TICK_MS);
    expect(count(weekly(), '▶️ **Round 1')).toBe(1);
    const post = weeklyChannel(world).history.find((message) => message.content.startsWith('▶️ **Round 1'))!;
    expect(activeTournament(world).meta.run?.announced.r1).toBe(post.id);
  });

  it('a round whose post was refused is announced by a later step', async () => {
    await createTournament(world, ONES);
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    const allow = refuseSend('duel-weekly');
    await passStart(world);
    allow();
    await world.advance(TICK_MS);
    expect(count(weekly(), '▶️ **Round 1')).toBe(1);
  });

  it('the cancellation and the final ranking', async () => {
    await runTournament(world, players, { options: ONES });
    let allow = refuseMeta((meta) => meta.announcements.completed !== undefined);
    await playAll();
    await world.advance(3 * TICK_MS);
    expect([count(weekly(), 'Test Cup is over'), count(lfg(), 'Test Cup is over')]).toEqual([1, 1]);
    allow();
    await world.advance(TICK_MS);
    expect(lastTournament(world).record.status).toBe('completed');
    expect([count(weekly(), 'Test Cup is over'), count(lfg(), 'Test Cup is over')]).toEqual([1, 1]);

    await createTournament(world, ONES);
    allow = refuseMeta((meta) => meta.announcements.cancelled !== undefined);
    await cancel();
    await world.advance(3 * TICK_MS);
    allow();
    await world.advance(TICK_MS);
    expect(lastTournament(world).record.status).toBe('cancelled');
    expect([count(weekly(), 'has been cancelled'), count(lfg(), 'has been cancelled')]).toEqual([1, 1]);
  });
});

describe('the last state is on the message before a tournament is closed (A3)', () => {
  it('cancelled: the edit is repeated until it works', async () => {
    await createTournament(world, ONES);
    await world.advance(TICK_MS);
    const message = statusMessage(world);
    const allow = world.discord.refuse('message.edit', (target) => target === message);
    await cancel();
    expect(lastTournament(world).record.status).toBe('active');
    expect(message.buttons).not.toEqual([]);

    allow();
    await world.advance(TICK_MS);
    expect(lastTournament(world).record.status).toBe('cancelled');
    expect(message.embed?.description).toContain('Cancelled');
    expect(message.buttons).toEqual([]);
  });

  it('gives up after five attempts and tells the administrators', async () => {
    await createTournament(world, ONES);
    const message = statusMessage(world);
    world.discord.refuse('message.edit', (target) => target === message);
    await cancel();
    await world.advance(10 * TICK_MS);
    expect(lastTournament(world).record.status).toBe('cancelled');
    expect(count(alerts(), 'TOURNAMENT STATUS MESSAGE NOT UPDATED')).toBe(1);
    expect((await createTournament(world, { name: 'Next' })).content).toContain('Next');
  });

  it('completed: the edit is repeated until it works', async () => {
    await runTournament(world, players, { options: ONES });
    const message = statusMessage(world);
    const allow = world.discord.refuse('message.edit', (target) => target === message);
    await playAll();
    expect(lastTournament(world).record.status).toBe('active');
    allow();
    await world.advance(RESULT_STAYS_MS);
    expect(lastTournament(world).record.status).toBe('completed');
    expect(message.embed?.description).toContain('Completed');
    expect(message.buttons).toEqual([]);
  });

  it('after a restart the message cannot be fetched at first: it is found with the next tick, not posted again', async () => {
    await createTournament(world, ONES);
    const message = statusMessage(world);
    await world.killBot();
    const allow = world.discord.refuse('messages.fetch', (channel) => channel.name === 'duel-weekly');
    await world.boot();
    await enrol(world, [players[0]]);
    allow();
    await world.advance(TICK_MS + MESSAGE_UPDATE_MS);
    expect(statusMessage(world)).toBe(message);
    expect(weeklyChannel(world).history).toHaveLength(1);
    expect(statusFieldNames(message)).toContain('Enrolled (1 player, 1 team)');
  });
});

describe('what the status message shows is known from the edit (A4)', () => {
  it('a failed edit is repeated by the next tick without another change', async () => {
    await createTournament(world, ONES);
    world.discord.failNext('message.edit');
    await enrol(world, [players[0]]);
    await world.advance(TICK_MS + MESSAGE_UPDATE_MS);
    expect(statusFieldNames(statusMessage(world))).toContain('Enrolled (1 player, 1 team)');
  });

  it('Refresh says so when the message cannot be edited, and repairs it when it can', async () => {
    await createTournament(world, ONES);
    const message = statusMessage(world);
    await enrol(world, [players[0]]);
    const allow = world.discord.refuse('message.edit', (target) => target === message);
    await world.advance(MESSAGE_UPDATE_MS);
    expect((await players[1].click(message, /Refresh/)).content).toContain('could not be updated right now');
    allow();
    await world.advance(MESSAGE_UPDATE_MS);
    expect((await players[1].click(message, /Refresh/)).content).toBe('The message is up to date.');
    expect(statusFieldNames(message)).toContain('Enrolled (1 player, 1 team)');
  });

  it('a deletion the client has missed is noticed by the edit: the message is posted again, once', async () => {
    await createTournament(world, ONES);
    const old = statusMessage(world);
    world.discord.deleteMessageManually(old, { missed: true });
    await players[0].click(old, 'Enrol', { force: true });
    await world.advance(MESSAGE_UPDATE_MS + TICK_MS);
    const message = statusMessage(world);
    expect(message.id).not.toBe(old.id);
    expect(weeklyChannel(world).history).toEqual([message]);
    expect(statusFieldNames(message)).toContain('Enrolled (1 player, 1 team)');
    await world.advance(3 * TICK_MS);
    expect(weeklyChannel(world).history).toEqual([message]);
  });

  it('an unknown message during a normal edit is not taken for a passing failure', async () => {
    await createTournament(world, ONES);
    const old = statusMessage(world);
    world.discord.failNext('message.edit', discordError(10008, 'Unknown Message'));
    await enrol(world, [players[0]]);
    await world.advance(MESSAGE_UPDATE_MS + TICK_MS);
    expect(statusMessage(world).id).not.toBe(old.id);
  });
});

describe('calls to sign up or check in are only posted while they are true (A5)', () => {
  it('not after the start, when the bot was down and the start fails at first', async () => {
    await createTournament(world, ONES);
    await enrol(world, players);
    const refused = refuseSend('duel-weekly', 'duel-lfg');
    await startNow(world);
    await checkIn(world, players);
    expect([count(weekly(), 'Check-in is open'), count(lfg(), 'Check-in is open')]).toEqual([0, 0]);
    // The players had their time to check in: the start is not postponed for the downtime.
    await world.advance(4 * MINUTE + GRACE_MS);
    await world.killBot();
    await world.advance(20 * MINUTE);
    refused();

    await world.boot({ prepareTournamentStore: (store) => store.failNext('appendEvents') });
    expect(activeTournament(world).meta.phase).toBe('checkin');
    await world.advance(MESSAGE_UPDATE_MS);
    // H7: nor does the status message claim it.
    const description = statusMessage(world).embed?.description ?? '';
    expect(description).toContain('Starting: sign-up and check-in are closed');
    expect(JSON.stringify(statusMessage(world).embed)).not.toMatch(/Check-in is open|withdraw until/i);

    await world.advance(2 * TICK_MS);
    expect(activeTournament(world).meta.phase).toBe('running');
    expect([count(weekly(), 'Check-in is open'), count(lfg(), 'Check-in is open')]).toEqual([0, 0]);
    expect(count(weekly(), 'has started')).toBeLessThanOrEqual(1);
    expect(activeTournament(world).meta.announcements.checkin).toEqual({ weeklyMessageId: null, lfgMessageId: null });
  });

  it('nobody is told "you are enrolled now" after the start', async () => {
    await createTournament(world, { name: 'Test Cup', team_size: 2 });
    const eight = world.players(...names(9));
    await enrol(world, eight);
    await startNow(world);
    await checkIn(world, eight);
    await world.advance(4 * MINUTE + GRACE_MS);
    // p9 moves up; the DM about it waits for things to settle when the bot goes down.
    await eight[0].click(statusMessage(world), 'Withdraw');
    expect(roster(world).in).toContain('p9');
    await world.killBot();
    const before = eight.map((player) => dmTexts(player).length);
    await world.advance(20 * MINUTE);
    await world.boot({ prepareTournamentStore: (store) => store.failNext('appendEvents') });
    const since = eight.flatMap((player, index) => dmTexts(player).slice(before[index]));
    expect(since.join('\n')).not.toMatch(/moved up|waitlist/i);
  });
});

it('a cancellation finishes although the message is deleted and nothing can be posted; the next one can be created (A6)', async () => {
  await createTournament(world, ONES);
  world.discord.deleteMessageManually(statusMessage(world));
  const allow = refuseSend('duel-weekly');
  await cancel();
  await world.advance(10 * TICK_MS);
  expect(lastTournament(world).record.status).toBe('cancelled');
  allow();
  await createTournament(world, { name: 'Next' });
  expect(activeTournament(world).record.name).toBe('Next');
});

describe('the answer of the store is lost (A7)', () => {
  it('create: the tournament is there, so the administrator is told so', async () => {
    world.tournamentStore.failNext('create', { applied: true });
    const reply = await createTournament(world, ONES);
    expect(reply.content).toContain('**Test Cup**');
    expect(reply.content).not.toContain('⚠️');
    expect(statusMessage(world).embed?.title).toContain('Test Cup');
    expect(lfg()).toHaveLength(1);
  });

  it('cancel: likewise', async () => {
    await createTournament(world, ONES);
    world.tournamentStore.failNext('updateMeta', { applied: true });
    expect((await cancel()).content).toMatch(/^\*\*Test Cup\*\* has been cancelled/);
    expect(lastTournament(world).record.status).toBe('cancelled');
  });

  it('and cannot be asked either: nothing is claimed', async () => {
    world.tournamentStore.failNext('create', { applied: true });
    world.tournamentStore.failNext('load');
    const reply = await createTournament(world, ONES);
    expect(reply.content).toContain('may not have been saved');
    expect(reply.content).not.toContain('Nothing was announced');
  });
});

it('a slow member lookup does not hold the lock for long at the start (A8)', async () => {
  await createTournament(world, ONES);
  await enrol(world, players);
  await startNow(world);
  await checkIn(world, players);
  await world.advance(4 * MINUTE + GRACE_MS);
  const gate = world.discord.pause('members.fetch');
  await world.advance(MINUTE + TICK_MS + 6000);
  expect(activeTournament(world).meta.phase).toBe('running');
  expect(liveMatches(world)).toHaveLength(2);
  // From the clicks: the names are known all the same.
  expect(JSON.stringify(activeTournament(world).events)).toContain('p1');
  gate.release();
});

describe('clicks count in the order they arrive (H1)', () => {
  const start = async (): Promise<EmulatedMessage> => {
    await world.dispose();
    world = await World.start({
      tournamentImages: 'none',
      gamemodes: [
        {
          id: 'duel',
          pingRole: null,
          displayName: 'Duel Arena',
          queues: [
            {
              id: 'duel_1v1',
              displayName: 'Duel 1v1',
              mapPool: ['dm_one'],
              playerCount: 2,
              matchmakingAlgorithm: 'random teams',
            },
          ],
        },
      ],
    });
    await createTournament(world, ONES);
    return statusMessage(world);
  };

  it('also when the acknowledgement of the first takes longer', async () => {
    const message = await start();
    const [a, b, c] = world.players('a', 'b', 'c');
    const clicks = Promise.all([
      a.click(message, 'Enrol', { ackDelayMs: 300 }),
      b.click(message, 'Enrol', { ackDelayMs: 100 }),
      c.click(message, 'Enrol'),
      a.click(message, 'Withdraw'),
    ]);
    await world.drive(clicks);
    expect(roster(world)).toEqual({ in: ['b', 'c'], waiting: [] });
  });

  it('one that hangs holds the others up only for a moment', async () => {
    const message = await start();
    const [a, b] = world.players('a', 'b');
    const slow = a.tryClick(message, 'Enrol', { ackDelayMs: 60_000 });
    const quick = b.click(message, 'Enrol');
    await world.advance(2600);
    expect(roster(world).in).toEqual(['b']);
    await quick;
    await world.drive(slow);
  });
});

describe('who is council', () => {
  const grant = (player: ScriptedPlayer) =>
    world.discord.setOverwriteManually(councilChannel(world), player.user, { allow: PermissionFlagsBits.ViewChannel });

  it('not somebody who has left, although the client still has them in its cache (H2)', async () => {
    grant(players[0]);
    expect(await service(world).isCouncil(players[0].id)).toBe(true);
    world.discord.removeMember(players[0].id, { missed: true });
    expect(await service(world).isCouncil(players[0].id)).toBe(false);

    const formerAdmin = world.admin('former');
    expect(await service(world).isCouncil(formerAdmin.id)).toBe(true);
    world.discord.removeMember(formerAdmin.id, { missed: true });
    expect(await service(world).isCouncil(formerAdmin.id)).toBe(false);
  });

  it('not everybody, when the channel is opened to @everyone; that is undone and reported (H3)', async () => {
    await createTournament(world, ONES);
    grant(players[1]);
    world.discord.setOverwriteManually(councilChannel(world), world.discord.guild.roles.everyone, {
      allow: PermissionFlagsBits.ViewChannel,
    });
    expect(players[0].canSee(councilChannel(world))).toBe(true);
    expect(await service(world).isCouncil(players[0].id)).toBe(false);
    expect((await players[0].slash('tournament_info', { in: weeklyChannel(world) })).content).toContain('Only the');

    await world.advance(TICK_MS);
    expect(players[0].canSee(councilChannel(world))).toBe(false);
    expect(players[1].canSee(councilChannel(world))).toBe(true);
    expect(count(alerts(), 'WAS OPEN TO EVERYONE')).toBe(1);
  });
});

it('renamed permanent channels are found again after a restart, also while no tournament is active (H4)', async () => {
  await createTournament(world, ONES);
  await cancel();
  const channels = [
    weeklyChannel(world),
    councilChannel(world),
    world.voiceChannel('Weekly Lounge'),
    world.voiceChannel('Weekly Council'),
  ];
  channels.forEach((channel, index) => (channel.name = `renamed-${index}`));
  const before = world.channels().length;
  await world.restartBot();
  expect(world.channels()).toHaveLength(before);
  const reply = await world
    .admin()
    .slash('tournament_create', { in: channels[0] as never, options: { start: '2026-01-17 19:30' } });
  expect(reply.content).not.toContain('⚠️');
  await world.settle();
  expect(activeTournament(world).meta.channels).toMatchObject({
    weeklyChannelId: channels[0].id,
    councilChannelId: channels[1].id,
    loungeVoiceId: channels[2].id,
    councilVoiceId: channels[3].id,
  });
});

describe('the shutdown (H5)', () => {
  it('waits for a click that is being worked on: it is stored and answered', async () => {
    await createTournament(world, ONES);
    const gate = world.tournamentStore.pause('updateMeta');
    const click = players[0].click(statusMessage(world), 'Enrol');
    await gate.reached;
    const down = world.bot!.shutdown();
    await world.advance(1000);
    gate.release();
    await world.drive(down);
    expect((await click).content).toBe('✅ You are enrolled in **Test Cup**.');
    expect(roster(world).in).toEqual(['p1']);
  });

  it('but not for ever', async () => {
    await createTournament(world, ONES);
    const gate = world.tournamentStore.pause('updateMeta');
    void players[0].tryClick(statusMessage(world), 'Enrol').catch(() => undefined);
    await gate.reached;
    await world.drive(world.bot!.shutdown(), 2 * MINUTE);
    gate.release();
    await world.settle();
  });
});

it('a tournament that was played to the end is not "cancelled" by a late /tournament_cancel (H6)', async () => {
  await runTournament(world, players, { options: ONES });
  const allow = refuseSend('duel-lfg');
  await playAll();
  expect(lastTournament(world).record.status).toBe('active');
  expect((await cancel()).content).toBe(
    '**Test Cup** is over already: it was played to the end and cannot be cancelled.',
  );
  allow();
  await world.advance(RESULT_STAYS_MS);
  expect(lastTournament(world).record.status).toBe('completed');
});

it('/tournament_info shows a cancellation that is not finished, with its announcements (H7)', async () => {
  await createTournament(world, ONES);
  const allow = refuseSend('duel-lfg');
  await cancel();
  const text = await info();
  expect(text).toContain('no servers');
  expect(text).toMatch(/announcements: .*cancelled \(weekly .*, lfg .*\)/);
  allow();
  await world.advance(TICK_MS);
  expect(storedTournaments(world)[0].record as TournamentRecord).toMatchObject({ status: 'cancelled' });
});

it('the category of the matches cannot be removed: tried again, then given up with an alert, for a cancellation too (A1)', async () => {
  await runTournament(world, players, { options: ONES });
  world.discord.refuse('channel.delete');
  await cancel();
  await world.advance(CLOSE_MS + 10 * TICK_MS);
  expect(lastTournament(world).record.status).toBe('cancelled');
  expect(count(alerts(), 'MATCH CATEGORY NOT REMOVED')).toBe(1);
});
