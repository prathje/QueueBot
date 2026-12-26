/**
 * Tests for the part of Queue that turns a full queue into a running match, in particular the rollback when the
 * match cannot be set up. Matchmaking is replaced by a stub that returns the match the test asks for; Discord, the
 * models and PlayerService are the usual fakes.
 */
import { MessageFlags } from 'discord.js';
import { Queue } from '../src/services/queue';
import { Match } from '../src/models/Match';
import { PlayerService } from '../src/services/players';
import { Mutex } from '../src/utils/mutex';
import { IMatch, MatchState } from '../src/types';
import {
  advanceTime,
  createFakeButtonInteraction,
  createFakeCategory,
  createFakeClient,
  createFakeGuild,
  failAlways,
  failOnce,
  flushPromises,
  silenceConsole,
  useFakeTimersKeepingImmediate,
} from './helpers/discord_fakes';
import { asFakeModel } from './helpers/model_fakes';
import { createFakePlayerService, FakePlayerService } from './helpers/player_service_fake';

const mockProcessQueue = jest.fn();

jest.mock('../src/models/Match', () => ({ Match: require('./helpers/model_fakes').createFakeModel() }));
jest.mock('../src/models/MatchResult', () => ({ MatchResult: require('./helpers/model_fakes').createFakeModel() }));
jest.mock('../src/services/players', () => ({ PlayerService: { getInstance: jest.fn() } }));
jest.mock('../src/config/environment', () => ({ config: { api: { resultsWebhookUrl: '' } } }));
jest.mock('../src/services/matchmaking', () => ({
  MatchmakingService: jest.fn().mockImplementation(() => ({ processQueue: mockProcessQueue })),
}));

const MatchModel = asFakeModel(Match);

const QUEUE_ID = 'queue-1';
const MESSAGE_UPDATE_DELAY = 750;

let matchCounter = 0;

function createMatch(players: string[]): IMatch {
  return {
    id: `match-${++matchCounter}-aaaa-bbbb`,
    queueId: QUEUE_ID,
    gamemodeId: 'gamemode-1',
    players,
    teams: { team1: players.slice(0, players.length / 2), team2: players.slice(players.length / 2) },
    map: 'ctf_test',
    state: MatchState.INITIAL,
    discordChannelId: null,
    discordVoiceChannel1Id: null,
    discordVoiceChannel2Id: null,
    readyPlayers: [],
    votes: { team1: [], team2: [], cancel: [] },
    createdAt: new Date(),
    startedAt: null,
    updatedAt: new Date(),
  };
}

let playerService: FakePlayerService;

/** An initialised queue for two players. Its own channel is guild.createdChannels[0]. */
async function setup() {
  const client = createFakeClient();
  const guild = createFakeGuild();
  const queue = new Queue(
    client as any,
    guild as any,
    createFakeCategory() as any,
    {
      id: QUEUE_ID,
      gamemodeId: 'gamemode-1',
      displayName: 'Test Queue',
      mapPool: ['ctf_test'],
      playerCount: 2,
      matchmakingAlgorithm: 'random',
    },
    new Mutex(),
    null,
    null,
  );
  await queue.initialize();
  const queueChannel = guild.createdChannels[0];
  const queueMessage = queueChannel.sentMessages[0];

  const join = async (userId: string) => {
    const interaction = createFakeButtonInteraction(`join_queue_${QUEUE_ID}`, userId);
    client.emit('interactionCreate', interaction);
    await flushPromises();
    return interaction;
  };
  /** The channels created for matches (everything but the queue channel). */
  const matchChannels = () => guild.createdChannels.slice(1);

  return { client, guild, queue, queueChannel, queueMessage, join, matchChannels };
}

beforeEach(() => {
  useFakeTimersKeepingImmediate();
  silenceConsole();
  MatchModel.fake.reset();
  mockProcessQueue.mockReset();
  mockProcessQueue.mockResolvedValue(null);
  playerService = createFakePlayerService();
  (PlayerService.getInstance as jest.Mock).mockReturnValue(playerService);
});

