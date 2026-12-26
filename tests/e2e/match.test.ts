import { ChannelType, OverwriteType } from 'discord.js';
import { EmulatedTextChannel, ScriptedPlayer, World } from '../emulator';
import {
  CANCEL_COOLDOWN_MS,
  CLOSE_DELAY_MS,
  MESSAGE_UPDATE_MS,
  READY_TIMEOUT_MS,
  RunningMatch,
  VOTE_TIMEOUT_MS,
  cancelCooldownRefusal,
  fields,
  findMatch,
  joinQueue,
  matchOf,
  penaltyOf,
  readyUp,
  staleClick,
  startMatch,
  vote,
  IDLE_CHANNELS,
  TOURNAMENT_CHANNELS,
} from './helpers';

const FOUR = ['alice', 'bob', 'carol', 'dave'];

function mentions(players: ScriptedPlayer[]): string {
  return players.map((player) => player.mention).join('\n');
}

describe('2v2 match', () => {
  let world: World;
  let queue: EmulatedTextChannel;
  let results: EmulatedTextChannel;

  beforeEach(async () => {
    world = await World.start();
    queue = world.channel('duel-2v2');
    results = world.channel('duel-results');
  });

  afterEach(() => world.dispose());

  describe('when the queue fills up', () => {
    let match: RunningMatch;

    beforeEach(async () => {
      match = await findMatch(world, 'duel-2v2', FOUR);
    });

    it('creates a text channel and a voice channel per team under the gamemode category', () => {
      const short = match.id.slice(0, 8);
      expect(
        world
          .channelsUnder('Duel Arena')
          .slice(IDLE_CHANNELS)
          .map((channel) => `${ChannelType[channel.type]} ${channel.name}`),
      ).toEqual([`GuildText match-${short}`, `GuildVoice Match ${short} - Red`, `GuildVoice Match ${short} - Blue`]);
    });

    it('stores the match with two teams of two and a map from the pool', () => {
      const doc = match.doc();
      const short = match.id.slice(0, 8);

      expect(doc).toMatchObject({
        queueId: 'duel_2v2',
        gamemodeId: 'duel',
        state: 'ready_up',
        readyPlayers: [],
        votes: { team1: [], team2: [], cancel: [] },
        startedAt: null,
        discordChannelId: match.channel.id,
        discordVoiceChannel1Id: world.voiceChannel(`Match ${short} - Red`).id,
        discordVoiceChannel2Id: world.voiceChannel(`Match ${short} - Blue`).id,
      });
      expect([...doc.players].sort()).toEqual(
        world
          .players(...FOUR)
          .map((player) => player.id)
          .sort(),
      );
      expect(doc.teams.team1).toHaveLength(2);
      expect(doc.teams.team2).toHaveLength(2);
      expect([...doc.teams.team1, ...doc.teams.team2].sort()).toEqual([...doc.players].sort());
      expect(['ctf_one', 'ctf_two', 'ctf_three']).toContain(doc.map);
      expect(world.matches()).toHaveLength(1);
    });

    it('shows the match channel to its players only', () => {
      const outsider = world.player('eve');

      for (const player of match.players) expect(player.canSee(match.channel)).toBe(true);
      expect(outsider.canSee(match.channel)).toBe(false);
      expect(world.admin().canSee(match.channel)).toBe(true);
      for (const player of match.players) expect(world.discord.canSend(player.id, match.channel)).toBe(true);
    });

    it('lets each team into its own voice channel only', () => {
      const [redVoice, blueVoice] = world.voiceChannels(/^Match /);

      for (const player of match.red) {
        expect(redVoice.connectableBy(player)).toBe(true);
        expect(blueVoice.connectableBy(player)).toBe(false);
      }
      for (const player of match.blue) {
        expect(blueVoice.connectableBy(player)).toBe(true);
        expect(redVoice.connectableBy(player)).toBe(false);
      }
      expect(redVoice.connectableBy(world.player('eve'))).toBe(false);
    });

    it('sends every player a DM with a link to the match channel', () => {
      for (const player of match.players) {
        const dms = player.dms();
        expect(dms).toHaveLength(1);
        expect(dms[0].content).toBe(
          `**Match Found:** https://discord.com/channels/${world.discord.guild.id}/${match.channel.id}`,
        );
        expect(dms[0].embed?.title).toBe('🎮 Match Found!');
        expect(fields(dms[0])).toEqual({
          'Match ID': match.id.slice(0, 8),
          Map: match.doc().map,
          Players: '4 players',
        });
      }
      expect(world.player('eve').dms()).toEqual([]);
    });

    it('posts the match message with teams, map, ready status and a ready button', () => {
      const [message] = match.channel.history;

      expect(match.channel.history).toHaveLength(1);
      expect(message.content).toBe(`Match found! ${match.players.map((player) => player.mention).join(' ')}`);
      expect(message.embed?.title).toBe(`Match ${match.id.slice(0, 8)}`);
      expect(message.embed?.description).toBe(`Map: **${match.doc().map}**`);
      expect(fields(message)).toEqual({
        Red: mentions(match.red),
        Blue: mentions(match.blue),
        'Ready Status': `0/4\n\n**Waiting for:**\n${mentions(match.players)}`,
      });
      expect(message.buttons.map((button) => button.label)).toEqual(['Ready Up!', '🔄 Refresh']);
    });

    it('marks the players as being in the match and empties the queue', async () => {
      for (const player of match.players) {
        expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: match.id });
      }
      await world.advance(MESSAGE_UPDATE_MS);
      expect(fields(queue.history[0])['Players in Queue']).toBe('0/4');
    });

    it('keeps a fifth player waiting for the next match', async () => {
      const eve = world.player('eve');
      await eve.clickIn(queue, 'Join Queue');

      await world.advance(MESSAGE_UPDATE_MS);

      expect(fields(queue.history[0])['Players in Queue']).toBe('1/4');
      expect(world.matches()).toHaveLength(1);
    });

    it('writes no result, no rating and nothing to the results channel yet', () => {
      expect(world.results()).toEqual([]);
      expect(world.ratings()).toEqual([]);
      expect(results.history).toEqual([]);
      expect(world.logs.error).toEqual([]);
    });
  });

  describe('ready-up', () => {
    let match: RunningMatch;

    beforeEach(async () => {
      match = await findMatch(world, 'duel-2v2', FOUR);
    });

    it('acknowledges each ready click privately and shows who is still missing', async () => {
      const [first, second] = match.players;

      const reply = await first.clickIn(match.channel, 'Ready Up!');
      await second.clickIn(match.channel, 'Ready Up!');
      await world.advance(MESSAGE_UPDATE_MS);

      expect(reply.content).toBe('You are ready!');
      expect(reply.ephemeral).toBe(true);
      expect(match.doc()).toMatchObject({ state: 'ready_up', readyPlayers: [first.id, second.id] });
      expect(fields(match.channel.history[0])['Ready Status']).toBe(
        `2/4\n\n**Waiting for:**\n${mentions(match.players.slice(2))}`,
      );
    });

    it('tells a player who clicks twice that they are already ready', async () => {
      await match.players[0].clickIn(match.channel, 'Ready Up!');

      const reply = await match.players[0].clickIn(match.channel, 'Ready Up!');

      expect(reply.content).toBe('You are already ready!');
      expect(match.doc().readyPlayers).toEqual([match.players[0].id]);
    });

    it('rejects someone who is not in the match', async () => {
      const reply = await world.admin().clickIn(match.channel, 'Ready Up!');

      expect(reply.content).toBe('You are not in this match!');
      expect(match.doc().readyPlayers).toEqual([]);
    });

    it('starts the match once everyone is ready', async () => {
      await readyUp(world, match);

      const doc = match.doc();
      expect(doc.state).toBe('in_progress');
      expect(doc.startedAt).toEqual(new Date('2026-01-10T12:00:00.000Z'));
      expect(match.channel.latest?.content).toBe('🎮 **Match started!** Good luck and have fun!');
      expect(fields(match.channel.history[0])).toEqual({
        Red: mentions(match.red),
        Blue: mentions(match.blue),
        Votes: 'Red: 0\nBlue: 0\nCancel: 0',
      });
      expect(match.channel.history[0].buttons.map((button) => button.label)).toEqual([
        'Red Wins',
        'Blue Wins',
        'Cancel Match',
        '🔄 Refresh',
      ]);
    });

    it('answers the refresh button', async () => {
      const reply = await match.players[0].clickIn(match.channel, 'Refresh');
      expect(reply.content).toBe('🔄 Refreshed!');
    });
  });

  describe('voting', () => {
    let match: RunningMatch;

    beforeEach(async () => {
      match = await startMatch(world, 'duel-2v2', FOUR);
    });

    it('counts votes and decides nothing before a majority of all players agrees', async () => {
      const reply = await match.red[0].clickIn(match.channel, 'Red Wins');
      await match.blue[0].clickIn(match.channel, 'Red Wins');
      await world.advance(MESSAGE_UPDATE_MS);

      expect(reply.content).toBe('You voted for Red!');
      expect(match.doc()).toMatchObject({
        state: 'in_progress',
        votes: { team1: [match.red[0].id, match.blue[0].id] },
      });
      expect(fields(match.channel.history[0]).Votes).toBe('Red: 2\nBlue: 0\nCancel: 0');
      expect(world.results()).toEqual([]);
    });

    it('decides nothing on a 2:2 tie', async () => {
      await vote(match, match.red, 'Red Wins');
      await vote(match, match.blue, 'Blue Wins');

      expect(match.doc().state).toBe('in_progress');
      expect(world.results()).toEqual([]);
    });

    it('lets a player change their vote; only the last one counts', async () => {
      await vote(match, match.players.slice(0, 2), 'Red Wins');
      await match.players[0].clickIn(match.channel, 'Blue Wins');
      await match.players[0].clickIn(match.channel, 'Blue Wins');

      expect(match.doc().votes).toEqual({ team1: [match.players[1].id], team2: [match.players[0].id], cancel: [] });
      expect(match.doc().state).toBe('in_progress');
    });

    it('rejects a vote from someone who is not in the match', async () => {
      const reply = await world.admin().clickIn(match.channel, 'Red Wins');

      expect(reply.content).toBe('You are not in this match!');
      expect(match.doc().votes.team1).toEqual([]);
    });

    it('rejects a late ready click', async () => {
      // The ready button is gone from the message; this is a click from a client that still shows it.
      const reply = await staleClick(world, match.players[0], match.channel.history[0], `ready_${match.id}`);

      expect(reply.content).toBe('Ready-up is no longer available for this match!');
    });
  });

  describe('when three of four vote for Red', () => {
    let match: RunningMatch;
    let winners: ScriptedPlayer[];
    let losers: ScriptedPlayer[];

    beforeEach(async () => {
      match = await startMatch(world, 'duel-2v2', FOUR);
      await world.advance(10 * 60 * 1000); // they play for ten minutes
      await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
      winners = match.red;
      losers = match.blue;
    });

    it('completes the match and records how', () => {
      expect(match.doc()).toMatchObject({
        state: 'completed',
        outcome: 'completed',
        winningTeam: 1,
        resultSource: 'votes',
        votes: { team1: [winners[0].id, winners[1].id, losers[0].id], team2: [], cancel: [] },
      });
    });

    it('stores one MatchResult with teams, winner, map and times', () => {
      const created = match.doc();

      expect(world.results()).toHaveLength(1);
      expect(world.results()[0]).toMatchObject({
        matchId: match.id,
        queueId: 'duel_2v2',
        gamemodeId: 'duel',
        winningTeam: 1,
        map: created.map,
        teams: { team1: winners.map((player) => player.id), team2: losers.map((player) => player.id) },
        players: created.players,
        displayNames: Object.fromEntries(match.players.map((player) => [player.id, player.name])),
        startedAt: new Date('2026-01-10T12:00:00.000Z'),
        completedAt: new Date('2026-01-10T12:10:01.000Z'),
      });
    });

    it('writes one rating row per player: winners gain, losers lose', () => {
      const rows = world.ratings();

      expect(rows).toHaveLength(4);
      expect(rows.every((row) => row.gamemode === 'duel' && row.matchId === match.id)).toBe(true);
      for (const winner of winners) {
        expect(rows.find((row) => row.player === winner.id)?.ordinalDiff).toBeGreaterThan(0);
      }
      for (const loser of losers) {
        expect(rows.find((row) => row.player === loser.id)?.ordinalDiff).toBeLessThan(0);
      }
      // Everybody started from the default rating.
      expect(new Set(rows.map((row) => `${row.before.mu}/${row.before.sigma}`)).size).toBe(1);
    });

    it('puts the players on the leaderboard, winners first', async () => {
      await world.advance(MESSAGE_UPDATE_MS);

      const board = fields(world.channel('duel-leaderboard').history[0]);
      expect(world.channel('duel-leaderboard').history).toHaveLength(1);
      expect(board.Rank).toBe('🥇\n🥈\n🥉\n4th');
      expect(board.Player.split('\n').slice(0, 2).sort()).toEqual(winners.map((player) => player.mention).sort());
      expect(board.Player.split('\n').slice(2).sort()).toEqual(losers.map((player) => player.mention).sort());
      expect(board.Rating.split('\n')[0]).toMatch(/^\d+ \(100% • 1\)$/);
      expect(board.Rating.split('\n')[3]).toMatch(/^\d+ \(0% • 1\)$/);
    });

    it('announces the result in the match channel and in the results channel', async () => {
      await world.advance(MESSAGE_UPDATE_MS);

      expect(match.channel.latest?.content).toBe('🏆 **Match completed!** Red wins!');
      expect(match.channel.latest?.embed?.description).toBe('GG! The match will be closed in 10 seconds.');
      expect(fields(match.channel.history[0])['🏆 Result']).toBe('**Red Wins!**\n\nFinal Votes:\nRed: 3\nBlue: 0');

      expect(results.history).toHaveLength(1);
      expect(results.history[0].embed?.title).toBe('Match Completed 🏆');
      expect(fields(results.history[0])).toEqual({
        'Match ID': match.id.slice(0, 8),
        Map: match.doc().map,
        Result: 'Red won',
        Red: mentions(winners),
        Blue: mentions(losers),
      });
    });

    it('ignores further votes', async () => {
      await world.advance(MESSAGE_UPDATE_MS);
      const reply = await staleClick(world, losers[1], match.channel.history[0], `vote_team2_${match.id}`);

      expect(reply.content).toBe('Voting is no longer available for this match!');
      expect(world.results()).toHaveLength(1);
      expect(match.doc().winningTeam).toBe(1);
    });

    it('keeps the players in the match until it is closed', async () => {
      const reply = await winners[0].clickIn(queue, 'Join Queue');

      expect(reply.content).toBe('You are already in a match!');
      expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS + 3);
    });

    describe('and the close delay has passed', () => {
      beforeEach(async () => {
        await world.advance(CLOSE_DELAY_MS);
      });

      it('deletes the match channels', () => {
        expect(match.channel.deleted).toBe(true);
        expect(world.channelsUnder('Duel Arena').map((channel) => channel.name)).toEqual([
          'duel-results',
          'duel-lfg',
          'duel-leaderboard',
          'duel-1v1',
          'duel-2v2',
          ...TOURNAMENT_CHANNELS,
        ]);
      });

      it('closes the match in the database, keeping its outcome', () => {
        expect(match.doc()).toMatchObject({
          state: 'closed',
          outcome: 'completed',
          winningTeam: 1,
          discordChannelId: null,
          discordVoiceChannel1Id: null,
          discordVoiceChannel2Id: null,
        });
      });

      it('turns the DMs into a match history entry', () => {
        for (const winner of winners) {
          expect(winner.dms()).toHaveLength(1);
          expect(winner.dms()[0].content).toBe('**Match History**');
          expect(winner.dms()[0].embed?.title).toBe('Match Won! 🎉');
        }
        for (const loser of losers) {
          expect(loser.dms()[0].embed?.title).toBe('Match Lost 😞');
          expect(fields(loser.dms()[0]).Result).toBe('Red won');
        }
      });

      it('frees the players, who can queue again', async () => {
        for (const player of match.players) {
          expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
        }

        const reply = await losers[0].clickIn(queue, 'Join Queue');

        expect(reply.content).toBe('You joined the Duel 2v2 queue!');
      });

      it('leaves nothing behind: no timers of the match, no errors', async () => {
        await world.advance(MESSAGE_UPDATE_MS);
        // Only the bot's hourly listener-count log and the tournament tick are left.
        expect(jest.getTimerCount()).toBe(2);
        expect(world.logs.error).toEqual([]);
      });
    });
  });

  describe('auto-join', () => {
    let match: RunningMatch;

    beforeEach(async () => {
      match = await startMatch(world, 'duel-2v2', FOUR);
      await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Blue Wins');
      await world.advance(MESSAGE_UPDATE_MS);
    });

    it('offers auto-join once the match is over', () => {
      expect(match.channel.history[0].buttons.map((button) => button.label)).toEqual([
        '🔄 Auto-join Next Queue',
        '🔄 Refresh',
      ]);
      expect(world.results()[0].winningTeam).toBe(2);
    });

    it('puts the players who asked for it back into the queue when the match closes', async () => {
      const [first, second, third] = match.players;
      expect((await first.clickIn(match.channel, 'Auto-join')).content).toBe(
        '✅ Added to auto-join list! You will automatically rejoin the queue when this match closes.',
      );
      await second.clickIn(match.channel, 'Auto-join');
      await third.clickIn(match.channel, 'Auto-join');
      expect((await third.clickIn(match.channel, 'Auto-join')).content).toBe(
        '❌ Removed from auto-join list. You will not automatically rejoin the queue.',
      );

      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      expect(world.playerDoc(first)?.currentQueues).toEqual(['duel_2v2']);
      expect(world.playerDoc(second)?.currentQueues).toEqual(['duel_2v2']);
      expect(world.playerDoc(third)?.currentQueues).toEqual([]);
      expect(fields(queue.history[0])['Players in Queue']).toBe('2/4');
    });

    it('starts the next match right away when all four auto-join', async () => {
      for (const player of match.players) await player.clickIn(match.channel, 'Auto-join');

      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      const next = matchOf(world, match.players[0]);
      expect(next.id).not.toBe(match.id);
      expect(next.doc().state).toBe('ready_up');
      expect(world.matches()).toHaveLength(2);
      expect(match.channel.deleted).toBe(true);
      // Each player has the history entry of the first match and the invitation to the second.
      expect(match.players[0].dms().map((dm) => dm.embed?.title)).toEqual([
        expect.stringMatching(/^Match (Won|Lost)/),
        '🎮 Match Found!',
      ]);
    });

    it('rejects auto-join from someone who was not in the match', async () => {
      const reply = await world.admin().clickIn(match.channel, 'Auto-join');
      expect(reply.content).toBe('You were not in this match!');
    });
  });

  describe('consecutive matches', () => {
    it('does not pick the map the players just played', async () => {
      const maps: string[] = [];
      for (let round = 0; round < 4; round++) {
        const match = await startMatch(world, 'duel-2v2', FOUR);
        maps.push(match.doc().map);
        await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
        await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
      }

      for (let round = 1; round < maps.length; round++) expect(maps[round]).not.toBe(maps[round - 1]);
      expect(world.results()).toHaveLength(4);
      expect(world.ratings()).toHaveLength(16);
    });

    it('posts the result to the webhook when one is configured', async () => {
      await world.dispose();
      world = await World.start({ resultsWebhookUrl: 'https://example.test/hook' });

      const match = await startMatch(world, 'duel-2v2', FOUR);
      await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');

      expect(world.webhookPosts).toHaveLength(1);
      expect(world.webhookPosts[0]).toMatchObject({ matchId: match.id, winningTeam: 1, server: 'queue' });
      expect(world.webhookPosts[0]).not.toHaveProperty('_id');
    });
  });

  describe('cancellation', () => {
    /**
     * `cooldown`: the players have to wait a minute (from the cancellation) before they can queue again.
     * `requeued`: the players who are put back into the queue when the match closes (ready at a ready timeout).
     */
    async function expectCancelled(
      match: RunningMatch,
      reason: string,
      cooldown: boolean = false,
      requeued: ScriptedPlayer[] = [],
    ): Promise<void> {
      const cancelledAt = Date.now();
      expect(match.doc()).toMatchObject({ state: 'cancelled', outcome: 'cancelled', winningTeam: null });
      expect(match.channel.latest?.content).toBe(`❌ **Match cancelled:** ${reason}`);
      expect(match.channel.latest?.embed?.description).toBe(
        'You can join queues once this match closes. The match will be closed in 10 seconds.',
      );
      // The results channel is for results: a cancelled match is not posted there.
      expect(results.history).toEqual([]);
      expect((await match.players[0].clickIn(queue, 'Join Queue')).content).toBe('You are already in a match!');

      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled', discordChannelId: null });
      expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
      for (const player of match.players) {
        expect(world.playerDoc(player)).toMatchObject({
          currentQueues: requeued.includes(player) ? ['duel_2v2'] : [],
          currentMatch: null,
        });
        expect(player.dms()[0].embed?.title).toBe('Match Cancelled ❌');
      }
      expect(results.history).toEqual([]);
      expect(world.results()).toEqual([]);
      expect(world.ratings()).toEqual([]);
      expect(fields(world.channel('duel-leaderboard').history[0])).toEqual({});
      expect(fields(queue.history[0])['Players in Queue']).toBe(`${requeued.length}/4`);
      if (cooldown) {
        // A minute from the cancellation, which (for the vote timeout) was at most two seconds before this check.
        const until = penaltyOf(world, match.players[0]).blockedUntil!;
        expect(until).toBeLessThanOrEqual(cancelledAt + CANCEL_COOLDOWN_MS);
        expect(until).toBeGreaterThan(cancelledAt + CANCEL_COOLDOWN_MS - 2 * MESSAGE_UPDATE_MS);
        for (const player of match.players) {
          expect((await player.clickIn(queue, 'Join Queue')).content).toBe(cancelCooldownRefusal(until));
        }
        await world.advance(until - Date.now());
      }
      expect((await match.players[0].clickIn(queue, 'Join Queue')).content).toBe(
        requeued.includes(match.players[0]) ? 'You are already in this queue!' : 'You joined the Duel 2v2 queue!',
      );
      expect(world.logs.error).toEqual([]);
    }

    it('cancels when not everyone is ready after three minutes', async () => {
      const match = await findMatch(world, 'duel-2v2', FOUR);
      for (const player of match.players.slice(0, 3)) await player.clickIn(match.channel, 'Ready Up!');

      await world.advance(READY_TIMEOUT_MS - 1000);
      expect(match.doc().state).toBe('ready_up');
      await world.advance(1000);

      await expectCancelled(match, 'Ready timeout exceeded', false, match.players.slice(0, 3));
    });

    it('puts the players who were ready back into the queue when the match closes, and nobody else', async () => {
      const match = await findMatch(world, 'duel-2v2', FOUR);
      await match.players[0].clickIn(match.channel, 'Ready Up!');

      await world.advance(READY_TIMEOUT_MS + MESSAGE_UPDATE_MS);
      expect(world.playerDoc(match.players[0])?.currentQueues).toEqual([]);
      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      expect(world.playerDoc(match.players[0])?.currentQueues).toEqual(['duel_2v2']);
      for (const player of match.players.slice(1)) expect(world.playerDoc(player)?.currentQueues).toEqual([]);
      expect(fields(queue.history[0])['Players in Queue']).toBe('1/4');
    });

    it('cancels when three of four vote to cancel', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);

      await vote(match, match.players.slice(0, 2), 'Cancel Match');
      expect(match.doc().state).toBe('in_progress');
      const reply = await match.players[2].clickIn(match.channel, 'Cancel Match');

      expect(reply.content).toBe('You voted for Cancel!');
      await expectCancelled(match, 'Match cancelled by player vote', true);
    });

    it('cancels a started match that has no result after two hours', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);
      await vote(match, match.red, 'Red Wins');
      await vote(match, match.blue, 'Blue Wins');

      await world.advance(VOTE_TIMEOUT_MS - 2 * MESSAGE_UPDATE_MS);
      expect(match.doc().state).toBe('in_progress');
      await world.advance(2 * MESSAGE_UPDATE_MS);

      await expectCancelled(match, 'Vote timeout exceeded', true);
    });

    it('does not cancel a started match at the ready timeout', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);

      await world.advance(READY_TIMEOUT_MS + CLOSE_DELAY_MS);

      expect(match.doc().state).toBe('in_progress');
      expect(match.channel.deleted).toBe(false);
    });

    it('offers auto-join after a cancelled match too, but the cooldown keeps it from putting the player back', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);
      await vote(match, match.players.slice(0, 3), 'Cancel Match');
      const cancelledAt = Date.now();
      await world.advance(MESSAGE_UPDATE_MS);

      const reply = await match.players[0].clickIn(match.channel, 'Auto-join');
      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      expect(reply.content).toContain('Added to auto-join list');
      expect(world.playerDoc(match.players[0])?.currentQueues).toEqual([]);
      expect(match.players[0].dms().at(-1)?.content).toBe(
        'You were not put back into the **Duel 2v2** queue automatically. Your last match was cancelled, so there ' +
          `is a short cooldown before you can queue again. You can join again <t:${(cancelledAt + CANCEL_COOLDOWN_MS) / 1000}:R>.`,
      );
    });
  });

  describe('awkward situations', () => {
    it('still creates the match for a player who does not accept DMs', async () => {
      const shy = world.player('alice', { dmsOpen: false });

      const match = await findMatch(world, 'duel-2v2', FOUR);
      await readyUp(world, match);
      await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
      await world.advance(CLOSE_DELAY_MS);

      expect(shy.dms()).toEqual([]);
      expect(shy.canSee(match.channel)).toBe(false); // the channel is gone by now
      expect(world.results()).toHaveLength(1);
      expect(world.playerDoc(shy)?.currentMatch).toBeNull();
      expect(world.logs.error).toEqual([]);
    });

    it('produces one result when the deciding votes arrive at the same time', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);

      await Promise.all(match.players.map((player) => player.clickIn(match.channel, 'Red Wins')));
      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      expect(world.results()).toHaveLength(1);
      expect(world.ratings()).toHaveLength(4);
      expect(results.history).toHaveLength(1);
      expect(match.doc()).toMatchObject({ state: 'closed', winningTeam: 1 });
      expect(world.logs.error).toEqual([]);
    });

    it('creates one match when four players join at the same time, and two for eight', async () => {
      const eight = world.players('p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8');

      const replies = await Promise.all(eight.map((player) => player.clickIn(queue, 'Join Queue')));
      await world.advance(MESSAGE_UPDATE_MS);

      expect(replies.map((reply) => reply.content)).toEqual(Array(8).fill('You joined the Duel 2v2 queue!'));
      expect(world.matches()).toHaveLength(2);
      expect(new Set(world.matches().flatMap((doc) => doc.players)).size).toBe(8);
      expect(fields(queue.history[0])['Players in Queue']).toBe('0/4');
    });

    it('handles a double click on "Join Queue" as one join', async () => {
      const alice = world.player('alice');

      const replies = await Promise.all([alice.clickIn(queue, 'Join Queue'), alice.clickIn(queue, 'Join Queue')]);

      expect(replies.map((reply) => reply.content)).toEqual([
        'You joined the Duel 2v2 queue!',
        'You are already in this queue!',
      ]);
      expect(world.playerDoc(alice)?.currentQueues).toEqual(['duel_2v2']);
    });

    it('keeps the players locked until the vote timeout when someone deletes the match channel by hand', async () => {
      const match = await startMatch(world, 'duel-2v2', FOUR);
      world.discord.deleteChannelManually(match.channel);

      await world.advance(60 * 60 * 1000);
      expect(match.doc().state).toBe('in_progress');
      expect((await match.players[0].clickIn(queue, 'Join Queue')).content).toBe('You are already in a match!');

      await world.advance(60 * 60 * 1000 + CLOSE_DELAY_MS);
      expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled' });
      expect(world.playerDoc(match.players[0])?.currentMatch).toBeNull();
      expect(world.voiceChannels(/^Match /)).toEqual([]);
    });
  });

  describe('when the match cannot be set up', () => {
    it('rolls back, tells the players and frees them', async () => {
      const players = world.players(...FOUR);
      await joinQueue(queue, players.slice(0, 3));
      world.discord.failNext('channels.create');

      const reply = await players[3].tryClickIn(queue, 'Join Queue');
      await world.advance(MESSAGE_UPDATE_MS);

      expect(reply.content).toBe('You joined the Duel 2v2 queue!');
      expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
      expect(world.matches()).toHaveLength(1);
      expect(world.matches()[0]).toMatchObject({ state: 'closed', outcome: 'cancelled' });
      for (const player of players) {
        expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
        expect(player.dms().some((dm) => /could not be (set up|created)/i.test(dm.text))).toBe(true);
      }
      expect((await players[0].clickIn(queue, 'Join Queue')).content).toBe('You joined the Duel 2v2 queue!');
    });
  });
});

