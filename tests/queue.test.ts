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
  ALGORITHM_NAMES: {},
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

  describe('after a ready timeout', () => {
    const READY_TIMEOUT = 3 * 60 * 1000;
    const CLOSE_DELAY = 10 * 1000;
    const BACK = (queueName: string) =>
      'Your match was cancelled because not everyone readied up in time. You were ready, so you are back in ' +
      `the **${queueName}** queue, at the place you had.`;

    /** p1..p4 join in that order and get a match; `ready` click Ready (in the given order). */
    async function matchOfFour(ready: string[]) {
      const t = await setup();
      for (const id of ['p1', 'p2', 'p3']) await t.join(id);
      const match = createMatch(['p4', 'p3', 'p2', 'p1']);
      mockProcessQueue.mockResolvedValueOnce(match);
      await t.join('p4');
      for (const id of ready) {
        t.client.emit('interactionCreate', createFakeButtonInteraction(`ready_${match.id}`, id));
        await flushPromises();
      }
      /** The plain-text DMs a user got (the match notification has embeds and no such content). */
      const dmsTo = (id: string): string[] =>
        t.client
          .getUser(id)
          .send.mock.calls.map(([payload]: [any]) => payload.content)
          .filter((content: unknown) => typeof content === 'string' && !content.includes('Match'));
      return { ...t, match, dmsTo };
    }

    it('puts the ready players back in the order they had, ahead of whoever joined in the meantime', async () => {
      const t = await matchOfFour(['p3', 'p2']);
      await t.join('p5');

      await advanceTime(READY_TIMEOUT);
      expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual(['p5']);
      await advanceTime(CLOSE_DELAY);

      expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual(['p2', 'p3', 'p5']);
      expect(playerService.penalizeReadyMiss.mock.calls.map(([id]) => id).sort()).toEqual(['p1', 'p4']);
      expect(playerService.get('p1')?.currentQueues).toEqual([]);
    });

    it('tells the players it put back by DM; the others only hear about their ban', async () => {
      const t = await matchOfFour(['p3', 'p2']);

      await advanceTime(READY_TIMEOUT + CLOSE_DELAY);

      expect(t.dmsTo('p2')).toEqual([BACK('Test Queue')]);
      expect(t.dmsTo('p3')).toEqual([BACK('Test Queue')]);
      for (const late of ['p1', 'p4']) {
        expect(t.dmsTo(late)).toEqual([expect.stringContaining('you are banned from all queues for')]);
      }
    });

    it('still puts a player back who cannot be DMed', async () => {
      const t = await matchOfFour(['p3', 'p2']);
      failAlways(t.client.getUser('p2').send, new Error('Cannot send messages to this user'));

      await advanceTime(READY_TIMEOUT + CLOSE_DELAY);

      expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual(['p2', 'p3']);
    });

    it('looks for a match after every player it puts back', async () => {
      const t = await matchOfFour(['p3', 'p2']);
      await advanceTime(READY_TIMEOUT);
      mockProcessQueue.mockClear();

      await advanceTime(CLOSE_DELAY);

      expect(mockProcessQueue).toHaveBeenCalledTimes(2);
      expect(t.queue.getActiveMatches()).toEqual([]);
    });

    it('does not put back a player who is blocked from the queues, and tells them why', async () => {
      const t = await matchOfFour(['p3', 'p2']);
      await advanceTime(READY_TIMEOUT);
      playerService.get('p2')!.queueBlockedUntil = new Date(Date.now() + 60 * 60 * 1000);
      playerService.get('p2')!.queueBlockReason = 'ready_miss';

      await advanceTime(CLOSE_DELAY);

      expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual(['p3']);
      expect(t.dmsTo('p2')).toEqual([
        expect.stringMatching(/^You were not put back into the \*\*Test Queue\*\* queue/),
      ]);
      expect(t.dmsTo('p3')).toEqual([BACK('Test Queue')]);
    });

    it('does not put anybody back into a disabled queue', async () => {
      const t = await matchOfFour(['p3', 'p2']);
      await advanceTime(READY_TIMEOUT);
      await t.queue.disable();

      await advanceTime(CLOSE_DELAY);

      expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual([]);
      expect(t.dmsTo('p2')).toEqual([expect.stringContaining('queue is currently disabled')]);
    });

    it('does not put anybody back when the queue shuts down before the match is closed', async () => {
      const t = await matchOfFour(['p3', 'p2']);
      await advanceTime(READY_TIMEOUT);

      await t.queue.shutdown();
      await advanceTime(CLOSE_DELAY);

      expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual([]);
      expect(t.queue.getActiveMatches()).toEqual([]);
    });

    it('does not move a player who is in another match by then', async () => {
      await matchOfFour(['p3', 'p2']);
      await advanceTime(READY_TIMEOUT);
      // p2 is released when the match closes; something else has put them into a match right then.
      playerService.clearPlayerMatch.mockImplementation(async (id: string) => {
        playerService.get(id)!.currentMatch = id === 'p2' ? 'another-match' : null;
        return true;
      });

      await advanceTime(CLOSE_DELAY);

      expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual(['p3']);
      expect(playerService.get('p2')).toMatchObject({ currentQueues: [], currentMatch: 'another-match' });
    });

    it('puts nobody back after a match that everybody readied up for and that was then cancelled by vote', async () => {
      const t = await matchOfFour(['p1', 'p2', 'p3', 'p4']);
      for (const id of ['p1', 'p2', 'p3']) {
        t.client.emit('interactionCreate', createFakeButtonInteraction(`vote_cancel_${t.match.id}`, id));
        await flushPromises();
      }

      await advanceTime(CLOSE_DELAY);

      expect(t.queue.getActiveMatches()).toEqual([]);
      expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual([]);
      expect(playerService.applyCancelCooldown).toHaveBeenCalledTimes(4);
    });

    it('still puts the others back when one of them cannot be stored', async () => {
      await matchOfFour(['p3', 'p2']);
      await advanceTime(READY_TIMEOUT);
      failOnce(playerService.addPlayerToQueue, new Error('database unavailable'));

      await advanceTime(CLOSE_DELAY);

      expect(playerService.getPlayersInQueue(QUEUE_ID)).toEqual(['p3']);
    });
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
