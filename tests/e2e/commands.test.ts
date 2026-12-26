import { EmulatedCommandInteraction, EmulatedTextChannel, ScriptedPlayer, World } from '../emulator';
import { CLOSE_DELAY_MS, MESSAGE_UPDATE_MS, RunningMatch, fields, joinQueue, startMatch, vote } from './helpers';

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
      'queue_map_add',
      'queue_map_remove',
      'queue_unban',
      'export_matches',
      'export_players',
    ]);
    expect(world.discord.commands.every((command) => command.default_member_permissions === '8')).toBe(true);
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
      await alice.slash('queue_map_add', { in: queue, force: true, options: { map: 'dm_new' } }),
      await alice.slash('queue_map_remove', { in: queue, force: true, options: { map: 'ctf_one' } }),
      await alice.slash('queue_unban', { in: queue, force: true, options: { user: alice.id } }),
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
        'matchId,gamemodeId,queueId,map,winningTeam,completedAt,team1Count,team2Count,team1Ids,team2Ids,team1Names,team2Names',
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