describe('matches in parallel', () => {
  let world: World;

  beforeEach(async () => {
    world = await World.start();
  });

  afterEach(() => world.dispose());

  it('runs a 1v1 and a 2v2 with different players independently', async () => {
    const duel = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    const team = await startMatch(world, 'duel-2v2', ['carol', 'dave', 'erin', 'frank']);

    expect(world.textChannels(/^match-/)).toHaveLength(2);
    expect(world.voiceChannels(/^Match /)).toHaveLength(4);
    expect(duel.doc()).toMatchObject({ queueId: 'duel_1v1', state: 'in_progress' });
    expect(team.doc()).toMatchObject({ queueId: 'duel_2v2', state: 'in_progress' });
    expect(['dm_one', 'dm_two']).toContain(duel.doc().map);
    for (const player of duel.players) {
      expect(player.canSee(duel.channel)).toBe(true);
      expect(player.canSee(team.channel)).toBe(false);
    }
    for (const player of team.players) expect(player.canSee(duel.channel)).toBe(false);

    // The 1v1 finishes; the 2v2 is not affected.
    await vote(duel, duel.players, 'Blue Wins');
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

    expect(duel.channel.deleted).toBe(true);
    expect(team.channel.deleted).toBe(false);
    expect(team.doc().state).toBe('in_progress');
    expect(world.results().map((result) => result.matchId)).toEqual([duel.id]);
    expect(world.results()[0]).toMatchObject({ queueId: 'duel_1v1', winningTeam: 2 });
    expect(
      world
        .ratings()
        .map((row) => row.player)
        .sort(),
    ).toEqual(duel.players.map((player) => player.id).sort());

    // The 2v2 is cancelled by vote; the 1v1 result stays.
    await vote(team, team.players.slice(0, 3), 'Cancel Match');
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
    expect(world.results()).toHaveLength(1);
    // Only the completed match is posted to the results channel.
    expect(world.channel('duel-results').history.map((message) => message.embed?.title)).toEqual([
      'Match Completed 🏆',
    ]);
    expect(world.logs.error).toEqual([]);
  });

  it('runs two matches of the same queue side by side', async () => {
    const first = await startMatch(world, 'duel-2v2', ['alice', 'bob', 'carol', 'dave']);
    const second = await startMatch(world, 'duel-2v2', ['erin', 'frank', 'grace', 'heidi']);

    expect(first.id).not.toBe(second.id);
    expect(world.textChannels(/^match-/)).toHaveLength(2);

    await vote(second, [second.blue[0], second.blue[1], second.red[0]], 'Blue Wins');
    await vote(first, [first.red[0], first.red[1], first.blue[0]], 'Red Wins');
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

    expect(world.results().map((result) => [result.matchId, result.winningTeam])).toEqual([
      [second.id, 2],
      [first.id, 1],
    ]);
    expect(world.ratings()).toHaveLength(8);
    expect(fields(world.channel('duel-leaderboard').history[0]).Player.split('\n')).toHaveLength(8);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
  });

  it('can run 13 matches at once in a gamemode; the 14th hits the 50 channels per category limit', async () => {
    const duel = world.channel('duel-1v1');
    const names = Array.from({ length: 28 }, (_, index) => `player-${index + 1}`);
    const players = world.players(...names);

    for (const player of players.slice(0, 26)) await player.clickIn(duel, 'Join Queue');

    // 9 permanent channels (4 of them for tournaments) + 13 matches with a text and two voice channels each = 48:
    // not enough room left for the three channels of another match.
    expect(world.matches({ state: 'ready_up' })).toHaveLength(13);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS + 13 * 3);

    for (const player of players.slice(26)) await player.clickIn(duel, 'Join Queue');
    await world.advance(MESSAGE_UPDATE_MS);

    // The 14th match is rolled back: its players are told and are free again, but not back in the queue.
    expect(world.matches({ state: 'ready_up' })).toHaveLength(13);
    expect(world.matches({ state: 'closed', outcome: 'cancelled' })).toHaveLength(1);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS + 13 * 3);
    for (const player of players.slice(26)) {
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
      expect(
        player
          .dms()
          .map((dm) => dm.text)
          .join('\n'),
      ).toMatch(/could not be (set up|created)/i);
    }
    expect(world.logs.error.join('\n')).toContain('Maximum number of channels in category reached');
  });

  it('gives a player who waits in both queues only one match', async () => {
    const [alice, bob, carol] = world.players('alice', 'bob', 'carol');
    await alice.clickIn(world.channel('duel-2v2'), 'Join Queue');
    await joinQueue(world.channel('duel-1v1'), [alice, bob]);

    const reply = await alice.clickIn(world.channel('duel-2v2'), 'Join Queue');
    await joinQueue(world.channel('duel-1v1'), [carol]);

    expect(reply.content).toBe('You are already in a match!');
    expect(world.matches()).toHaveLength(1);
    expect(world.matches()[0].players.sort()).toEqual([alice.id, bob.id].sort());
  });
});

