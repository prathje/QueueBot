import { EmulatedCommandInteraction, EmulatedTextChannel, ScriptedPlayer, World } from '../emulator';
import {
  CLOSE_DELAY_MS,
  MESSAGE_UPDATE_MS,
  READY_TIMEOUT_MS,
  RunningMatch,
  fields,
  findMatch,
  joinQueue,
  penaltyOf,
  readyUp,
  startMatch,
  vote,
  IDLE_CHANNELS,
} from './helpers';

const FOUR = ['alice', 'bob', 'carol', 'dave'];

describe('slash commands', () => {
  let world: World;
  let admin: ScriptedPlayer;
  let queue: EmulatedTextChannel;
  let leaderboard: EmulatedTextChannel;

  beforeEach(async () => {
    world = await World.start();
    admin = world.admin();
    queue = world.channel('duel-2v2');
    leaderboard = world.channel('duel-leaderboard');
  });

  afterEach(() => world.dispose());

  it('are deployed for administrators only', () => {
    expect(world.discord.commands.map((command) => command.name)).toEqual([
      'queue_disable',
      'queue_enable',
      'queue_set_algorithm',
      'queue_set_map_selection',
      'queue_map_add',
      'queue_map_remove',
      'queue_unban',
      'match_force_result',
      'match_cancel',
      'export_matches',
      'export_players',
      'tournament_create',
      'tournament_cancel',
      'tournament_start_now',
      'tournament_close_poll',
      'tournament_council',
      'tournament_info',
      'tournament_log',
      'tournament_undo',
    ]);
    // All but those the tournament council may use (the bot checks who that is).
    expect(
      world.discord.commands
        .filter((command) => command.default_member_permissions !== '8')
        .map((command) => command.name),
    ).toEqual(['tournament_info', 'tournament_log', 'tournament_undo']);
    // Discord does not offer the commands to anyone else:
    expect(() => world.discord.validateCommand(world.player('alice').id, 'queue_disable', {})).toThrow(/not available/);
  });

  it('are checked by the bot itself: it does not trust Discord to only deliver them from administrators', async () => {
    // What happens if a server admin overrides the command permissions in the integration settings.
    const alice = world.player('alice');
    const replies = [
      await alice.slash('queue_disable', { in: queue, force: true }),
      await alice.slash('queue_enable', { in: queue, force: true }),
      await alice.slash('queue_set_algorithm', { in: queue, force: true, options: { algorithm: 'random teams' } }),
      await alice.slash('queue_set_map_selection', { in: queue, force: true, options: { mode: 'ban' } }),
      await alice.slash('queue_map_add', { in: queue, force: true, options: { map: 'dm_new' } }),
      await alice.slash('queue_map_remove', { in: queue, force: true, options: { map: 'ctf_one' } }),
      await alice.slash('queue_unban', { in: queue, force: true, options: { user: alice.id } }),
      await alice.slash('match_force_result', { in: queue, force: true, options: { match: 'abcdef12', team: 'red' } }),
      await alice.slash('match_cancel', { in: queue, force: true, options: { match: 'abcdef12' } }),
      await alice.slash('export_matches', { in: leaderboard, force: true }),
      await alice.slash('export_players', { in: leaderboard, force: true }),
    ];
    await world.advance(MESSAGE_UPDATE_MS);

    for (const reply of replies) {
      expect(reply.content).toBe('You need to be an administrator to use this command.');
      expect(reply.ephemeral).toBe(true);
      expect(reply.files).toEqual([]);
    }
    expect(queue.history[0].findButton('Join Queue')?.disabled).toBe(false);
    expect(fields(queue.history[0])).toMatchObject({ Algorithm: 'fair teams' });
    expect(fields(queue.history[0])).not.toHaveProperty('Map Selection');
    expect(queue.history[0].text).not.toContain('dm_new');
    expect(queue.history[0].text).toContain('ctf_one');
  });

  it('are accepted from an administrator', async () => {
    const reply = await admin.slash('queue_disable', { in: queue });

    expect(reply.content).toBe('Queue **Duel 2v2** has been disabled. All players have been removed.');
  });

  describe('when a command fails', () => {
    const FAILED = 'An error occurred while executing the command.';

    it('tells the admin so', async () => {
      await joinQueue(queue, [world.player('alice')]);
      world.db.failNext('Player.updateOne');

      const reply = await admin.slash('queue_disable', { in: queue });

      expect(reply.content).toBe(FAILED);
      expect(reply.ephemeral).toBe(true);
    });

    // The error answer used to be a second reply(), which throws for an interaction that was already answered or
    // deferred - an unhandled rejection of the event listener, on top of the original failure.
    /** Runs /queue_enable with a queue whose enable() does `before` with the interaction and then fails. */
    async function failAfter(before: (interaction: EmulatedCommandInteraction) => Promise<unknown>) {
      const interaction = new EmulatedCommandInteraction(world.discord, admin.user, queue, 'queue_enable', {});
      const target = world.bot!.getGamemodes()[0].getQueueByChannelId(queue.id)!;
      jest.spyOn(target, 'enable').mockImplementationOnce(async () => {
        await before(interaction);
        throw new Error('failed after the answer');
      });
      return world.interact(interaction);
    }

    it('says so in a follow-up when the command had already been answered', async () => {
      const reply = await failAfter((interaction) => interaction.reply({ content: 'Working on it', ephemeral: true }));

      expect(reply.errors).toEqual([]);
      expect(reply.content).toBe('Working on it');
      expect(reply.followUps.map((message) => message.content)).toEqual([FAILED]);
    });

    it('says so in place of the "thinking..." when the command had been deferred', async () => {
      const reply = await failAfter((interaction) => interaction.deferReply({ ephemeral: true }));

      expect(reply.errors).toEqual([]);
      expect(reply.thinking).toBe(false);
      expect(reply.content).toBe(FAILED);
      expect(reply.ephemeral).toBe(true);
    });

    it('does not throw when Discord does not take the error answer either', async () => {
      await joinQueue(queue, [world.player('alice')]);
      world.db.failNext('Player.updateOne');
      world.discord.failNext('interaction.reply');

      const reply = await admin.trySlash('queue_disable', { in: queue });

      expect(reply.errors).toEqual([]);
      expect(reply.acknowledged).toBe(false);
      expect(world.logs.error.join('\n')).toContain('Could not tell the user that the slash command failed');
    });
  });

  describe('match_force_result / match_cancel', () => {
    const NO_PENALTY = { misses: 0, blockedUntil: null, reason: null, lastMissAt: null };
    let match: RunningMatch;
    let short: string;

    beforeEach(async () => {
      match = await startMatch(world, 'duel-2v2', FOUR);
      short = match.id.slice(0, 8);
    });

    describe('match_force_result', () => {
      it('sets the result of a running match: stored, rated and announced like a voted one', async () => {
        const reply = await admin.slash('match_force_result', {
          in: leaderboard,
          options: { match: short, team: 'blue' },
        });

        expect(reply.content).toBe(
          `Match \`${short}\` (Duel 2v2): the result has been set, **Blue** wins. The players were told in the match channel.`,
        );
        expect(reply.ephemeral).toBe(true);
        expect(match.doc()).toMatchObject({
          state: 'completed',
          outcome: 'completed',
          winningTeam: 2,
          resultSource: 'forced',
        });
        expect(world.results()).toHaveLength(1);
        expect(world.results()[0]).toMatchObject({ matchId: match.id, winningTeam: 2, resultSource: 'forced' });
        expect(world.ratings()).toHaveLength(4);
        expect(match.channel.latest?.content).toBe('🏆 **Match result set by an administrator:** Blue wins!');
        expect(world.channel('duel-results').history).toHaveLength(1);

        await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
        expect(match.doc().state).toBe('closed');
        for (const player of match.players) {
          expect(penaltyOf(world, player)).toEqual(NO_PENALTY);
          expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
        }
        expect(world.logs.error).toEqual([]);
      });

      it('shows the reason to the players', async () => {
        await admin.slash('match_force_result', {
          in: queue,
          options: { match: short, team: 'red', reason: 'Blue left the server' },
        });

        expect(match.channel.latest?.content).toBe(
          '🏆 **Match result set by an administrator:** Red wins!\nReason: Blue left the server',
        );
        expect(match.doc()).toMatchObject({ winningTeam: 1 });
      });

      it.each([
        ['the full id', (id: string) => id],
        ['the full id in upper case', (id: string) => id.toUpperCase()],
        ['the name of the match channel', (id: string) => `match-${id.slice(0, 8)}`],
        ['the short id with blanks around it', (id: string) => `  ${id.slice(0, 8)} `],
      ])('accepts %s', async (_name, form) => {
        const reply = await admin.slash('match_force_result', {
          in: queue,
          options: { match: form(match.id), team: 'red' },
        });

        expect(reply.content).toContain('the result has been set');
        expect(match.doc()).toMatchObject({ outcome: 'completed', winningTeam: 1 });
      });

      it('works while the match still waits for ready-ups, and nobody is penalised for not being ready', async () => {
        const waiting = await findMatch(world, 'duel-1v1', ['erin', 'frank']);

        const reply = await admin.slash('match_force_result', {
          in: queue,
          options: { match: waiting.id.slice(0, 8), team: 'red' },
        });
        await world.advance(READY_TIMEOUT_MS + CLOSE_DELAY_MS);

        expect(reply.content).toContain('(Duel 1v1): the result has been set, **Red** wins');
        expect(waiting.doc()).toMatchObject({ state: 'closed', outcome: 'completed', winningTeam: 1 });
        for (const player of waiting.players) expect(penaltyOf(world, player)).toEqual(NO_PENALTY);
        // The other match is untouched.
        expect(match.doc().state).toBe('in_progress');
      });

      it('does not change a match that is already decided', async () => {
        await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');

        const reply = await admin.slash('match_force_result', { in: queue, options: { match: short, team: 'blue' } });

        expect(reply.content).toBe(`Match \`${short}\` (Duel 2v2) is already over (completed); nothing was changed.`);
        expect(world.results()).toHaveLength(1);
        expect(world.results()[0]).toMatchObject({ winningTeam: 1, resultSource: 'votes' });
      });
    });

    describe('match_cancel', () => {
      it('cancels and closes a running match at once, without result, cooldown or penalty', async () => {
        const reply = await admin.slash('match_cancel', { in: leaderboard, options: { match: short } });

        expect(reply.content).toBe(
          `Match \`${short}\` (Duel 2v2) has been cancelled and closed. Its players can queue again right away.`,
        );
        expect(reply.ephemeral).toBe(true);
        expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled', discordChannelId: null });
        expect(match.channel.deleted).toBe(true);
        expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
        expect(world.results()).toEqual([]);
        expect(world.ratings()).toEqual([]);
        expect(world.channel('duel-results').history).toEqual([]);
        for (const player of match.players) {
          expect(penaltyOf(world, player)).toEqual(NO_PENALTY);
          expect(player.dms()[0].embed?.title).toBe('Match Cancelled ❌');
          expect((await player.clickIn(queue, 'Join Queue')).content).toBe('You joined the Duel 2v2 queue!');
        }
        expect(world.logs.error).toEqual([]);
      });

      it('says in the match channel that an administrator cancelled it, with the reason', async () => {
        const gate = world.discord.pause('channel.delete');

        const pending = admin.trySlash('match_cancel', {
          in: queue,
          options: { match: short, reason: 'Server is down' },
        });
        await gate.reached;
        const said = match.channel.latest;
        gate.release();
        await pending;

        expect(said?.content).toBe('❌ **Match force cancelled:** Server is down');
        expect(said?.embed?.description).toBe(
          'This match was cancelled by an administrator. You can join queues once this match closes.',
        );
      });

      it('cancels a match that still waits for ready-ups without banning those who were not ready', async () => {
        const waiting = await findMatch(world, 'duel-1v1', ['erin', 'frank']);
        await waiting.players[0].clickIn(waiting.channel, 'Ready Up!');

        await admin.slash('match_cancel', { in: queue, options: { match: waiting.id } });
        await world.advance(READY_TIMEOUT_MS + CLOSE_DELAY_MS);

        expect(waiting.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled' });
        for (const player of waiting.players) {
          expect(penaltyOf(world, player)).toEqual(NO_PENALTY);
          expect(world.playerDoc(player)?.currentQueues).toEqual([]);
        }
      });

      it('leaves the outcome of a match that is already decided', async () => {
        await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');

        const reply = await admin.slash('match_cancel', { in: queue, options: { match: short } });

        expect(reply.content).toBe(`Match \`${short}\` (Duel 2v2) is already over (completed); nothing was changed.`);
        expect(match.doc()).toMatchObject({ state: 'completed', outcome: 'completed', winningTeam: 1 });
        expect(match.channel.deleted).toBe(false);
      });
    });

    describe.each([
      ['match_force_result', { team: 'red' }],
      ['match_cancel', {}],
    ])('%s', (command, extra) => {
      const run = (id: string) => admin.slash(command, { in: queue, options: { match: id, ...extra } });

      it('refuses an id that no running match has', async () => {
        const reply = await run('0123abcd');

        expect(reply.content).toBe(
          'There is no running match with the id `0123abcd`. It may be over already, or the id is wrong.',
        );
        expect(reply.ephemeral).toBe(true);
        expect(match.doc().state).toBe('in_progress');
      });

      it('refuses a match that is closed', async () => {
        await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
        await world.advance(CLOSE_DELAY_MS);

        const reply = await run(match.id);

        expect(reply.content).toBe(
          `There is no running match with the id \`${match.id}\`. It may be over already, or the id is wrong.`,
        );
        expect(world.results()).toHaveLength(1);
        expect(world.results()[0]).toMatchObject({ winningTeam: 1 });
      });

      it('refuses something that is not a match id, instead of guessing from a few characters', async () => {
        for (const input of [short.slice(0, 7), short.slice(0, 1), '   ', 'match-']) {
          const reply = await run(input);
          expect(reply.content).toContain('is not a match id');
        }
        expect(match.doc().state).toBe('in_progress');
      });

      it('is refused for a non-admin even when Discord delivers it', async () => {
        const reply = await match.players[0].slash(command, {
          in: queue,
          force: true,
          options: { match: match.id, ...extra },
        });

        expect(reply.content).toBe('You need to be an administrator to use this command.');
        expect(match.doc()).toMatchObject({ state: 'in_progress', outcome: null });
      });

      it('reports a failure instead of leaving the admin with a spinner', async () => {
        const handler = world
          .bot!.getGamemodes()[0]
          .getAllQueues()
          .flatMap((q) => q.getActiveMatches())[0];
        jest
          .spyOn(handler, command === 'match_cancel' ? 'forceCancel' : 'forceResult')
          .mockRejectedValueOnce(new Error('broken'));

        const reply = await run(short);

        expect(reply.content).toBe('An error occurred while executing the command.');
        expect(reply.thinking).toBe(false);
      });
    });

    it('finds the match in whatever gamemode it runs', async () => {
      await world.dispose();
      const mode = (id: string, name: string) => ({
        id,
        pingRole: null,
        displayName: name,
        queues: [
          {
            id: `${id}_1v1`,
            displayName: `${name} 1v1`,
            mapPool: ['m'],
            playerCount: 2,
            matchmakingAlgorithm: 'random teams',
          },
        ],
      });
      world = await World.start({ gamemodes: [mode('alpha', 'Alpha'), mode('beta', 'Beta')] });
      admin = world.admin();
      const inAlpha = await startMatch(world, 'alpha-1v1', ['a1', 'a2']);
      const inBeta = await startMatch(world, 'beta-1v1', ['b1', 'b2']);

      const reply = await admin.slash('match_cancel', {
        in: world.channel('alpha-1v1'),
        options: { match: inBeta.id.slice(0, 8) },
      });

      expect(reply.content).toContain('(Beta 1v1) has been cancelled');
      expect(inBeta.doc().outcome).toBe('cancelled');
      expect(inAlpha.doc().state).toBe('in_progress');
    });
  });

  describe('export', () => {
    async function playOneMatch(): Promise<void> {
      const match = await startMatch(world, 'duel-2v2', FOUR);
      await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
      await world.advance(CLOSE_DELAY_MS);
    }

    it('refuses outside of a leaderboard channel', async () => {
      for (const channel of [queue, world.channel('duel-results')]) {
        const reply = await admin.slash('export_matches', { in: channel });

        expect(reply.content).toBe('This command can only be used in a leaderboard channel.');
        expect(reply.ephemeral).toBe(true);
        expect(reply.files).toEqual([]);
      }
    });

    it('says so when the gamemode has no matches', async () => {
      const reply = await admin.slash('export_matches', { in: leaderboard });

      expect(reply.content).toBe('No matches found for **duel**.');
      expect(reply.ephemeral).toBe(true);
    });

    it('exports the matches of the gamemode as a CSV attachment', async () => {
      await playOneMatch();
      const [result] = world.results();

      const reply = await admin.slash('export_matches', { in: leaderboard });

      expect(reply.content).toBe('Exported 1 matches · 4 players for **duel**.');
      expect(reply.ephemeral).toBe(true);
      expect(reply.files.map((file) => file.name)).toEqual(['matches-duel-2026-01-10.csv']);
      const [header, row, rest] = reply.files[0].data.toString('utf-8').split('\n');
      expect(header).toBe(
        'matchId,gamemodeId,queueId,map,winningTeam,completedAt,team1Count,team2Count,team1Ids,team2Ids,team1Names,team2Names,rated,tournamentId',
      );
      expect(row).toBe(
        [
          result.matchId,
          'duel',
          'duel_2v2',
          result.map,
          1,
          '2026-01-10T12:00:01.000Z',
          2,
          2,
          result.teams.team1.join(';'),
          result.teams.team2.join(';'),
          result.teams.team1.map((id: string) => world.playerById(id).name).join(';'),
          result.teams.team2.map((id: string) => world.playerById(id).name).join(';'),
          'true',
          '',
        ].join(','),
      );
      expect(rest).toBe('');
    });

    it('uses the server nickname and remembers it in the player document', async () => {
      const ally = world.player('alice', { nickname: 'Ally' });
      await playOneMatch();

      const first = await admin.slash('export_matches', { in: leaderboard });
      ally.member!.nickname = 'Changed Later';
      const second = await admin.slash('export_matches', { in: leaderboard });

      expect(first.files[0].data.toString()).toContain('Ally');
      expect(world.playerDoc(ally)?.displayName).toBe('Ally');
      // The cached name wins from then on.
      expect(second.files[0].data.toString()).toContain('Ally');
      expect(second.files[0].data.toString()).not.toContain('Changed Later');
    });

    it('falls back to the username for a player who left the server', async () => {
      await playOneMatch();
      world.player('bob').leaveGuild();

      const reply = await admin.slash('export_matches', { in: leaderboard });

      expect(reply.files[0].data.toString()).toContain('bob');
    });

    it('exports a per-player summary', async () => {
      await playOneMatch();

      const reply = await admin.slash('export_players', { in: leaderboard });

      expect(reply.content).toBe('Exported 1 matches · 4 players for **duel**.');
      expect(reply.files.map((file) => file.name)).toEqual(['players-duel-2026-01-10.csv']);
      const lines = reply.files[0].data.toString('utf-8').trimEnd().split('\n');
      expect(lines[0]).toBe('discordId,displayName,matches,wins,winratePercent,mu,sigma,ordinal,displayedRating');
      expect(lines).toHaveLength(5);
      expect(lines.slice(1).map((line) => line.split(',').slice(2, 5).join(','))).toEqual([
        '1,1,100.0',
        '1,1,100.0',
        '1,0,0.0',
        '1,0,0.0',
      ]);
    });

    it('reports a failure instead of leaving the admin with a spinner', async () => {
      world.db.failNext('MatchResult.find');

      const reply = await admin.slash('export_matches', { in: leaderboard });

      expect(reply.content).toBe('An error occurred while exporting. Check logs for details.');
    });
  });

  describe('queue commands', () => {
    it('refuse outside of a queue channel', async () => {
      for (const command of ['queue_disable', 'queue_enable']) {
        const reply = await admin.slash(command, { in: leaderboard });

        expect(reply.content).toBe('This command can only be used in a queue channel.');
        expect(reply.ephemeral).toBe(true);
      }
    });

    it('only affect the queue of the channel they are used in', async () => {
      await admin.slash('queue_disable', { in: queue });
      await world.advance(MESSAGE_UPDATE_MS);

      expect(fields(queue.history[0]).Status).toBe('🚫 **Queue Disabled**');
      expect(fields(world.channel('duel-1v1').history[0])['Players in Queue']).toBe('0/2');
    });

    describe('queue_disable / queue_enable', () => {
      it('removes the waiting players, disables the buttons and shows the status', async () => {
        const [alice, bob] = world.players('alice', 'bob');
        await joinQueue(queue, [alice, bob]);

        const reply = await admin.slash('queue_disable', { in: queue });
        await world.advance(MESSAGE_UPDATE_MS);

        expect(reply.content).toBe('Queue **Duel 2v2** has been disabled. All players have been removed.');
        expect(reply.ephemeral).toBe(true);
        expect(world.playerDoc(alice)?.currentQueues).toEqual([]);
        expect(fields(queue.history[0])).toEqual({ Status: '🚫 **Queue Disabled**', Algorithm: 'fair teams' });
        expect(queue.history[0].buttons.map((button) => [button.label, button.disabled])).toEqual([
          ['Join Queue', true],
          ['Leave Queue', true],
          ['🔥 Enable LFG', false],
          ['😴 Disable LFG', false],
        ]);
        // The removed players are not told.
        expect(alice.dms()).toEqual([]);
      });

      it('rejects a join that still gets through', async () => {
        await admin.slash('queue_disable', { in: queue });

        // The button is not disabled yet on a client that has not seen the update.
        const reply = await world.player('alice').clickIn(queue, 'Join Queue');

        expect(reply.content).toBe('This queue is currently disabled.');
        expect(world.playerDoc(world.player('alice'))).toBeUndefined();
      });

      it('keeps the other queue of a player who waited in two', async () => {
        const alice = world.player('alice');
        await alice.clickIn(queue, 'Join Queue');
        await alice.clickIn(world.channel('duel-1v1'), 'Join Queue');

        await admin.slash('queue_disable', { in: queue });

        expect(world.playerDoc(alice)?.currentQueues).toEqual(['duel_1v1']);
      });

      it('does not touch a match that is already running', async () => {
        const match = await startMatch(world, 'duel-2v2', FOUR);

        await admin.slash('queue_disable', { in: queue });
        await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');

        expect(match.doc().state).toBe('completed');
        expect(world.results()).toHaveLength(1);
      });

      it('accepts players again after queue_enable', async () => {
        await admin.slash('queue_disable', { in: queue });

        const reply = await admin.slash('queue_enable', { in: queue });
        await world.advance(MESSAGE_UPDATE_MS);

        expect(reply.content).toBe('Queue **Duel 2v2** has been enabled.');
        expect(fields(queue.history[0])).toEqual({ 'Players in Queue': '0/4', Algorithm: 'fair teams' });
        expect(queue.history[0].findButton('Join Queue')?.disabled).toBe(false);
        expect((await world.player('alice').clickIn(queue, 'Join Queue')).content).toBe(
          'You joined the Duel 2v2 queue!',
        );
      });

      describe('auto-join after a match, with the queue disabled meanwhile', () => {
        const REFUSED =
          'The **Duel 2v2** queue is currently disabled, so you were not put back into it automatically. ' +
          'Please join again once it is enabled.';
        const refusals = (player: ScriptedPlayer) =>
          player
            .dms()
            .map((message) => message.content)
            .filter((content) => content.includes('disabled'));
        let match: RunningMatch;

        beforeEach(async () => {
          match = await startMatch(world, 'duel-2v2', FOUR);
          await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
          await world.advance(MESSAGE_UPDATE_MS);
          await match.players[0].clickIn(match.channel, 'Auto-join');
          await match.players[1].clickIn(match.channel, 'Auto-join');
          await admin.slash('queue_disable', { in: queue });
        });

        // Auto-join used not to check whether the queue is disabled, so players ended up waiting in a queue that
        // never produces a match.
        it('does not auto-join players into a disabled queue', async () => {
          await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

          expect(world.playerDoc(match.players[0])?.currentQueues).toEqual([]);
          expect(world.playerDoc(match.players[1])?.currentQueues).toEqual([]);
          expect(world.matches({ matchId: match.id })[0].state).toBe('closed');
          expect(fields(queue.history[0])).toEqual({ Status: '🚫 **Queue Disabled**', Algorithm: 'fair teams' });
        });

        it('tells the players who asked for it by DM, and nobody else', async () => {
          await world.advance(CLOSE_DELAY_MS);

          expect(refusals(match.players[0])).toEqual([REFUSED]);
          expect(refusals(match.players[1])).toEqual([REFUSED]);
          expect(refusals(match.players[2])).toEqual([]);
          expect(refusals(match.players[3])).toEqual([]);
        });

        it('still closes the match when a player cannot be DMed', async () => {
          match.players[0].user.dmsOpen = false;

          await world.advance(CLOSE_DELAY_MS);

          expect(world.playerDoc(match.players[0])).toMatchObject({ currentQueues: [], currentMatch: null });
          expect(refusals(match.players[1])).toEqual([REFUSED]);
        });

        it('auto-joins again when the queue was enabled before the match closed', async () => {
          await admin.slash('queue_enable', { in: queue });

          await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

          expect(world.playerDoc(match.players[0])?.currentQueues).toEqual(['duel_2v2']);
          expect(refusals(match.players[0])).toEqual([]);
          expect(fields(queue.history[0])['Players in Queue']).toBe('2/4');
        });

        it('lets the refused players join by hand once the queue is enabled', async () => {
          await world.advance(CLOSE_DELAY_MS);
          await admin.slash('queue_enable', { in: queue });
          await world.advance(MESSAGE_UPDATE_MS);

          const reply = await match.players[0].clickIn(queue, 'Join Queue');

          expect(reply.content).toBe('You joined the Duel 2v2 queue!');
        });
      });
    });

    describe('queue_set_algorithm', () => {
      it('changes the algorithm and shows it', async () => {
        const reply = await admin.slash('queue_set_algorithm', { in: queue, options: { algorithm: 'random teams' } });
        await world.advance(MESSAGE_UPDATE_MS);

        expect(reply.content).toBe('Queue **Duel 2v2** algorithm set to **Random Teams**.');
        expect(fields(queue.history[0]).Algorithm).toBe('random teams');
      });

      it('only offers the known algorithms', () => {
        expect(world.discord.command('queue_set_algorithm')?.options[0].choices.map((c: any) => c.value)).toEqual([
          'random teams',
          'fair teams',
          'fair top 2',
          'fair top 3',
          'fair top 4',
        ]);
      });
    });

    describe('queue_set_map_selection', () => {
      const setMode = (mode: string, channel: EmulatedTextChannel = queue) =>
        admin.slash('queue_set_map_selection', { in: channel, options: { mode } });

      it('switches the queue to map bans and shows it', async () => {
        const reply = await setMode('ban');
        await world.advance(MESSAGE_UPDATE_MS);

        expect(reply.content).toBe(
          'Queue **Duel 2v2** map selection set to **Ban**: once everyone is ready, the teams take turns banning a ' +
            'map until one is left. This applies to new matches and lasts until the bot restarts.',
        );
        expect(reply.ephemeral).toBe(true);
        expect(fields(queue.history[0])).toEqual({
          'Players in Queue': '0/4',
          Algorithm: 'fair teams',
          'Map Selection': 'Map bans',
        });
      });

      it('switches the queue to a map vote, and back to a random map', async () => {
        const vote = await setMode('vote');
        await world.advance(MESSAGE_UPDATE_MS);
        expect(vote.content).toContain('map selection set to **Vote**: once everyone is ready, the players vote');
        expect(fields(queue.history[0])['Map Selection']).toBe('Map vote');

        const random = await setMode('random');
        await world.advance(MESSAGE_UPDATE_MS);
        expect(random.content).toBe(
          'Queue **Duel 2v2** map selection set to **Random**: the map is picked when a match is created. ' +
            'This applies to new matches and lasts until the bot restarts.',
        );
        expect(fields(queue.history[0])).toEqual({ 'Players in Queue': '0/4', Algorithm: 'fair teams' });
      });

      it('only offers the known modes', () => {
        expect(world.discord.command('queue_set_map_selection')?.options[0].choices.map((c: any) => c.value)).toEqual([
          'random',
          'ban',
          'vote',
        ]);
      });

      it('refuses a mode that is not one, should Discord ever deliver it', async () => {
        const reply = await admin.slash('queue_set_map_selection', {
          in: queue,
          force: true,
          options: { mode: 'coinflip' },
        });
        await world.advance(MESSAGE_UPDATE_MS);

        expect(reply.content).toBe('`coinflip` is not a map selection mode.');
        expect(fields(queue.history[0])).not.toHaveProperty('Map Selection');
      });

      it('only works in a queue channel, and only changes that queue', async () => {
        const elsewhere = await setMode('ban', leaderboard);
        await setMode('ban', world.channel('duel-1v1'));
        await world.advance(MESSAGE_UPDATE_MS);

        expect(elsewhere.content).toBe('This command can only be used in a queue channel.');
        expect(fields(world.channel('duel-1v1').history[0])['Map Selection']).toBe('Map bans');
        expect(fields(queue.history[0])).not.toHaveProperty('Map Selection');
      });

      it('the next match of the queue selects its map by ban; the other queue still gets a random map', async () => {
        await setMode('ban');

        const banned = await findMatch(world, 'duel-2v2', ['alice', 'bob', 'carol', 'dave']);
        const random = await findMatch(world, 'duel-1v1', ['erin', 'frank']);

        expect(banned.doc()).toMatchObject({
          map: null,
          mapPool: ['ctf_one', 'ctf_two', 'ctf_three'],
          mapSelection: { mode: 'ban', bans: [], votes: [] },
        });
        expect(['dm_one', 'dm_two']).toContain(random.doc().map);
        expect(random.doc()).not.toHaveProperty('mapPool');
        expect(random.doc()).not.toHaveProperty('mapSelection');
      });

      it('a match that is already running keeps the mode it was created with', async () => {
        const match = await findMatch(world, 'duel-2v2', ['alice', 'bob', 'carol', 'dave']);
        const map = match.doc().map;
        await setMode('ban');

        await readyUp(world, match);

        expect(match.doc()).toMatchObject({ state: 'in_progress', map });
      });

      it('is not stored: after a restart the queue is back on its configured mode', async () => {
        await setMode('ban');

        await world.restartBot();
        await world.advance(MESSAGE_UPDATE_MS);

        expect(fields(world.channel('duel-2v2').history[0])).toEqual({
          'Players in Queue': '0/4',
          Algorithm: 'fair teams',
        });
      });
    });

    describe('queue_map_add / queue_map_remove', () => {
      const pool = () => queue.history[0].embed?.description;

      it('adds a map to the pool', async () => {
        const reply = await admin.slash('queue_map_add', { in: queue, options: { map: 'ctf_new' } });
        await world.advance(MESSAGE_UPDATE_MS);

        expect(reply.content).toBe('Map **ctf_new** added to queue **Duel 2v2**.');
        expect(pool()).toBe('**Map Pool:** ctf_one, ctf_two, ctf_three, ctf_new');
      });

      it('refuses a map that is already in the pool', async () => {
        const reply = await admin.slash('queue_map_add', { in: queue, options: { map: 'ctf_one' } });

        expect(reply.content).toBe('Map **ctf_one** is already in the map pool for queue **Duel 2v2**.');
      });

      it('removes a map, but never the last one', async () => {
        const removed = await admin.slash('queue_map_remove', { in: queue, options: { map: 'ctf_two' } });
        await admin.slash('queue_map_remove', { in: queue, options: { map: 'ctf_three' } });
        const last = await admin.slash('queue_map_remove', { in: queue, options: { map: 'ctf_one' } });
        const unknown = await admin.slash('queue_map_remove', { in: queue, options: { map: 'nope' } });
        await world.advance(MESSAGE_UPDATE_MS);

        expect(removed.content).toBe('Map **ctf_two** removed from queue **Duel 2v2**.');
        expect(last.content).toBe('Map **ctf_one** could not be removed **Duel 2v2**.');
        expect(unknown.content).toBe('Map **nope** could not be removed **Duel 2v2**.');
        expect(pool()).toBe('**Map Pool:** ctf_one');
      });

      it('uses the changed pool for the next match', async () => {
        const duel = world.channel('duel-1v1');
        await admin.slash('queue_map_add', { in: duel, options: { map: 'dm_only' } });
        await admin.slash('queue_map_remove', { in: duel, options: { map: 'dm_one' } });
        await admin.slash('queue_map_remove', { in: duel, options: { map: 'dm_two' } });

        const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);

        expect(match.doc().map).toBe('dm_only');
      });
    });
  });
});
