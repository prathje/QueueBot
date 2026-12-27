/** What must not be possible with simulated players, and where they must not turn up. */
import { CommandOptions, InteractionResult, World } from '../emulator';
import { appoint, comparable, consoleOf, decide, lastPost, stateOf, undo } from './council_helpers';
import { OBSERVER } from '../emulator/discord';
import { draw } from './review7_walk';
import { banUntilDecided, startMatch, vote } from './helpers';
import {
  expectNoTrace,
  finishSolo,
  getGoing,
  nextMatch,
  Solo,
  soloGamemodes,
  startSolo,
  testFill,
  testSim,
  voteFor,
} from './solo_helpers';
import {
  activeTournament,
  checkIn,
  createTournament,
  enrol,
  lastTournament,
  MINUTE,
  passStart,
  startNow,
  statusMessage,
  TICK_MS,
  weeklyChannel,
} from './tournament_helpers';
import { passClose, pickAll, weeklyGamemodes } from './weekly_helpers';

const ONES: CommandOptions = { name: 'Trial Cup', team_size: 1, rated: false };
let world: World;
afterEach(() => world?.dispose());

const simIds = (): string[] =>
  Object.keys(lastTournament(world).meta.enrolments).filter((playerId) => playerId.startsWith('sim-'));
const active = (): string[] =>
  Object.values(lastTournament(world).meta.enrolments)
    .filter(({ status }) => status !== 'withdrawn')
    .map(({ playerId }) => playerId);