describe('leaderboard buttons', () => {
  let world: World;
  let leaderboard: EmulatedTextChannel;
  let match: RunningMatch;

  beforeEach(async () => {
    world = await World.start();
    leaderboard = world.channel('duel-leaderboard');
    match = await startMatch(world, 'duel-2v2', FOUR);
    await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
  });

  afterEach(() => world.dispose());

  it('shows a ranked player their rank', async () => {
    const reply = await match.blue[0].clickIn(leaderboard, 'Show My Rank');

    expect(reply.ephemeral).toBe(true);
    expect(reply.message?.embed?.title).toBe('Your Rank in Duel Arena');
    expect(fields(reply.message!).Rank).toMatch(/^(🥉|4th)$/);
    expect(fields(reply.message!).Matches).toBe('1 (0% won)');
  });

  it('tells an unranked player to play first', async () => {
    const reply = await world.player('eve').clickIn(leaderboard, 'Show My Rank');

    expect(reply.content).toBe("You haven't played any matches in Duel Arena yet. Play some matches to get ranked!");
  });

  it('shows a player their rating history with two charts', async () => {
    const reply = await match.red[0].clickIn(leaderboard, 'Show My History');

    expect(reply.ephemeral).toBe(true);
    expect(reply.message?.embeds.map((embed) => embed.title)).toEqual([
      'Your Rating History in Duel Arena',
      'All-time',
    ]);
    expect(fields(reply.message!).Difference).toMatch(/^\+\d+$/);
    expect(reply.files.map((file) => file.name)).toEqual(['last_week.png', 'overall.png']);
  });

  it('shows the tierlist', async () => {
    const reply = await world.player('eve').clickIn(leaderboard, 'Show Tierlist');

    expect(reply.ephemeral).toBe(true);
    expect(reply.message?.embed?.title).toBe('🏷️ Duel Arena Tierlist');
    expect(reply.message?.field('❓ Provisional (4)')).toBeDefined();
  });

  describe('with a slow database', () => {
    /** Clicks while the given database call hangs for longer than Discord waits for an acknowledgement. */
    async function slowClick(player: ScriptedPlayer, button: string, op: string, fail: boolean = false) {
      const gate = world.db.pause(op);
      if (fail) world.db.failNext(op);
      const click = player.tryClickIn(leaderboard, button);
      await gate.reached;
      await world.advance(4000);
      gate.release();
      return click;
    }

    it.each([
      ['Show My Rank', 'Rating.aggregate', 'Your Rank in Duel Arena'],
      ['Show My History', 'Rating.find', 'Your Rating History in Duel Arena'],
      ['Show Tierlist', 'MatchResult.find', '🏷️ Duel Arena Tierlist'],
    ])('acknowledges "%s" in time and still answers privately', async (button, op, title) => {
      const reply = await slowClick(match.red[0], button, op);

      expect(reply.errors).toEqual([]);
      expect(reply.acknowledged).toBe(true);
      expect(reply.thinking).toBe(false);
      expect(reply.ephemeral).toBe(true);
      expect(reply.message?.embed?.title).toBe(title);
    });

    it.each([
      ['Show My History', 'Rating.find', 'Sorry, there was an error retrieving your history. Please try again later.'],
      ['Show Tierlist', 'MatchResult.find', 'Sorry, there was an error building the tierlist. Please try again later.'],
    ])('answers "%s" with the error text when the slow call then fails', async (button, op, text) => {
      const reply = await slowClick(match.red[0], button, op, true);

      expect(reply.errors).toEqual([]);
      expect(reply.ephemeral).toBe(true);
      expect(reply.content).toBe(text);
    });

    it('does not let a click that cannot be acknowledged reject the listener', async () => {
      world.discord.failNext('interaction.deferReply');

      const reply = await match.red[0].tryClickIn(leaderboard, 'Show My Rank');

      expect(reply.errors).toEqual([]);
      expect(reply.acknowledged).toBe(false);
    });
  });
});