afterEach(() => {
  jest.clearAllTimers();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('Queue', () => {
  it('starts a match for the players matchmaking picked and keeps track of it', async () => {
    const t = await setup();
    await t.join('p1');
    expect(playerService.get('p1')?.currentQueues).toEqual([QUEUE_ID]);
    const match = createMatch(['p1', 'p2']);
    mockProcessQueue.mockResolvedValueOnce(match);

    await t.join('p2');

    expect(t.queue.getActiveMatches().map((handler) => handler.getId())).toEqual([match.id]);
    expect(t.queue.getActiveMatches()[0].getState()).toBe(MatchState.READY_UP);
    expect(t.matchChannels()).toHaveLength(3);
    for (const id of ['p1', 'p2']) {
      expect(playerService.get(id)).toMatchObject({ currentQueues: [], currentMatch: match.id });
    }
  });

  it('forgets a match once it is closed', async () => {
    const t = await setup();
    await t.join('p1');
    mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
    await t.join('p2');

    await t.queue.getActiveMatches()[0].forceCancel();

    expect(t.queue.getActiveMatches()).toEqual([]);
    expect(playerService.get('p1')?.currentMatch).toBeNull();
  });

  describe('when the match cannot be set up', () => {
    it('releases the players, removes the channels created so far and marks the match as closed', async () => {
      const t = await setup();
      await t.join('p1');
      const match = createMatch(['p1', 'p2']);
      mockProcessQueue.mockResolvedValueOnce(match);
      // The text channel and the first voice channel are created, the second voice channel is refused.
      t.guild.channels.create
        .mockImplementationOnce(t.guild.channels.create.getMockImplementation()!)
        .mockImplementationOnce(t.guild.channels.create.getMockImplementation()!);
      failOnce(t.guild.channels.create, new Error('Maximum number of channels reached'));

      await t.join('p2');

      expect(t.matchChannels()).toHaveLength(2);
      expect(t.matchChannels().every((channel) => channel.deleted)).toBe(true);
      expect(t.queue.getActiveMatches()).toEqual([]);
      for (const id of ['p1', 'p2']) {
        expect(playerService.get(id)).toMatchObject({ currentQueues: [], currentMatch: null });
        expect(playerService.isPlayerInMatch(id)).toBe(false);
      }
      const states = MatchModel.updateOne.mock.calls.map(([, update]) => update.state);
      expect(states).toContain(MatchState.CANCELLED);
      expect(MatchModel.fake.docs[0]).toMatchObject({
        matchId: match.id,
        state: MatchState.CLOSED,
        outcome: 'cancelled',
      });
      // The match handler's listener is gone again; only the queue's own is left.
      expect(t.client.listenerCount('interactionCreate')).toBe(1);
    });

    it('refreshes the queue message, which shows an empty queue again', async () => {
      const t = await setup();
      await t.join('p1');
      mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
      failOnce(t.guild.channels.create, new Error('Missing Permissions'));

      await t.join('p2');
      await advanceTime(MESSAGE_UPDATE_DELAY);

      const lastEdit = t.queueMessage.edits[t.queueMessage.edits.length - 1];
      expect(lastEdit.embeds[0].data.fields[0]).toMatchObject({ name: 'Players in Queue', value: '0/2' });
    });

    it('leaves no timer behind and lets the players join and get a match again', async () => {
      const t = await setup();
      await t.join('p1');
      mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
      failOnce(t.guild.channels.create, new Error('Missing Permissions'));
      await t.join('p2');
      expect(t.matchChannels()).toHaveLength(0);

      await advanceTime(60 * 60 * 1000);
      expect(t.queue.getActiveMatches()).toEqual([]);

      const rejoin = await t.join('p1');
      // The listener defers (ephemeral) first, the handler then fills in the answer.
      expect(rejoin.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
      expect(rejoin.editReply).toHaveBeenCalledWith({ content: 'You joined the Test Queue queue!' });
      expect(rejoin.reply).not.toHaveBeenCalled();
      const secondMatch = createMatch(['p1', 'p2']);
      mockProcessQueue.mockResolvedValueOnce(secondMatch);
      await t.join('p2');

      expect(t.queue.getActiveMatches().map((handler) => handler.getId())).toEqual([secondMatch.id]);
      expect(playerService.get('p1')?.currentMatch).toBe(secondMatch.id);
    });

    it('also rolls back when the match cannot even be saved', async () => {
      const t = await setup();
      await t.join('p1');
      mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
      MatchModel.fake.save.mockRejectedValueOnce(new Error('database unavailable'));

      await t.join('p2');

      expect(t.matchChannels()).toHaveLength(0);
      expect(t.queue.getActiveMatches()).toEqual([]);
      expect(playerService.get('p1')?.currentMatch).toBeNull();
      expect(playerService.get('p2')?.currentMatch).toBeNull();
    });

    describe('telling the players', () => {
      const failureDms = (t: Awaited<ReturnType<typeof setup>>, userId: string) =>
        t.client
          .getUser(userId)
          .sentMessages.map((message) => message.payload.content as string)
          .filter((content) => content.includes('could not be created'));

      it('sends every player a DM asking them to rejoin', async () => {
        const t = await setup();
        await t.join('p1');
        mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
        failOnce(t.guild.channels.create, new Error('Maximum number of channels reached'));

        await t.join('p2');

        for (const id of ['p1', 'p2']) {
          expect(failureDms(t, id)).toHaveLength(1);
          expect(failureDms(t, id)[0]).toContain('Test Queue');
          expect(failureDms(t, id)[0]).toContain('rejoin');
        }
      });

      it('does not put the players back into the queue', async () => {
        const t = await setup();
        await t.join('p1');
        mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
        failOnce(t.guild.channels.create, new Error('Maximum number of channels reached'));

        await t.join('p2');
        await advanceTime(60 * 60 * 1000);

        expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual([]);
        expect(playerService.addPlayerToQueue).toHaveBeenCalledTimes(2);
        expect(mockProcessQueue).toHaveBeenCalledTimes(2);
      });

      it('still rolls back and tells the others when a player cannot be DMed', async () => {
        const t = await setup();
        await t.join('p1');
        mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
        failOnce(t.guild.channels.create, new Error('Missing Permissions'));
        failAlways(t.client.getUser('p1').send, new Error('Cannot send messages to this user'));

        await t.join('p2');

        expect(failureDms(t, 'p2')).toHaveLength(1);
        expect(t.queue.getActiveMatches()).toEqual([]);
        for (const id of ['p1', 'p2']) {
          expect(playerService.get(id)).toMatchObject({ currentQueues: [], currentMatch: null });
        }
      });

      it('still rolls back when no user can even be looked up', async () => {
        const t = await setup();
        await t.join('p1');
        mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
        failOnce(t.guild.channels.create, new Error('Missing Permissions'));
        failAlways(t.client.users.fetch, new Error('Unknown User'));

        await t.join('p2');
        await advanceTime(MESSAGE_UPDATE_DELAY);

        expect(playerService.get('p1')?.currentMatch).toBeNull();
        expect(playerService.get('p2')?.currentMatch).toBeNull();
        const lastEdit = t.queueMessage.edits[t.queueMessage.edits.length - 1];
        expect(lastEdit.embeds[0].data.fields[0]).toMatchObject({ name: 'Players in Queue', value: '0/2' });
      });

      it('logs the failure clearly', async () => {
        const t = await setup();
        await t.join('p1');
        const match = createMatch(['p1', 'p2']);
        mockProcessQueue.mockResolvedValueOnce(match);
        const error = failOnce(t.guild.channels.create, new Error('Maximum number of channels reached'));

        await t.join('p2');

        expect(console.error).toHaveBeenCalledWith(
          expect.stringMatching(new RegExp(`MATCH CREATION FAILED.*${match.id}.*p1, p2`)),
          error,
        );
      });

      it('sends no such DM when the match is set up fine', async () => {
        const t = await setup();
        await t.join('p1');
        mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));

        await t.join('p2');

        expect(failureDms(t, 'p1')).toEqual([]);
        expect(failureDms(t, 'p2')).toEqual([]);
      });
    });

    describe('because marking the players as being in the match fails part-way', () => {
      /** Marks the players before `failingId` like the real service, then fails (e.g. the database write). */
      function failFoundMatchAt(failingId: string) {
        playerService.onPlayersFoundMatch.mockImplementationOnce(async (discordIds: string[], matchId: string) => {
          for (const discordId of discordIds) {
            const player = playerService.get(discordId)!;
            // Like the real service: the cached player is changed first, then the write fails.
            player.currentQueues = [];
            player.currentMatch = matchId;
            if (discordId === failingId) throw new Error('database unavailable');
          }
        });
      }

      it('releases every player that was already marked and creates no match', async () => {
        const t = await setup();
        await t.join('p1');
        const match = createMatch(['p1', 'p2']);
        mockProcessQueue.mockResolvedValueOnce(match);
        failFoundMatchAt('p2');

        await t.join('p2');

        for (const id of ['p1', 'p2']) {
          expect(playerService.get(id)?.currentMatch).toBeNull();
          expect(playerService.isPlayerInMatch(id)).toBe(false);
          expect(playerService.clearPlayerMatch).toHaveBeenCalledWith(id, match.id);
        }
        expect(t.queue.getActiveMatches()).toEqual([]);
        expect(t.matchChannels()).toHaveLength(0);
        expect(MatchModel.fake.docs).toEqual([]);
        expect(t.client.listenerCount('interactionCreate')).toBe(1);
      });

      it('tells the players it removed from the queue, not the one still waiting in it', async () => {
        const t = await setup();
        await t.join('p1');
        mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
        failFoundMatchAt('p1');

        await t.join('p2');

        const dms = (id: string) => t.client.getUser(id).sentMessages.map((message) => message.payload.content);
        expect(dms('p1')).toEqual([expect.stringContaining('could not be created')]);
        expect(playerService.get('p2')).toMatchObject({ currentQueues: [QUEUE_ID], currentMatch: null });
        expect(dms('p2')).toEqual([]);
      });

      it('does not release a player who is in another match', async () => {
        const t = await setup();
        await t.join('p1');
        mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2', 'p3']));
        playerService.seed('p3', { currentMatch: 'some-other-match' });
        failFoundMatchAt('p2');
        // p3 is never reached by the failing call.
        await t.join('p2');

        expect(playerService.get('p1')?.currentMatch).toBeNull();
        expect(playerService.get('p3')?.currentMatch).toBe('some-other-match');
      });

      it('lets the players join and get a match afterwards', async () => {
        const t = await setup();
        await t.join('p1');
        mockProcessQueue.mockResolvedValueOnce(createMatch(['p1', 'p2']));
        failFoundMatchAt('p2');
        await t.join('p2');

        await t.join('p1');
        const secondMatch = createMatch(['p1', 'p2']);
        mockProcessQueue.mockResolvedValueOnce(secondMatch);
        await t.join('p2');

        expect(t.queue.getActiveMatches().map((handler) => handler.getId())).toEqual([secondMatch.id]);
        expect(playerService.get('p1')?.currentMatch).toBe(secondMatch.id);
      });
    });
  });
});
