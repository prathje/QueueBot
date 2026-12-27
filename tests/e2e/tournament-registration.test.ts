/**
 * Tournaments, stage 1, as the players and administrators see it: creating a tournament, the channels and who
 * the council is, signing up and withdrawing, the waitlist, the status message and the announcements.
 */
import { PermissionFlagsBits } from 'discord.js';
import type { GamemodeConfig } from '../../src/types';
import { ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { CLOSE_DELAY_MS, MESSAGE_UPDATE_MS, findMatch, isBlocked, joinQueue, letReadyUpTimeOut } from './helpers';
import {
  FIRST_MATCHES_AT,
  activeTournament,
  CHECKIN_AT,
  councilChannel,
  createTournament,
  dmTexts,
  enrol,
  mentioned,
  NOW,
  roster,
  service,
  START_AT,
  START_TEXT,
  statusFieldNames,
  statusFields,
  statusMessage,
  storedTournaments,
  IDLE_TICK_MS,
  TICK_MS,
  TWO_GAMEMODES,
  weeklyChannel,
  withdraw,
} from './tournament_helpers';

const seconds = (at: number): number => Math.floor(at / 1000);

/** The test gamemode with tournament defaults of its own. */
function duelWith(tournament: GamemodeConfig['tournament']): GamemodeConfig[] {
  return [{ ...TEST_GAMEMODES[0], tournament }];
}

describe('creating a tournament', () => {
  let world: World;
  let admin: ScriptedPlayer;

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
    admin = world.admin();
  });

  afterEach(() => world.dispose());

  it('has nothing stored and nothing posted before one is created', () => {
    expect(storedTournaments(world)).toEqual([]);
    expect(weeklyChannel(world).history).toEqual([]);
    expect(councilChannel(world).history).toEqual([]);
    expect(service(world).getActive()).toBeNull();
    expect(world.logs.error).toEqual([]);
  });

  it('is done by an administrator with /tournament_create, who sees the start in their own time zone', async () => {
    const reply = await createTournament(world, { name: 'Test Cup' });

    expect(reply.ephemeral).toBe(true);
    expect(reply.content).toBe(
      [
        `Created **Test Cup** for Duel Arena: registration is open in <#${weeklyChannel(world).id}>.`,
        `**Start:** <t:${seconds(START_AT)}:F> (<t:${seconds(START_AT)}:R>) — you typed \`2026-01-17 19:30\`, read as ` +
          'Europe/Berlin time. This line shows it in your own time zone: check that it is what you meant.',
        `**Check-in:** <t:${seconds(CHECKIN_AT)}:f> (15 minutes before) to <t:${seconds(FIRST_MATCHES_AT)}:t> ` +
          '(5 minutes after); then the teams are drawn and the first matches start.',
        'Teams of 2, at least 4 teams, rated.',
      ].join('\n'),
    );
    expect(world.logs.error).toEqual([]);
  });

  it('stores it through the tournament store: identity, core config and the versioned service data', async () => {
    await createTournament(world, { name: 'Test Cup' });

    const [{ record, meta, events }] = storedTournaments(world);
    expect(storedTournaments(world)).toHaveLength(1);
    expect(record).toMatchObject({
      gamemodeId: 'duel',
      name: 'Test Cup',
      slug: 'duel-test-cup',
      kind: 'manual',
      status: 'active',
      phase: 'registration',
      eventCount: 0,
      createdAt: NOW,
    });
    expect(record).not.toHaveProperty('number');
    expect(record.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(record.config).toEqual({
      id: record.id,
      name: 'Test Cup',
      seed: expect.any(Number),
      settings: { base: { teamSize: 2, rated: true } },
    });
    expect(events).toEqual([]);
    const { council, ...rest } = meta;
    expect(council).toEqual({ audited: 0, consoleMessageId: expect.any(String), members: [] });
    expect(rest).toEqual({
      v: 1,
      phase: 'registration',
      startAt: START_AT,
      checkinOpensAt: CHECKIN_AT,
      checkinMinutes: 15,
      plannedCheckinMinutes: 15,
      graceMinutes: 5,
      timezone: 'Europe/Berlin',
      createdBy: admin.id,
      channels: {
        weeklyChannelId: weeklyChannel(world).id,
        councilChannelId: councilChannel(world).id,
        loungeVoiceId: world.voiceChannel('Weekly Lounge', 'Duel Arena').id,
        councilVoiceId: world.voiceChannel('Weekly Council', 'Duel Arena').id,
        lfgChannelId: world.channel('duel-lfg').id,
        matchCategoryId: null,
      },
      statusMessageId: weeklyChannel(world).history[0].id,
      announcements: { created: { lfgMessageId: world.channel('duel-lfg').history[0].id } },
      enrolments: {},
      nextSeq: 0,
      // No rule of the council about who may vote: the config counts.
      voteRule: null,
    });
    // Only the tournament store was written: nothing in the bot's other collections.
    expect(world.matches()).toEqual([]);
    expect(world.db.docs('Player')).toEqual([]);
  });

  it('takes team size, rating and check-in time from the options', async () => {
    await createTournament(world, { name: 'Trio Test', team_size: 3, rated: false, checkin_minutes: 90 });

    const { record, meta } = activeTournament(world);
    expect(record.config.settings).toEqual({ base: { teamSize: 3, rated: false } });
    expect(meta).toMatchObject({ checkinMinutes: 90, checkinOpensAt: START_AT - 90 * 60 * 1000 });
    expect(statusMessage(world).embed?.description).toContain(
      '**Unrated** (a test: results do not count for the ratings)',
    );
    expect(statusFields(statusMessage(world)).Format).toBe(
      'Teams of 3 · 10-minute maps · best of 1, final best of 3 · at most 2 h 30',
    );
  });

  it('names it "<short name> Tournament" when no name is given', async () => {
    await createTournament(world);
    await createTournament(world, {}, 'solo');

    expect(activeTournament(world, 'duel').record).toMatchObject({
      name: 'Duel Arena Tournament',
      slug: 'duel-duel-arena-tournament',
    });
    // "Solo - One on One": the short name is what comes before the dash.
    expect(activeTournament(world, 'solo').record).toMatchObject({ name: 'Solo Tournament' });
  });

  it('defaults the team size to 2 where the gamemode has a 2v2 queue, else to its largest team', async () => {
    await createTournament(world);
    await createTournament(world, {}, 'solo');

    expect(activeTournament(world, 'duel').record.config.settings?.base?.teamSize).toBe(2);
    expect(activeTournament(world, 'solo').record.config.settings?.base?.teamSize).toBe(1);
  });

  it('knows the gamemode from any channel of its category', async () => {
    const reply = await admin.slash('tournament_create', {
      in: world.channel('duel-2v2'),
      options: { start: START_TEXT },
    });

    expect(reply.content).toContain('Created **Duel Arena Tournament** for Duel Arena');
    expect(activeTournament(world, 'duel').record.gamemodeId).toBe('duel');
  });

  it('takes the gamemode from the option, wherever the command is used', async () => {
    const elsewhere = world.channel('queuebot-alerts');

    const reply = await admin.slash('tournament_create', {
      in: elsewhere,
      options: { start: START_TEXT, gamemode: 'SOLO' },
    });

    expect(reply.content).toContain('for Solo - One on One');
    expect(activeTournament(world, 'solo').record.gamemodeId).toBe('solo');
    // The option wins over the channel.
    await admin.slash('tournament_create', {
      in: weeklyChannel(world, 'solo'),
      options: { start: START_TEXT, gamemode: 'duel' },
    });
    expect(activeTournament(world, 'duel').record.gamemodeId).toBe('duel');
  });

  it('asks for the gamemode when the channel does not tell and refuses one it does not know', async () => {
    const elsewhere = world.channel('queuebot-alerts');

    const missing = await admin.slash('tournament_create', { in: elsewhere, options: { start: START_TEXT } });
    const unknown = await admin.slash('tournament_create', {
      in: elsewhere,
      options: { start: START_TEXT, gamemode: 'chess' },
    });

    expect(missing.content).toBe(
      'Use this command in a channel of the gamemode (for example its weekly channel), or name it with the `gamemode` ' +
        'option. Gamemodes: `duel`, `solo`.',
    );
    expect(unknown.content).toBe('There is no gamemode `chess`. Gamemodes: `duel`, `solo`.');
    expect(storedTournaments(world)).toEqual([]);
  });

  it('is refused for somebody who is not an administrator', async () => {
    const alice = world.player('alice');

    // Discord does not even offer the command ...
    await expect(
      alice.slash('tournament_create', { in: weeklyChannel(world), options: { start: START_TEXT } }),
    ).rejects.toThrow(/not available/);
    // ... and the bot refuses it should it arrive anyway.
    const reply = await alice.slash('tournament_create', {
      in: weeklyChannel(world),
      force: true,
      options: { start: START_TEXT },
    });

    expect(reply.content).toBe('You need to be an administrator to use this command.');
    expect(reply.ephemeral).toBe(true);
    expect(storedTournaments(world)).toEqual([]);
    expect(weeklyChannel(world).history).toEqual([]);
  });

  it('is refused while the gamemode has an active tournament; another gamemode can have its own', async () => {
    await createTournament(world, { name: 'First' });

    const second = await createTournament(world, { name: 'Second' });
    const other = await createTournament(world, { name: 'Elsewhere' }, 'solo');

    expect(second.content).toBe(
      'This gamemode already has an active tournament: **First** (registration). Cancel it with /tournament_cancel ' +
        'before creating another one.',
    );
    expect(other.content).toContain('Created **Elsewhere**');
    expect(storedTournaments(world).map(({ record }) => [record.gamemodeId, record.name])).toEqual([
      ['duel', 'First'],
      ['solo', 'Elsewhere'],
    ]);
    expect(weeklyChannel(world).history).toHaveLength(1);
  });

  it('creates only one when two administrators create at the same moment', async () => {
    const other = world.player('second-admin', { admin: true });

    const [first, second] = await Promise.all([
      admin.slash('tournament_create', { in: weeklyChannel(world), options: { start: START_TEXT, name: 'One' } }),
      other.slash('tournament_create', { in: weeklyChannel(world), options: { start: START_TEXT, name: 'Two' } }),
    ]);

    expect([first.content, second.content].filter((content) => content.startsWith('Created'))).toHaveLength(1);
    expect([first.content, second.content].filter((content) => content.includes('already has an active'))).toHaveLength(
      1,
    );
    expect(storedTournaments(world)).toHaveLength(1);
    expect(weeklyChannel(world).history).toHaveLength(1);
    expect(world.channel('duel-lfg').history).toHaveLength(1);
  });

  it.each([
    ['tomorrow evening'],
    ['17.01.2026 19:30'],
    ['2026-01-17'],
    ['19:30'],
    ['2026-01-17 19:30:00'],
    ['2026-01-17 7pm'],
  ])('refuses the start %p and names the format', async (start) => {
    const reply = await createTournament(world, { start });

    expect(reply.content).toBe(
      'Please give the time as `YYYY-MM-DD HH:mm`, for example `2026-01-17 19:30`. (The time is read as Europe/Berlin time.)',
    );
    expect(storedTournaments(world)).toEqual([]);
  });

  it('refuses a date that does not exist, and a time the clocks skip', async () => {
    const noSuchDay = await createTournament(world, { start: '2026-02-30 19:30' });
    const skipped = await createTournament(world, { start: '2026-03-29 02:30' });

    expect(noSuchDay.content).toContain('`2026-02-30 19:30` is not a date and time that exists.');
    expect(skipped.content).toContain('does not exist in Europe/Berlin: the clocks are put forward over it');
    expect(storedTournaments(world)).toEqual([]);
  });

  it('refuses a start in the past, also by a minute, and one that is this very moment', async () => {
    // It is 13:00 in Berlin.
    const yesterday = await createTournament(world, { start: '2026-01-09 19:30' });
    const aMinuteAgo = await createTournament(world, { start: '2026-01-10 12:59' });
    const now = await createTournament(world, { start: '2026-01-10 13:00' });

    for (const reply of [yesterday, aMinuteAgo, now]) {
      expect(reply.content).toMatch(/^The start has to be in the future; <t:\d+:F> has passed\.$/);
    }
    expect(storedTournaments(world)).toEqual([]);
  });

  it('accepts a start in a minute; check-in is then open at once', async () => {
    const reply = await createTournament(world, { start: '2026-01-10 13:01' });

    expect(reply.content).toContain('Created');
    expect(activeTournament(world).meta.phase).toBe('checkin');
  });

  it('refuses a start more than a year away', async () => {
    const reply = await createTournament(world, { start: '2062-01-17 19:30' });

    expect(reply.content).toMatch(/is more than a year away\. Is the year right\?$/);
    expect(storedTournaments(world)).toEqual([]);
  });

  it('says so when the hour exists twice (the clocks go back) and takes the earlier one', async () => {
    const reply = await createTournament(world, { start: '2026-10-25 02:30' });

    expect(reply.content).toContain(
      'That hour exists twice on this day (the clocks go back); the earlier one was taken.',
    );
    expect(activeTournament(world).meta.startAt).toBe(Date.UTC(2026, 9, 25, 0, 30));
  });

  it('reads the start in the time zone of the gamemode when it has one', async () => {
    await world.dispose();
    world = await World.start({
      tournamentImages: 'none',
      gamemodes: duelWith({ timezone: 'America/New_York', checkinMinutes: 45, teamSize: 3 }),
    });

    const reply = await createTournament(world);

    // 19:30 in New York is 00:30 UTC the next day.
    expect(activeTournament(world).meta).toMatchObject({
      startAt: Date.UTC(2026, 0, 18, 0, 30),
      timezone: 'America/New_York',
      checkinMinutes: 45,
    });
    expect(reply.content).toContain('read as America/New_York time');
    expect(activeTournament(world).record.config.settings?.base?.teamSize).toBe(3);
  });

  it('refuses values out of range that a crafted request could carry', async () => {
    const weekly = weeklyChannel(world);
    const create = (options: Record<string, string | number | boolean>) =>
      admin.slash('tournament_create', { in: weekly, force: true, options: { start: START_TEXT, ...options } });

    expect((await create({ team_size: 0 })).content).toBe('The team size has to be a whole number from 1 to 8.');
    expect((await create({ team_size: 99 })).content).toBe('The team size has to be a whole number from 1 to 8.');
    expect((await create({ team_size: 1.5 })).content).toBe('The team size has to be a whole number from 1 to 8.');
    expect((await create({ checkin_minutes: -1 })).content).toBe(
      'The check-in time has to be a whole number of minutes from 0 to 1440.',
    );
    expect((await create({ checkin_minutes: 100000 })).content).toBe(
      'The check-in time has to be a whole number of minutes from 0 to 1440.',
    );
    expect((await create({ name: 'x'.repeat(81) })).content).toBe('The name has to have 1 to 80 visible characters.');
    expect((await create({ name: '\u200b\u200b ' })).content).toBe('The name has to have 1 to 80 visible characters.');
    expect(storedTournaments(world)).toEqual([]);
  });

  it('cannot be used to ping everyone or post a link through the name', async () => {
    await createTournament(world, { name: '@everyone discord.gg/evil `x`\n# big' });

    const { record } = activeTournament(world);
    const lfg = world.channel('duel-lfg').history[0].content;
    // Line breaks and backticks are gone from the stored name; in message text the mention and the link are broken.
    expect(record.name).toBe("@everyone discord.gg/evil 'x' # big");
    expect(lfg).not.toContain('@everyone');
    expect(lfg).not.toContain('discord.gg');
    expect(lfg).toContain('@\u200beveryone discord.\u200bgg/\u200bevil');
    expect(record.slug).toBe('duel-everyone-discord-gg-evil-x-big');
  });

  describe('the weekly kind (the automatic cycle of stage 4 uses it)', () => {
    it('numbers the tournaments of a gamemode: "<short name> Weekly #N"', async () => {
      const first = await service(world).create({ kind: 'weekly', startAt: START_AT, createdBy: 'system' });
      await service(world).cancel({ by: 'system', reason: 'next' });
      const second = await service(world).create({ kind: 'weekly', startAt: START_AT, createdBy: 'system' });
      const elsewhere = await service(world, 'solo').create({ kind: 'weekly', startAt: START_AT, createdBy: 'system' });
      await world.settle();

      expect(first).toMatchObject({ ok: true });
      expect(second).toMatchObject({ ok: true });
      expect(elsewhere).toMatchObject({ ok: true });
      expect(
        storedTournaments(world).map(({ record }) => [
          record.name,
          record.kind,
          record.number,
          record.slug,
          record.status,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ['Duel Arena Weekly #1', 'weekly', 1, 'duel-weekly-1', 'cancelled'],
          ['Duel Arena Weekly #2', 'weekly', 2, 'duel-weekly-2', 'active'],
          ['Solo Weekly #1', 'weekly', 1, 'solo-weekly-1', 'active'],
        ]),
      );
      expect(activeTournament(world, 'solo').meta.createdBy).toBe('system');
      expect(statusMessage(world, 'solo').embed?.title).toBe('🏆 Solo Weekly #1');
    });

    it('uses the short name of the gamemode configuration when there is one', async () => {
      await world.dispose();
      world = await World.start({ tournamentImages: 'none', gamemodes: duelWith({ shortName: 'DUEL' }) });

      await service(world).create({ kind: 'weekly', startAt: START_AT, createdBy: 'system' });

      expect(activeTournament(world).record.name).toBe('DUEL Weekly #1');
    });
  });
});