describe('a match for players who are not in the client cache', () => {
  // discord.js resolves a permission overwrite that is a bare id through its role and user caches, and throws
  // "Supplied parameter is not a cached User or Role" for a user it has not seen. Queue players have usually just
  // clicked, but the cache is not a given (it is empty after a restart, and can be swept): tournament matches will be
  // created for players who have not interacted at all. The overwrites carry their type, so no cache is needed.
  let world: World;
  let match: RunningMatch;
  let waiting: ScriptedPlayer[];

  beforeEach(async () => {
    world = await World.start();
    waiting = world.players('alice', 'bob', 'carol');
    await joinQueue(world.channel('duel-2v2'), waiting);
    // The bot forgets the waiting players, as after a cache sweep; only dave, whose click fills the queue, is known.
    const cache = world.discord.session!.users.cache;
    for (const player of waiting) cache.delete(player.id);
    expect(waiting.some((player) => cache.has(player.id))).toBe(false);

    await world.player('dave').clickIn(world.channel('duel-2v2'), 'Join Queue');
    match = matchOf(world, waiting[0]);
  });

  afterEach(() => world.dispose());

  it('creates the match with its channels instead of rolling it back', () => {
    expect(match.doc()).toMatchObject({ state: 'ready_up' });
    expect(match.channel.history[0].findButton('Ready Up!')).toBeDefined();
    expect(world.voiceChannels(/^Match /)).toHaveLength(2);
    expect(world.logs.error).toEqual([]);
    for (const player of match.players) {
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: match.id });
    }
  });

  it('lets exactly the players into the text channel and each team into its voice channel', () => {
    const [redVoice, blueVoice] = world.voiceChannels(/^Match /);
    const outsider = world.player('eve');

    expect(match.players).toHaveLength(4);
    for (const player of match.players) {
      expect(player.canSee(match.channel)).toBe(true);
      expect(world.discord.canSend(player.id, match.channel)).toBe(true);
    }
    for (const player of match.red)
      expect([redVoice, blueVoice].map((v) => v.connectableBy(player))).toEqual([true, false]);
    for (const player of match.blue)
      expect([redVoice, blueVoice].map((v) => v.connectableBy(player))).toEqual([false, true]);
    expect(outsider.canSee(match.channel)).toBe(false);
    expect(redVoice.connectableBy(outsider)).toBe(false);
  });

  it('marks every overwrite as a member or a role overwrite', () => {
    const everyone = world.discord.guild.roles.everyone.id;

    for (const channel of [match.channel, ...world.voiceChannels(/^Match /)]) {
      const overwrites = [...channel.permissionOverwrites.cache.values()];
      expect(overwrites.filter((overwrite) => overwrite.type === OverwriteType.Role).map((o) => o.id)).toEqual([
        everyone,
      ]);
      expect(overwrites.filter((overwrite) => overwrite.type === OverwriteType.Member).map((o) => o.id)).toEqual(
        expect.arrayContaining([world.discord.botUser.id]),
      );
    }
    expect(
      [...match.channel.permissionOverwrites.cache.values()]
        .filter((overwrite) => overwrite.type === OverwriteType.Member)
        .map((overwrite) => overwrite.id)
        .sort(),
    ).toEqual([world.discord.botUser.id, ...match.players.map((player) => player.id)].sort());
  });

  it('can be played to the end', async () => {
    await readyUp(world, match);
    await vote(match, [match.red[0], match.red[1], match.blue[0]], 'Red Wins');
    await world.advance(CLOSE_DELAY_MS);

    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'completed', winningTeam: 1 });
    expect(world.logs.error).toEqual([]);
  });
});