describe('who may, and when', () => {
  it('without the switch: the commands are not registered, and the bot refuses one that still is', async () => {
    world = await World.start({ gamemodes: soloGamemodes(), testPlayers: true });
    const { commands } = world.discord;
    await world.shutdownBot();
    delete process.env.TOURNAMENT_TEST_PLAYERS;
    await world.boot();
    expect(commands.length - world.discord.commands.length).toBe(2);
    expect(JSON.stringify(world.discord.commands)).not.toMatch(/tournament_test|imulated/);
    // As if Discord still offered them.
    world.discord.commands = commands;
    await createTournament(world, ONES);
    const before = JSON.stringify(lastTournament(world));
    expect((await testFill(world, { count: 4 })).content).toContain('Simulated players are switched off on this bot');
    expect((await testSim(world, 'withdraw', 1)).content).toContain('switched off');
    expect(JSON.stringify(lastTournament(world))).toBe(before);
  });

  it('only administrators, not even the council', async () => {
    world = await World.start({ gamemodes: soloGamemodes(), testPlayers: true });
    await createTournament(world, ONES);
    const eve = world.player('eve');
    const judge = appoint(world, 'judge');
    for (const player of [eve, judge]) {
      const replies: InteractionResult[] = [
        await player.trySlash('tournament_test_fill', {
          in: weeklyChannel(world),
          options: { count: 4 },
          force: true,
        }),
        await player.trySlash('tournament_test_sim', {
          in: weeklyChannel(world),
          options: { action: 'remove' },
          force: true,
        }),
      ];
      for (const reply of replies) {
        expect(reply.content).toBe('You need to be an administrator to use this command.');
        expect(reply.ephemeral).toBe(true);
      }
    }
    expect(simIds()).toEqual([]);
  });

  it('not in a rated tournament, nor without one', async () => {
    world = await World.start({ gamemodes: soloGamemodes(), testPlayers: true });
    expect((await testFill(world, { count: 4 })).content).toBe('This gamemode has no active tournament.');
    await createTournament(world, { ...ONES, rated: true });
    expect((await testFill(world, { count: 4 })).content).toContain('is rated: simulated players only play in an');
    expect((await testSim(world, 'remove')).content).toContain('is rated');
    expect(simIds()).toEqual([]);
  });

  it('not in the weekly tournament that a poll created', async () => {
    world = await World.start({ gamemodes: weeklyGamemodes(), testPlayers: true });
    const players = world.players('ann', 'bob', 'cat', 'dan');
    await pickAll(world, players, 1);
    await passClose(world);
    expect(activeTournament(world).record.status).toBe('active');
    expect((await testFill(world, { count: 4 })).content).toContain('is rated');
    expect(simIds()).toEqual([]);
  });

  it('not while it is played, and never more than 64', async () => {
    world = await World.start({ gamemodes: soloGamemodes(), testPlayers: true });
    await createTournament(world, ONES);
    await testFill(world, { count: 64 });
    expect((await testFill(world, { count: 1 })).content).toContain('at most 64 simulated players');
    expect(simIds()).toHaveLength(64);
    await testSim(world, 'remove');
    expect(active()).toEqual([]);
    // Taken out ones count: their numbers are not given out twice.
    expect((await testFill(world, { count: 1 })).content).toContain('at most 64');
  });

  it('after the start nobody joins, and they are not all taken out', async () => {
    const solo = await startSolo({ teamSize: 1, sims: 3 });
    world = solo.world;
    expect((await testFill(world, { count: 2 })).content).toContain('is over');
    expect((await testSim(world, 'remove')).content).toContain('one by one');
    expect((await testSim(world, 'miss_ready')).content).toContain('Say which one');
    expect((await testSim(world, 'withdraw', 99)).content).toContain('There is no 🤖 Sim 99');
    expect(simIds()).toHaveLength(3);
    expect(lastTournament(world).record.status).toBe('active');
  });

  it('ten fills at once: every sim has a number of its own', async () => {
    world = await World.start({ gamemodes: soloGamemodes(), testPlayers: true });
    await createTournament(world, ONES);
    await Promise.all(Array.from({ length: 10 }, () => testFill(world, { count: 3 })));
    expect(simIds()).toHaveLength(30);
    expect(new Set(simIds()).size).toBe(30);
  });

  it('taken out before the start: nothing is left of what they proposed and voted for', async () => {
    world = await World.start({ gamemodes: soloGamemodes(), testPlayers: true });
    await createTournament(world, ONES);
    await testFill(world, { count: 6 });
    expect(lastTournament(world).meta.mapVote?.proposals.length).toBeGreaterThan(0);
    await testSim(world, 'remove', 2);
    expect(active()).not.toContain('sim-2');
    await testSim(world, 'remove');
    const { meta } = lastTournament(world);
    expect(active()).toEqual([]);
    expect(meta.mapVote).toEqual({ proposals: [], votes: {} });
    expect(Object.keys(meta.election?.candidates ?? {})).toEqual([]);
    expect((await testSim(world, 'withdraw', 2)).content).toContain('not playing in this tournament');
  });

  it('the tournament goes on when the switch is off after a restart, but nobody can direct them any more', async () => {
    const solo = await startSolo({ teamSize: 1, sims: 3 });
    world = solo.world;
    await world.shutdownBot();
    delete process.env.TOURNAMENT_TEST_PLAYERS;
    await world.boot();
    await world.advance(TICK_MS);
    await finishSolo(solo);
    expect(lastTournament(world).record.status).toBe('completed');
    expectNoTrace(world);
  });
});

describe('forged ids', () => {
  it('a player under the name of a sim is an ordinary player', async () => {
    world = await World.start({ gamemodes: soloGamemodes(), testPlayers: true });
    await createTournament(world, ONES);
    const mallory = world.player('sim-1', { nickname: '🤖 Sim 1' });
    await enrol(world, [mallory]);
    await testFill(world, { count: 3 });
    expect(active().sort()).toEqual([mallory.id, 'sim-1', 'sim-2', 'sim-3'].sort());
    await testSim(world, 'remove', 1);
    expect(active()).toContain(mallory.id);
    expect(mallory.id).toMatch(/^\d+$/);
  });

  it('a forged vote for the simulated candidate gives it no seat; forged ids of others change nothing', async () => {
    let refused: InteractionResult[] = [];
    const solo = await startSolo({
      teamSize: 2,
      sims: 7,
      extra: { councilMinVotes: 1 },
      beforeStart: async (w, me) => {
        const act = (action: string, value: string): Promise<InteractionResult> =>
          me.sendSelect(statusMessage(w), `t:${activeTournament(w).record.id}:${action}`, [value]);
        await act('ev', 'sim-1');
        refused = [await act('ev', 'sim-5'), await act('ev', 'sim-999'), await act('ev', 'sim-01')];
      },
    });
    world = solo.world;
    expect(refused).toHaveLength(3);
    expect(lastTournament(world).meta.election?.result?.winners).toEqual([]);
    // Every other button with a made-up player or match.
    const { id } = lastTournament(world).record;
    const before = lastTournament(world).events.length;
    const match = await nextMatch(solo);
    for (const customId of [`ready_sim-1`, `vote_team1_sim-1`, `vote_team1_${id}`, `t:${id}:wd:sim-2`]) {
      await solo.me.sendClick(match.channel.history[0], customId).catch(() => undefined);
    }
    expect(lastTournament(world).events).toHaveLength(before);
    expect(match.doc().state).toBe('ready_up');
  });
});