describe('the tournament channels', () => {
  let world: World;
  let alice: ScriptedPlayer;

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
    alice = world.player('alice');
  });

  afterEach(() => world.dispose());

  it('are in the category of the gamemode, one set per gamemode', () => {
    for (const [category, prefix] of [
      ['Duel Arena', 'duel'],
      ['Solo - One on One', 'solo'],
    ]) {
      expect(
        world
          .channelsUnder(category)
          .map((channel) => channel.name)
          .slice(-4),
      ).toEqual([`${prefix}-weekly`, `${prefix}-weekly-council`, 'Weekly Lounge', 'Weekly Council']);
    }
  });

  it('let everyone read the weekly channel and only the bot write to it', () => {
    const weekly = weeklyChannel(world);
    const bot = world.discord.botUser.id;

    expect(alice.canSee(weekly)).toBe(true);
    expect(world.discord.canSend(alice.id, weekly)).toBe(false);
    expect(world.discord.permissionsFor(alice.id, weekly).has(PermissionFlagsBits.CreatePublicThreads)).toBe(false);
    expect(world.discord.canSend(bot, weekly)).toBe(true);
    expect(world.player('stranger', { member: false }).canSee(weekly)).toBe(false);
  });

  it('hide the council channels from the players and show them to the bot and to administrators', () => {
    const council = councilChannel(world);
    const councilVoice = world.voiceChannel('Weekly Council', 'Duel Arena');
    const bot = world.discord.botUser.id;

    expect(alice.canSee(council)).toBe(false);
    expect(councilVoice.connectableBy(alice.user)).toBe(false);
    expect(world.discord.canSend(bot, council)).toBe(true);
    expect(councilVoice.connectableBy(bot)).toBe(true);
    expect(world.admin().canSee(council)).toBe(true);
  });

  it('let everyone join the lounge', () => {
    const lounge = world.voiceChannel('Weekly Lounge', 'Duel Arena');

    expect(lounge.connectableBy(alice.user)).toBe(true);
    expect(lounge.viewableBy(alice.user)).toBe(true);
  });

  it('set every permission explicitly, by role or member', () => {
    for (const name of ['duel-weekly', 'duel-weekly-council']) {
      const overwrites = [...world.channel(name).permissionOverwrites.cache.values()];
      expect(overwrites.map((overwrite) => overwrite.id)).toEqual([world.discord.guild.id, world.discord.botUser.id]);
    }
    for (const name of ['Weekly Lounge', 'Weekly Council']) {
      const overwrites = [...world.voiceChannel(name, 'Duel Arena').permissionOverwrites.cache.values()];
      expect(overwrites.map((overwrite) => overwrite.id)).toEqual([world.discord.guild.id, world.discord.botUser.id]);
    }
  });

  describe('the council', () => {
    const grant = (player: ScriptedPlayer) =>
      world.discord.setOverwriteManually(councilChannel(world), player.user, {
        allow: PermissionFlagsBits.ViewChannel,
      });
    const info = (player: ScriptedPlayer) =>
      player.slash('tournament_info', { in: weeklyChannel(world) }).then((reply) => reply.content);

    it('is nobody but the administrators to begin with', async () => {
      expect(await service(world).isCouncil(alice.id)).toBe(false);
      expect(await service(world).isCouncil(world.admin().id)).toBe(true);
      expect(await info(alice)).toBe('Only the tournament council and administrators can do that.');
      expect(await info(world.admin())).toBe('**Duel Arena** has no active tournament.');
    });

    it('is whoever an administrator gives access to the council channel, from that moment on', async () => {
      grant(alice);

      expect(alice.canSee(councilChannel(world))).toBe(true);
      expect(await service(world).isCouncil(alice.id)).toBe(true);
      expect(await world.bot!.getTournaments()!.isCouncil(alice.id, 'duel')).toBe(true);
      expect(await info(alice)).toBe('**Duel Arena** has no active tournament.');
      // Somebody else is not council by that.
      expect(await info(world.player('bob'))).toBe('Only the tournament council and administrators can do that.');
    });

    it('is per gamemode', async () => {
      grant(alice);

      expect(await service(world, 'solo').isCouncil(alice.id)).toBe(false);
      expect(await world.bot!.getTournaments()!.isCouncil(alice.id, 'solo')).toBe(false);
      expect(await world.bot!.getTournaments()!.isCouncil(alice.id, 'no-such-gamemode')).toBe(false);
      const reply = await alice.slash('tournament_info', { in: weeklyChannel(world), options: { gamemode: 'solo' } });
      expect(reply.content).toBe('Only the tournament council and administrators can do that.');
    });

    it('loses the right the moment the access is taken away', async () => {
      grant(alice);
      expect(await info(alice)).toContain('no active tournament');

      world.discord.removeOverwriteManually(councilChannel(world), alice.user);

      expect(await service(world).isCouncil(alice.id)).toBe(false);
      expect(await info(alice)).toBe('Only the tournament council and administrators can do that.');
    });

    it('can be a role: who has the role is council, who loses it is not', async () => {
      const role = world.discord.guild.addRole('referees', 0n);
      world.discord.setOverwriteManually(councilChannel(world), role, { allow: PermissionFlagsBits.ViewChannel });
      expect(await service(world).isCouncil(alice.id)).toBe(false);

      await alice.member!.roles.add(role);
      expect(await service(world).isCouncil(alice.id)).toBe(true);

      await alice.member!.roles.remove(role);
      expect(await service(world).isCouncil(alice.id)).toBe(false);
    });

    it('takes an interaction, a member or a user id', async () => {
      grant(alice);

      expect(await service(world).isCouncil(alice.id)).toBe(true);
      expect(await service(world).isCouncil({ user: { id: alice.id } })).toBe(true);
      expect(await service(world).isCouncil(alice.member as never)).toBe(true);
    });

    it('is not somebody who has left the server, even if their access is still on the channel', async () => {
      grant(alice);
      alice.leaveGuild();

      expect(await service(world).isCouncil(alice.id)).toBe(false);
    });

    it('gets the council voice channel too, with the next tick, and loses it the same way', async () => {
      const councilVoice = world.voiceChannel('Weekly Council', 'Duel Arena');
      grant(alice);
      expect(councilVoice.connectableBy(alice.user)).toBe(false);

      // Without a tournament the tick only looks after the channels, every five minutes.
      await world.advance(IDLE_TICK_MS);
      expect(councilVoice.connectableBy(alice.user)).toBe(true);
      expect(councilVoice.connectableBy(world.player('bob').user)).toBe(false);

      world.discord.removeOverwriteManually(councilChannel(world), alice.user);
      await world.advance(IDLE_TICK_MS);
      expect(councilVoice.connectableBy(alice.user)).toBe(false);
    });

    it('gets it within one short tick while a tournament is active', async () => {
      await createTournament(world, { name: 'Test Cup' });
      const councilVoice = world.voiceChannel('Weekly Council', 'Duel Arena');
      grant(alice);

      await world.advance(TICK_MS);

      expect(councilVoice.connectableBy(alice.user)).toBe(true);
    });

    it('does not rewrite the voice channel permissions when nothing changed', async () => {
      grant(alice);
      await world.advance(IDLE_TICK_MS);
      const calls = world.discord.calls.filter((call) => call === 'permissionOverwrites.set').length;

      await world.advance(10 * IDLE_TICK_MS);

      expect(world.discord.calls.filter((call) => call === 'permissionOverwrites.set')).toHaveLength(calls);
    });

    it('keeps its members across a restart: the bot does not reset the council channel', async () => {
      grant(alice);
      await world.advance(TICK_MS);

      await world.restartBot();

      expect(alice.canSee(councilChannel(world))).toBe(true);
      expect(await service(world).isCouncil(alice.id)).toBe(true);
      expect(world.voiceChannel('Weekly Council', 'Duel Arena').connectableBy(alice.user)).toBe(true);
    });

    it('is made private again on startup if somebody opened the council channel to everyone, keeping its members', async () => {
      grant(alice);
      await world.killBot();
      world.discord.setOverwriteManually(councilChannel(world), world.discord.guild.roles.everyone, {
        allow: PermissionFlagsBits.ViewChannel,
      });
      const bob = world.player('bob');
      expect(bob.canSee(councilChannel(world))).toBe(true);

      await world.boot();

      expect(bob.canSee(councilChannel(world))).toBe(false);
      expect(await service(world).isCouncil(bob.id)).toBe(false);
      expect(await service(world).isCouncil(alice.id)).toBe(true);
    });
  });
});