describe('the one-player test queue of the production config', () => {
  let world: World;

  afterEach(() => world.dispose());

  it('creates a match for a single player, with an empty Blue team', async () => {
    world = await World.start({ gamemodes: 'default' });
    const alice = world.player('alice');

    const reply = await alice.clickIn(world.channel('test-1-player'), 'Join Queue');

    expect(reply.content).toBe('You joined the Test 1 Player queue!');
    expect(world.matches()).toHaveLength(1);
    expect(world.matches()[0]).toMatchObject({ state: 'ready_up', teams: { team1: [alice.id], team2: [] } });
    expect(alice.canSee(world.channel(/^match-/))).toBe(true);
  });

  // An empty team used to have an empty embed field value. discord.js' builder lets that through, Discord rejects
  // the message ("This field is required"), so the match channel stayed empty: no ready button, and the player was
  // stuck until the ready timeout. An empty team is shown as a dash now.
  it('shows the match message with the ready button', async () => {
    world = await World.start({ gamemodes: 'default' });
    const alice = world.player('alice');

    await alice.clickIn(world.channel('test-1-player'), 'Join Queue');

    expect(world.channel(/^match-/).history).toHaveLength(1);
    expect(world.channel(/^match-/).history[0].findButton('Ready Up!')).toBeDefined();
    expect(fields(world.channel(/^match-/).history[0])).toMatchObject({ Red: alice.mention, Blue: '—' });
  });

  it('shows the empty team as a dash in every state of the match, in the results channel and in the DM', async () => {
    world = await World.start({ gamemodes: 'default' });
    const alice = world.player('alice');
    const teams = { Red: alice.mention, Blue: '—' };
    await alice.clickIn(world.channel('test-1-player'), 'Join Queue');
    const channel = world.channel(/^match-/);

    await alice.clickIn(channel, 'Ready Up!');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(fields(channel.history[0])).toMatchObject({ ...teams, Votes: 'Red: 0\nBlue: 0\nCancel: 0' });

    await alice.clickIn(channel, 'Red Wins');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(world.matches()[0]).toMatchObject({ state: 'completed', winningTeam: 1 });
    expect(fields(channel.history[0])).toMatchObject(teams);
    expect(fields(channel.history[0])['🏆 Result']).toContain('Red Wins!');
    const posts = world.channel('test-results').history;
    expect(posts).toHaveLength(1);
    expect(fields(posts[0])).toMatchObject({ ...teams, Result: 'Red won' });

    await world.advance(CLOSE_DELAY_MS);
    expect(world.matches()[0].state).toBe('closed');
    const history = alice.dms().filter((message) => message.content === '**Match History**');
    expect(history).toHaveLength(1);
    expect(fields(history[0])).toMatchObject(teams);
    expect(world.logs.error).toEqual([]);
  });

  it('shows the empty team as a dash when the match is cancelled', async () => {
    world = await World.start({ gamemodes: 'default' });
    const alice = world.player('alice');
    await alice.clickIn(world.channel('test-1-player'), 'Join Queue');
    const channel = world.channel(/^match-/);

    await world.advance(READY_TIMEOUT_MS + MESSAGE_UPDATE_MS);

    expect(fields(channel.history[0])).toMatchObject({ Red: alice.mention, Blue: '—' });
    expect(fields(channel.history[0])['❌ Status']).toContain('Match Cancelled');
    // The summary that used to go to the results channel as well: the player's DM, final once the match is closed.
    await world.advance(CLOSE_DELAY_MS);
    expect(fields(alice.dms()[0])).toMatchObject({ Blue: '—', Result: 'Match cancelled' });
    expect(world.channel('test-results').history).toEqual([]);
  });
});