describe('where a sim must not turn up', () => {
  /** Whatever the bot asks Discord for, with whom. */
  const watch = (w: World): (() => string) => {
    const spy = jest.spyOn(w.discord, 'rest');
    return () =>
      JSON.stringify(spy.mock.calls.map(([call, target]) => [call, (target as { userId?: string })?.userId ?? null]));
  };

  it('requests, DMs, permissions, voice, webhooks, exports, ratings, the leaderboard', async () => {
    let asked = (): string => '';
    const solo: Solo = await startSolo({
      teamSize: 2,
      sims: 7,
      beforeStart: async (w) => {
        asked = watch(w);
      },
    });
    world = solo.world;
    const match = await nextMatch(solo);
    await getGoing(solo, match);
    const voice = world.voiceChannels();
    await voteFor(solo, match, true);
    await finishSolo(solo, (game) => game % 2 === 0);
    await world.advance(20 * MINUTE);

    expect(asked()).not.toContain('sim-');
    expect(asked()).toContain(solo.me.id);
    expect(voice.flatMap((channel) => [...channel.permissionOverwrites.cache.keys()]).join()).not.toContain('sim');
    expectNoTrace(world);
    const leaderboard = world.channel('duel-leaderboard');
    for (const name of ['export_matches', 'export_players']) {
      const reply = await world.admin().slash(name, { in: leaderboard });
      for (const file of reply.files) expect(file.data.toString()).not.toMatch(/sim/i);
    }
    expect(JSON.stringify(leaderboard.history.map(({ embeds }) => embeds))).not.toContain('Sim');
    expect(world.db.docs('Player').every(({ discordId }) => /^\d+$/.test(discordId))).toBe(true);
  });

  it.each(['before the start', 'while it is played'])('every menu of the council, %s', async (when) => {
    const texts: string[] = [];
    let crawled = 0;
    const crawl = async (w: World): Promise<void> => {
      const judge = appoint(w, 'crawler');
      OBSERVER.seen = (shown, kind) => {
        texts.push(draw(shown, kind));
      };
      for (const { customId } of consoleOf(w).buttons) {
        const seen = new Set<string>();
        const open = async (path: string[]): Promise<void> => {
          let panel = await judge.sendClick(consoleOf(w), customId);
          for (const value of path) {
            const menu = panel.message?.selects[0];
            if (!panel.message || !menu) return;
            panel = await judge.sendSelect(panel.message, menu.customId, [value]);
          }
          crawled++;
          if (path.length === 3) return;
          for (const { value, label } of panel.message?.selects[0]?.options ?? []) {
            const shape = `${path.length} ${`${path.at(-1)} ${value} ${label}`.replace(/\d+/g, '#')}`;
            if (seen.has(shape)) continue;
            seen.add(shape);
            await open([...path, value]);
          }
        };
        await open([]);
      }
      OBSERVER.seen = null;
    };
    const early = when === 'before the start';
    const solo = await startSolo({
      teamSize: 2,
      sims: 8,
      fill: { game_seconds: 300 },
      beforeStart: early ? crawl : undefined,
    });
    world = solo.world;
    if (!early) await crawl(world);
    expect(crawled).toBeGreaterThan(20);
    expect(texts.join('\n')).toContain('🤖 Sim 3');
    expect(texts.filter((text) => /<@!?sim|(?<![\w-])sim-\d/.test(text))).toEqual([]);
    expect(world.logs.error).toEqual([]);
  });

  it('the council takes a sim out, keeps it from the queues, and undoes both', async () => {
    const solo = await startSolo({ teamSize: 2, sims: 8, fill: { game_seconds: 300 } });
    world = solo.world;
    const before = comparable(stateOf(world));
    const { id: team } = stateOf(world).teams.find(({ players }) => players.includes('sim-1'))!;
    await decide(world, solo.judge, 'Players & teams', [team, 'p:sim-1', 'remove:noshow']);
    const withdrawn = lastPost(world);
    expect(withdrawn.content).toContain('🤖 Sim 1');
    await decide(world, solo.judge, 'Players & teams', ['queues', 'sim-2', 'release']);
    const released = lastPost(world);
    expect(released.content).toContain('🤖 Sim 2');
    await undo(world, solo.judge, withdrawn);
    await undo(world, solo.judge, released);
    expect(comparable(stateOf(world))).toEqual(before);
    await finishSolo(solo);
    expect(world.logs.error).toEqual([]);
    expectNoTrace(world);
  });

  it('a trial does not make its player eligible for a weekly, and leaves the queues as they were', async () => {
    const solo = await startSolo({ teamSize: 1, sims: 3 });
    world = solo.world;
    await finishSolo(solo);
    await world.advance(20 * MINUTE);
    const before = world.results().length;
    expect(world.results().every(({ rated }) => rated === false)).toBe(true);
    world.player('bob');
    const match = await startMatch(world, 'duel-1v1', ['me', 'bob']);
    await banUntilDecided(world, match);
    await vote(match, match.players, 'Red Wins');
    await world.settle();
    expect(world.results().filter(({ rated }) => rated !== false)).toHaveLength(1);
    expect(world.results()).toHaveLength(before + 1);
    // The queue match is a real one: rated, and reported.
    expect(world.ratings()).toHaveLength(2);
    expect(world.webhookPosts).toHaveLength(1);
  });

  it.each([
    { minRatedMatches: 0, elected: true },
    { minRatedMatches: 1, elected: false },
  ])(
    'their votes count only where nobody has to have played ($minRatedMatches)',
    async ({ minRatedMatches, elected }) => {
      const solo = await startSolo({
        teamSize: 1,
        sims: 5,
        extra: { councilMinVotes: 2 },
        tournament: { minRatedMatches },
        beforeStart: async (w, me) => {
          await w.db.models.MatchResult.insertMany([
            {
              matchId: 'queue-1',
              queueId: 'q',
              gamemodeId: 'duel',
              winningTeam: 1,
              map: 'ctf_one',
              teams: { team1: [me.id], team2: ['x'] },
              players: [me.id, 'x'],
              startedAt: new Date(),
              completedAt: new Date(),
            },
          ]);
          await me.sendSelect(statusMessage(w), `t:${activeTournament(w).record.id}:es`, []);
        },
      });
      world = solo.world;
      const { election } = lastTournament(world).meta;
      expect(Object.keys(election!.candidates)).toContain(solo.me.id);
      expect(election!.result!.winners.map(({ playerId }) => playerId)).toEqual(elected ? [solo.me.id] : []);
    },
  );

  it('a tournament without sims reads the same with the switch on and off', async () => {
    const texts: string[] = [];
    for (const testPlayers of [false, true]) {
      world = await World.start({ gamemodes: soloGamemodes(), testPlayers });
      const players = world.players('ann', 'bob', 'cat', 'dan');
      await createTournament(world, ONES);
      await enrol(world, players);
      await startNow(world);
      await checkIn(world, players);
      await passStart(world);
      texts.push(
        JSON.stringify(world.channels().map((c) => ('history' in c ? c.history.map(({ text }) => text) : ''))),
      );
      expect(lastTournament(world).meta).not.toHaveProperty('sims');
      if (!testPlayers) await world.dispose();
    }
    const plain = (text: string): string => text.replace(/[0-9a-f]{8}(-[0-9a-f-]+)?/g, 'id');
    expect(plain(texts[1])).toBe(plain(texts[0]));
    expect(texts[1]).not.toContain('🤖');
  });
});