describe('signing up', () => {
  let world: World;

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
  });

  afterEach(() => world.dispose());

  describe('with teams of two', () => {
    let players: ScriptedPlayer[];

    beforeEach(async () => {
      await createTournament(world, { name: 'Test Cup' });
      players = world.players('alice', 'bob', 'carol', 'dave', 'erin');
    });

    it('puts the first player on the waitlist until a second one completes the team', async () => {
      const [alice, bob] = players;

      const first = await alice.click(statusMessage(world), 'Enrol');
      expect(first.ephemeral).toBe(true);
      expect(first.content).toBe(
        '🕐 You are signed up for **Test Cup** and on the waitlist at position 1: 1 more player completes the next team.',
      );
      expect(roster(world)).toEqual({ in: [], waiting: ['alice'] });

      const second = await bob.click(statusMessage(world), 'Enrol');
      expect(second.content).toBe('✅ You are enrolled in **Test Cup**.');
      expect(roster(world)).toEqual({ in: ['alice', 'bob'], waiting: [] });
    });

    it('confirms by DM too, and tells a player who moved up from the waitlist', async () => {
      const [alice, bob] = players;
      await enrol(world, [alice, bob]);

      expect(dmTexts(alice)).toEqual([
        '🕐 You are signed up for **Test Cup** and on the waitlist at position 1: 1 more player completes the next team.',
      ]);
      expect(dmTexts(bob)).toEqual(['✅ You are enrolled in **Test Cup**.']);

      // alice was moved up by bob's sign-up: she hears about it once that has lasted a minute.
      await world.advance(60 * 1000 + TICK_MS);
      expect(dmTexts(alice)).toEqual([
        '🕐 You are signed up for **Test Cup** and on the waitlist at position 1: 1 more player completes the next team.',
        `✅ You have moved up from the waitlist: you are now enrolled in **Test Cup** (start <t:${seconds(START_AT)}:F> (<t:${seconds(START_AT)}:R>)).`,
      ]);
      // And only once.
      await world.advance(10 * 60 * 1000);
      expect(dmTexts(alice)).toHaveLength(2);
      expect(dmTexts(bob)).toHaveLength(1);
    });

    it('keeps the waitlist in sign-up order and promotes at the team boundary', async () => {
      await enrol(world, players);
      expect(roster(world)).toEqual({ in: ['alice', 'bob', 'carol', 'dave'], waiting: ['erin'] });

      const frank = world.player('frank');
      const reply = await frank.click(statusMessage(world), 'Enrol');

      expect(reply.content).toBe('✅ You are enrolled in **Test Cup**.');
      expect(roster(world)).toEqual({ in: ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'], waiting: [] });
    });

    it('lets a player withdraw; the next in line takes the place', async () => {
      const [alice, bob, , , erin] = players;
      await enrol(world, players);

      const reply = await withdraw(world, bob);

      expect(reply.content).toBe(
        'You have withdrawn from **Test Cup**. If you sign up again, you go to the end of the list.',
      );
      expect(roster(world)).toEqual({ in: ['alice', 'carol', 'dave', 'erin'], waiting: [] });
      await world.advance(60 * 1000 + TICK_MS);
      expect(dmTexts(erin).at(-1)).toContain('You have moved up from the waitlist');
      // Withdrawing is confirmed in the answer only.
      expect(dmTexts(bob)).toHaveLength(1);
      expect(dmTexts(alice).filter((text) => text.includes('moved up'))).toHaveLength(1);
    });

    it('sends the last player back to the waitlist when a withdrawal breaks their team, and tells them', async () => {
      const [alice, bob, carol, dave] = players;
      await enrol(world, [alice, bob, carol, dave]);
      await world.advance(2 * 60 * 1000);

      await withdraw(world, alice);

      expect(roster(world)).toEqual({ in: ['bob', 'carol'], waiting: ['dave'] });
      await world.advance(60 * 1000 + TICK_MS);
      expect(dmTexts(dave).at(-1)).toBe(
        '🕐 The places in **Test Cup** have changed, and there is no complete team for you any more: you are back on ' +
          'the waitlist at position 1: 1 more player completes the next team.',
      );
    });

    it('puts a player who signs up again at the end of the list', async () => {
      const [alice, bob, carol] = players;
      await enrol(world, [alice, bob, carol]);

      await withdraw(world, alice);
      const reply = await alice.click(statusMessage(world), 'Enrol');

      expect(reply.content).toBe(
        '🕐 You are signed up for **Test Cup** and on the waitlist at position 1: 1 more player completes the next team.',
      );
      expect(roster(world)).toEqual({ in: ['bob', 'carol'], waiting: ['alice'] });
    });

    it('answers a second click on Enrol without changing anything', async () => {
      const [alice, bob, carol] = players;
      await enrol(world, [alice, bob, carol]);
      const before = JSON.stringify(activeTournament(world).meta);

      const enrolled = await alice.click(statusMessage(world), 'Enrol');
      const waiting = await carol.click(statusMessage(world), 'Enrol');

      expect(enrolled.content).toBe('You are already enrolled in **Test Cup**.');
      expect(waiting.content).toBe(
        'You are already signed up for **Test Cup** and on the waitlist at position 1: 1 more player completes the next team.',
      );
      expect(JSON.stringify(activeTournament(world).meta)).toBe(before);
      expect(dmTexts(alice)).toHaveLength(1);
    });

    it('tells somebody who is not signed up that there is nothing to withdraw', async () => {
      const reply = await withdraw(world, players[0]);

      expect(reply.content).toBe('You are not signed up for this tournament.');
      expect(activeTournament(world).meta.enrolments).toEqual({});
    });

    it('keeps a record per player: status, times, and whether they were ever in', async () => {
      const [alice, bob, carol] = players;
      await enrol(world, [alice, bob]);
      await world.advance(5000);
      await enrol(world, [carol]);
      await withdraw(world, alice);

      const { enrolments } = activeTournament(world).meta;
      expect(enrolments[alice.id]).toEqual({
        playerId: alice.id,
        status: 'withdrawn',
        seq: 0,
        firstSignedUpAt: NOW,
        signedUpAt: NOW,
        statusSince: NOW + 5000,
        // She had a place in a team: that stays true after the withdrawal.
        everEnrolled: true,
        signUps: 1,
      });
      expect(enrolments[bob.id]).toMatchObject({ status: 'enrolled', everEnrolled: true, seq: 1 });
      // carol only ever waited ... until alice left and she formed a team with bob.
      expect(enrolments[carol.id]).toMatchObject({
        status: 'enrolled',
        everEnrolled: true,
        seq: 2,
        signedUpAt: NOW + 5000,
      });
      expect(Object.values(enrolments).every((enrolment) => !('teamId' in enrolment))).toBe(true);
    });

    it('does not mark somebody who only ever waited as ever enrolled', async () => {
      const [alice] = players;
      await enrol(world, [alice]);
      await withdraw(world, alice);

      expect(activeTournament(world).meta.enrolments[alice.id]).toMatchObject({
        status: 'withdrawn',
        everEnrolled: false,
      });
    });

    it('lets a player with closed DMs sign up all the same', async () => {
      const shy = world.player('shy', { dmsOpen: false });

      const reply = await shy.click(statusMessage(world), 'Enrol');

      expect(reply.content).toContain('You are signed up for **Test Cup**');
      expect(roster(world).waiting).toEqual(['shy']);
      expect(world.logs.error).toEqual([]);
    });
  });

  describe('with teams of one', () => {
    it('admits every player at once', async () => {
      await createTournament(world, { name: 'Duels', team_size: 1 });
      const players = world.players('alice', 'bob', 'carol');

      const replies = await enrol(world, players);

      expect(replies.map((reply) => reply.content)).toEqual(Array(3).fill('✅ You are enrolled in **Duels**.'));
      expect(roster(world)).toEqual({ in: ['alice', 'bob', 'carol'], waiting: [] });
    });

    it('with a team limit, waitlists everybody beyond it in order and promotes one by one', async () => {
      await world.dispose();
      world = await World.start({
        tournamentImages: 'none',
        gamemodes: duelWith({ teamSize: 1, settings: { base: { maxTeams: 4 } } }),
      });
      await createTournament(world, { name: 'Duels' });
      const players = world.players('p1', 'p2', 'p3', 'p4', 'p5', 'p6');

      const replies = await enrol(world, players);

      expect(replies[4].content).toBe(
        '🕐 You are signed up for **Duels** and on the waitlist at position 1: all teams are full, you move up when somebody withdraws.',
      );
      expect(replies[5].content).toContain('on the waitlist at position 2');
      expect(roster(world)).toEqual({ in: ['p1', 'p2', 'p3', 'p4'], waiting: ['p5', 'p6'] });

      await withdraw(world, players[1]);
      expect(roster(world)).toEqual({ in: ['p1', 'p3', 'p4', 'p5'], waiting: ['p6'] });
      await withdraw(world, players[0]);
      expect(roster(world)).toEqual({ in: ['p3', 'p4', 'p5', 'p6'], waiting: [] });
      await world.advance(MESSAGE_UPDATE_MS);
      expect(statusFields(statusMessage(world))['To run']).toBe(
        '✅ Enough players to run (4 teams).\nAll 4 teams are full; new sign-ups wait.',
      );
    });
  });

  describe('with teams of three', () => {
    it('promotes three at a time and demotes the rest of a broken team', async () => {
      await createTournament(world, { name: 'Trios', team_size: 3 });
      const players = world.players('p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7');

      const replies = await enrol(world, players.slice(0, 5));
      expect(replies.map((reply) => reply.content)).toEqual([
        '🕐 You are signed up for **Trios** and on the waitlist at position 1: 2 more players complete the next team.',
        '🕐 You are signed up for **Trios** and on the waitlist at position 2: 1 more player completes the next team.',
        '✅ You are enrolled in **Trios**.',
        '🕐 You are signed up for **Trios** and on the waitlist at position 1: 2 more players complete the next team.',
        '🕐 You are signed up for **Trios** and on the waitlist at position 2: 1 more player completes the next team.',
      ]);
      expect(roster(world)).toEqual({ in: ['p1', 'p2', 'p3'], waiting: ['p4', 'p5'] });

      await enrol(world, players.slice(5));
      expect(roster(world)).toEqual({ in: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'], waiting: ['p7'] });

      // p7 fills the gap p2 leaves; when p1 goes too, the second team is one short.
      await withdraw(world, players[1]);
      expect(roster(world)).toEqual({ in: ['p1', 'p3', 'p4', 'p5', 'p6', 'p7'], waiting: [] });
      await withdraw(world, players[0]);
      expect(roster(world)).toEqual({ in: ['p3', 'p4', 'p5'], waiting: ['p6', 'p7'] });
    });
  });

  describe('who may', () => {
    beforeEach(async () => {
      await createTournament(world, { name: 'Test Cup', team_size: 1 });
    });

    it('a player who is banned from the queues for missing a ready-up: penalties are for queues only', async () => {
      const match = await findMatch(world, 'duel-1v1', ['alice', 'bob']);
      await letReadyUpTimeOut(world, match, []);
      await world.advance(CLOSE_DELAY_MS);
      const [alice] = match.players;
      expect(isBlocked(world, alice)).toBe(true);
      expect((await alice.clickIn(world.channel('duel-1v1'), 'Join Queue')).content).toContain(
        'temporarily banned from the queues',
      );

      const reply = await alice.click(statusMessage(world), 'Enrol');

      expect(reply.content).toBe('✅ You are enrolled in **Test Cup**.');
      expect(isBlocked(world, alice)).toBe(true);
    });

    it('a player who waits in a queue, and one who is in a queue match; the queue is not touched', async () => {
      const [alice, bob, carol] = world.players('alice', 'bob', 'carol');
      await joinQueue(world.channel('duel-2v2'), [alice]);
      const match = await findMatch(world, 'duel-1v1', ['bob', 'carol']);

      const replies = await enrol(world, [alice, bob]);

      expect(replies.map((reply) => reply.content)).toEqual(Array(2).fill('✅ You are enrolled in **Test Cup**.'));
      expect(world.playerDoc(alice)).toMatchObject({ currentQueues: ['duel_2v2'] });
      expect(world.playerDoc(bob)).toMatchObject({ currentMatch: match.id });
      expect(match.doc().state).toBe('ready_up');
    });

    it('a player in the tournaments of two gamemodes at once', async () => {
      await createTournament(world, { name: 'Other Cup' }, 'solo');
      const alice = world.player('alice');

      await alice.click(statusMessage(world, 'duel'), 'Enrol');
      await alice.click(statusMessage(world, 'solo'), 'Enrol');

      expect(roster(world, 'duel').in).toEqual(['alice']);
      expect(roster(world, 'solo').in).toEqual(['alice']);
    });
  });
});

describe('the status message', () => {
  let world: World;

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none' });
  });

  afterEach(() => world.dispose());

  it('is the one message in the weekly channel, with the tournament and its buttons', async () => {
    await createTournament(world, { name: 'Test Cup' });

    const weekly = weeklyChannel(world);
    const message = statusMessage(world);
    const { record } = activeTournament(world);
    expect(weekly.history).toEqual([message]);
    expect(message.content).toBe('');
    expect(message.embed?.title).toBe('🏆 Test Cup');
    expect(message.embed?.description).toBe(
      [
        '**Rated**',
        `**Start:** <t:${seconds(START_AT)}:F> (<t:${seconds(START_AT)}:R>)`,
        `**Check-in:** <t:${seconds(CHECKIN_AT)}:t> to <t:${seconds(FIRST_MATCHES_AT)}:t> (opens <t:${seconds(CHECKIN_AT)}:R>)`,
        `**First matches:** <t:${seconds(FIRST_MATCHES_AT)}:t>, when the teams are drawn`,
        '**Phase:** 🟢 Registration is open',
      ].join('\n'),
    );
    expect(statusFieldNames(message)).toEqual([
      'Format',
      'Enrolled (0 players, 0 teams)',
      'Waitlist (0)',
      'Maps (the first 5 are played)',
      'Council election (3 seats, 3 votes needed)',
      'To run',
      'Layout',
    ]);
    expect(statusFields(message)).toEqual({
      Format: 'Teams of 2 · 10-minute maps · best of 1, final best of 3 · at most 2 h 30',
      Enrolled: '*Nobody yet.*',
      Waitlist: '*Empty.*',
      Maps:
        `**Proposals** until <t:${seconds(CHECKIN_AT)}:F> (<t:${seconds(CHECKIN_AT)}:R>). Voting from then to ` +
        `<t:${seconds(FIRST_MATCHES_AT)}:t>, once you have checked in.\n*Nobody has proposed one yet.*`,
      'Council election': 'Nobody stands. If it stays so, the council does not change.',
      'To run': '⚠️ **8 more players needed to run** (at least 4 teams of 2).\n2 more players unlock another team.',
      Layout:
        '0 teams -> no layout yet, at least 4 teams are needed\nWith 4 teams: round robin, 3 rounds + final, about 1 h 31',
    });
    expect(message.embed?.footer?.text).toBe(
      'Sign up alone or make a team. Who has no complete team is drafted when check-in closes. You can withdraw until then.',
    );
    expect(message.buttons.map((button) => [button.label, button.customId, button.disabled])).toEqual([
      ['Enrol', `t:${record.id}:enrol`, false],
      ['Withdraw', `t:${record.id}:withdraw`, false],
      ['🔄 Refresh', `t:${record.id}:refresh`, false],
      ['👥 Team', `t:${record.id}:tm`, false],
      ['🗺️ Maps', `t:${record.id}:mm`, false],
      ['🗳️ Council', `t:${record.id}:em`, false],
    ]);
  });

  it("shows who is in, a team's worth per line, who waits, and what is missing", async () => {
    await createTournament(world, { name: 'Test Cup' });
    const players = world.players('alice', 'bob', 'carol', 'dave', 'erin');
    await enrol(world, players);
    await world.advance(MESSAGE_UPDATE_MS);

    const message = statusMessage(world);
    const [alice, bob, carol, dave, erin] = players;
    expect(statusFieldNames(message)).toEqual([
      'Format',
      'Enrolled (4 players, 2 teams)',
      'Waitlist (1)',
      'Maps (the first 5 are played)',
      'Council election (3 seats, 3 votes needed)',
      'To run',
      'Layout',
    ]);
    expect(statusFields(message)).toMatchObject({
      Enrolled: `\` 1\` ${alice.mention} ${bob.mention}\n\` 2\` ${carol.mention} ${dave.mention}`,
      Waitlist: `\` 1\` ${erin.mention}`,
      'To run': '⚠️ **3 more players needed to run** (at least 4 teams of 2).\n1 more player unlocks another team.',
    });
    // Still the same message: it is edited in place.
    expect(weeklyChannel(world).history).toEqual([message]);
    expect(message.editedTimestamp).not.toBeNull();
  });

  it('is updated after a withdrawal', async () => {
    await createTournament(world, { name: 'Test Cup' });
    const players = world.players('alice', 'bob', 'carol');
    await enrol(world, players);
    await withdraw(world, players[0]);
    await world.advance(MESSAGE_UPDATE_MS);

    expect(mentioned(world, statusFields(statusMessage(world)).Enrolled)).toEqual(['bob', 'carol']);
    expect(statusFields(statusMessage(world)).Waitlist).toBe('*Empty.*');
  });

  it('previews the layout for the teams that are in, recomputed with every change', async () => {
    await createTournament(world, { name: 'Duels', team_size: 1 });
    const players = world.players(...Array.from({ length: 17 }, (_, index) => `p${index + 1}`));
    const layoutAfter = async (count: number): Promise<string> => {
      const signedUp = Object.values(activeTournament(world).meta.enrolments).filter(
        (e) => e.status !== 'withdrawn',
      ).length;
      await enrol(world, players.slice(signedUp, count));
      await world.advance(MESSAGE_UPDATE_MS);
      return statusFields(statusMessage(world)).Layout;
    };

    expect(await layoutAfter(3)).toBe(
      '3 teams -> no layout yet, at least 4 teams are needed\nWith 4 teams: round robin, 3 rounds + final, about 1 h 31',
    );
    expect(await layoutAfter(4)).toBe('4 teams -> round robin, 3 rounds + final, about 1 h 31');
    expect(await layoutAfter(5)).toBe('5 teams -> round robin, 5 rounds + final, about 2 h 09');
    expect(await layoutAfter(6)).toBe('6 teams -> round robin, 5 rounds + final, about 2 h 09');
    expect(await layoutAfter(8)).toBe('8 teams -> Swiss, 4 rounds + final, about 1 h 50');
    expect(await layoutAfter(17)).toBe('17 teams -> Swiss, 6 rounds + final, about 2 h 28');
    expect(statusFields(statusMessage(world))['To run']).toBe(
      '✅ Enough players to run (17 teams).\n1 more player unlocks another team.',
    );

    // And back down when players leave.
    for (const player of players.slice(4)) await withdraw(world, player);
    await world.advance(MESSAGE_UPDATE_MS);
    expect(statusFields(statusMessage(world)).Layout).toBe('4 teams -> round robin, 3 rounds + final, about 1 h 31');
  });

  it('stays within Discord\'s limits with hundreds of players: the lists end in "+N more"', async () => {
    await createTournament(world, { name: 'Huge', team_size: 2 });
    const players = world.players(...Array.from({ length: 201 }, (_, index) => `p${index + 1}`));
    await enrol(world, players);
    await world.advance(MESSAGE_UPDATE_MS);

    const message = statusMessage(world);
    const fields = statusFields(message);
    expect(statusFieldNames(message)).toContain('Enrolled (200 players, 100 teams)');
    expect(fields.Enrolled.length).toBeLessThanOrEqual(1024);
    expect(fields.Enrolled).toMatch(/\n… \+\d+ more teams$/);
    const shown = fields.Enrolled.split('\n').length - 1;
    expect(fields.Enrolled).toContain(`… +${100 - shown} more teams`);
    expect(fields.Waitlist).toBe(`\` 1\` ${players[200].mention}`);
    expect(roster(world).in).toHaveLength(200);
    // The emulated Discord refuses a message that is too long: nothing was refused.
    expect(world.logs.error).toEqual([]);
  });

  it('truncates a long waitlist the same way', async () => {
    await world.dispose();
    world = await World.start({
      tournamentImages: 'none',
      gamemodes: duelWith({ teamSize: 1, settings: { base: { maxTeams: 4 } } }),
    });
    await createTournament(world, { name: 'Small' });
    await enrol(world, world.players(...Array.from({ length: 80 }, (_, index) => `p${index + 1}`)));
    await world.advance(MESSAGE_UPDATE_MS);

    const fields = statusFields(statusMessage(world));
    expect(statusFieldNames(statusMessage(world))).toContain('Waitlist (76)');
    expect(fields.Waitlist.length).toBeLessThanOrEqual(1024);
    expect(fields.Waitlist).toMatch(/\n… \+\d+ more players$/);
    expect(world.logs.error).toEqual([]);
  });

  it('is edited at most once per second however many players click', async () => {
    await createTournament(world, { name: 'Test Cup' });
    const edits = () => world.discord.calls.filter((call) => call === 'message.edit').length;
    const before = edits();

    await enrol(world, world.players('a', 'b', 'c', 'd', 'e', 'f'));
    await world.advance(MESSAGE_UPDATE_MS);

    expect(edits() - before).toBe(1);
  });

  it('is not edited by the tick when nothing changed', async () => {
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, world.players('a', 'b'));
    await world.advance(MESSAGE_UPDATE_MS);
    const edits = world.discord.calls.filter((call) => call === 'message.edit').length;

    await world.advance(20 * TICK_MS);

    expect(world.discord.calls.filter((call) => call === 'message.edit')).toHaveLength(edits);
  });

  it('Refresh shows what is stored and answers', async () => {
    await createTournament(world, { name: 'Test Cup' });
    const alice = world.player('alice');

    const reply = await alice.click(statusMessage(world), 'Refresh');

    expect(reply.content).toBe('The message is up to date.');
    expect(reply.ephemeral).toBe(true);
    expect(weeklyChannel(world).history).toHaveLength(1);
  });
});

describe('the announcement in the LFG channel', () => {
  let world: World;

  beforeEach(async () => {
    world = await World.start({ tournamentImages: 'none', gamemodes: TWO_GAMEMODES });
  });

  afterEach(() => world.dispose());

  it('is posted once when the tournament is created, pings the role and links to the weekly channel', async () => {
    await createTournament(world, { name: 'Test Cup', rated: false });

    const lfg = world.channel('duel-lfg');
    const role = world.discord.guild.roles.cache.find((candidate) => candidate.name === 'duel-lfg')!;
    expect(lfg.history.map((message) => message.content)).toEqual([
      `<@&${role.id}> 🏆 **Test Cup** is open for sign-up (unrated test): teams of 2, start ` +
        `<t:${seconds(START_AT)}:F> (<t:${seconds(START_AT)}:R>). Enrol in <#${weeklyChannel(world).id}>.`,
    ]);
    expect(activeTournament(world).meta.announcements).toEqual({ created: { lfgMessageId: lfg.history[0].id } });

    // Not again, whatever happens later.
    await enrol(world, world.players('a', 'b'));
    await world.advance(10 * TICK_MS);
    expect(lfg.history).toHaveLength(1);
  });

  it('is skipped for a gamemode without a ping role: there is no LFG channel', async () => {
    await createTournament(world, { name: 'Quiet Cup' }, 'solo');

    expect(world.textChannels('solo-lfg')).toEqual([]);
    expect(activeTournament(world, 'solo').meta).toMatchObject({
      channels: { lfgChannelId: null },
      announcements: { created: { lfgMessageId: null } },
    });
    expect(weeklyChannel(world, 'solo').history).toHaveLength(1);
    // The other gamemode's LFG channel is not used instead.
    expect(world.channel('duel-lfg').history).toEqual([]);
    expect(world.logs.error).toEqual([]);
  });

  it('is skipped, not fatal, when an administrator deleted the LFG channel', async () => {
    world.discord.deleteChannelManually(world.channel('duel-lfg'));

    const reply = await createTournament(world, { name: 'Test Cup' });

    expect(reply.content).toContain('Created **Test Cup**');
    expect(activeTournament(world).meta).toMatchObject({
      channels: { lfgChannelId: null },
      announcements: { created: { lfgMessageId: null } },
    });
    expect(weeklyChannel(world).history).toHaveLength(1);
  });

  it('is tried again by the next tick when Discord fails, and then posted once', async () => {
    world.discord.failNext('channel.send');

    await createTournament(world, { name: 'Test Cup' });
    // The first send (the status message) failed: nothing is posted yet, and nothing claims to be.
    expect(weeklyChannel(world).history).toEqual([]);
    expect(activeTournament(world).meta.statusMessageId).toBeNull();

    await world.advance(TICK_MS);

    expect(weeklyChannel(world).history).toHaveLength(1);
    expect(world.channel('duel-lfg').history).toHaveLength(1);
    expect(activeTournament(world).meta.statusMessageId).toBe(weeklyChannel(world).history[0].id);
    await world.advance(5 * TICK_MS);
    expect(weeklyChannel(world).history).toHaveLength(1);
    expect(world.channel('duel-lfg').history).toHaveLength(1);
  });
});
