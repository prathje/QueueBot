/**
 * Characterisation tests for MatchHandler: they pin down what the match flow does today, driven only through the
 * public surface (constructor, initialize(), button interactions emitted on the client, forceCancel(),
 * forceResult(), time).
 *
 * A known bug is written as the DESIRED behaviour with `it.failing`; fixing it means dropping `.failing`.
 */
import { OverwriteType, PermissionFlagsBits } from 'discord.js';
import {
  DEFAULT_MATCH_HANDLER_OPTIONS,
  MatchEndEvent,
  MatchHandler,
  MatchHandlerConfig,
  MatchHandlerOptions,
  matchFoundContent,
} from '../src/services/match_handler';
import { Match } from '../src/models/Match';
import { MatchResult } from '../src/models/MatchResult';
import { PlayerService } from '../src/services/players';
import { adminAlerts } from '../src/services/admin_alerts';
import { IMatch, MatchState } from '../src/types';
import {
  advanceTime,
  captureTimerRejections,
  createFakeButtonInteraction,
  createFakeCategory,
  createDeferred,
  createFakeChannel,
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

jest.mock('../src/models/Match', () => ({ Match: require('./helpers/model_fakes').createFakeModel() }));
jest.mock('../src/models/MatchResult', () => ({ MatchResult: require('./helpers/model_fakes').createFakeModel() }));
jest.mock('../src/services/players', () => ({ PlayerService: { getInstance: jest.fn() } }));
jest.mock('../src/config/environment', () => ({ config: { api: { resultsWebhookUrl: '' } } }));

const MatchModel = asFakeModel(Match);
const MatchResultModel = asFakeModel(MatchResult);

const READY_TIMEOUT = 3 * 60 * 1000;
const VOTE_TIMEOUT = 2 * 60 * 60 * 1000;
const CLOSE_DELAY = 10 * 1000;

const MATCH_ID = 'match-0001-aaaa-bbbb';
const QUEUE_ID = 'queue-1';
const OTHER_MATCH_ID = 'match-0002-cccc-dddd';

type Button = 'ready' | 'vote_team1' | 'vote_team2' | 'vote_cancel' | 'autojoin_queue' | 'refresh_match';

function createMatch(playerCount: number): IMatch {
  const players = Array.from({ length: playerCount }, (_, i) => `p${i + 1}`);
  return {
    id: MATCH_ID,
    queueId: QUEUE_ID,
    gamemodeId: 'gamemode-1',
    players,
    teams: { team1: players.slice(0, playerCount / 2), team2: players.slice(playerCount / 2) },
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

/** Creates an initialised handler (state READY_UP) for a match of p1..pN, first half team1, second half team2. */
async function setup(
  playerCount: number = 4,
  options: {
    withAutojoin?: boolean;
    /** false: the players are unknown to the player service, like tournament players who never used a queue. */
    knownPlayers?: boolean;
    handlerOptions?: Partial<MatchHandlerOptions>;
    /** Anything else of the handler's config, e.g. display or extraAccess. */
    config?: Partial<MatchHandlerConfig>;
  } = {},
) {
  const client = createFakeClient();
  const guild = createFakeGuild();
  const resultsChannel = createFakeChannel('results-channel');
  const match = createMatch(playerCount);
  if (options.knownPlayers !== false) {
    match.players.forEach((id) => playerService.seed(id, { currentMatch: MATCH_ID }));
  }

  /** Order in which the queue-facing callbacks were invoked. */
  const callbacks: string[] = [];
  const onPlayersJoinQueue = jest.fn(async (_playerIds: string[], _queueId: string) => {
    callbacks.push('autojoin');
    return true;
  });
  const onMatchClose = jest.fn((_matchId: string) => {
    callbacks.push('close');
  });
  const onMatchResult = jest.fn(async (_result: any) => {
    callbacks.push('result');
  });
  /** Like `callbacks`, but including onMatchEnd ('end'). */
  const order: string[] = [];
  for (const callback of [onPlayersJoinQueue, onMatchClose, onMatchResult] as jest.Mock[]) {
    const implementation = callback.getMockImplementation()!;
    callback.mockImplementation((...args: any[]) => {
      const result = implementation(...args);
      order.push(callbacks[callbacks.length - 1]);
      return result;
    });
  }
  const onMatchEnd = jest.fn((_event: MatchEndEvent): void | Promise<void> => {
    order.push('end');
  });

  const handler = new MatchHandler({
    client: client as any,
    guild: guild as any,
    category: createFakeCategory() as any,
    match,
    resultsChannel: resultsChannel as any,
    onPlayersJoinQueue: options.withAutojoin === false ? undefined : onPlayersJoinQueue,
    onMatchClose,
    onMatchResult,
    onMatchEnd,
    options: options.handlerOptions,
    ...options.config,
  });
  await handler.initialize();

  // Without voice channels (handlerOptions.createVoiceChannels: false) the last two are undefined.
  const [textChannel, voiceChannel1, voiceChannel2] = guild.createdChannels;

  /** Emits a button click for this match and waits until the handler has finished with it. */
  const click = async (button: Button, userId: string, matchId: string = MATCH_ID) => {
    const interaction = createFakeButtonInteraction(`${button}_${matchId}`, userId);
    client.emit('interactionCreate', interaction);
    await flushPromises();
    return interaction;
  };
  const readyAll = async () => {
    for (const id of match.players) await click('ready', id);
  };
  /** `votes` are button clicks in order, e.g. [['p1', 'team1'], ['p3', 'cancel']]. */
  const vote = async (votes: Array<[string, 'team1' | 'team2' | 'cancel']>) => {
    for (const [userId, choice] of votes) await click(`vote_${choice}` as Button, userId);
  };

  return {
    client,
    guild,
    handler,
    match,
    players: match.players,
    textChannel,
    voiceChannel1,
    voiceChannel2,
    resultsChannel,
    callbacks,
    order,
    onPlayersJoinQueue,
    onMatchClose,
    onMatchResult,
    onMatchEnd,
    click,
    readyAll,
    vote,
  };
}

/** The states written to the database so far, without consecutive repeats. */
function persistedStates(): string[] {
  const states: string[] = MatchModel.updateOne.mock.calls.map(([, update]) => update.state);
  return states.filter((state, i) => i === 0 || state !== states[i - 1]);
}

const persistedState = () => MatchModel.fake.docs.find((doc) => doc.matchId === MATCH_ID)?.state;
const currentMatches = (ids: string[]) => ids.map((id) => playerService.get(id)?.currentMatch);

beforeEach(() => {
  useFakeTimersKeepingImmediate();
  silenceConsole();
  MatchModel.fake.reset();
  MatchResultModel.fake.reset();
  playerService = createFakePlayerService();
  (PlayerService.getInstance as jest.Mock).mockReturnValue(playerService);
});

afterEach(() => {
  jest.clearAllTimers();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('MatchHandler', () => {
  // The queue penalties (ban for a missed ready-up) are the queue's business: it applies them when its
  // onMatchEnd is called. A handler that something else runs - a tournament - penalises nobody.
  describe('without a queue behind it (as a tournament uses it)', () => {
    const TOURNAMENT_OPTIONS = { withAutojoin: false } as const;
    const expectNoPenalties = (players: string[]) => {
      expect(playerService.penalizeReadyMiss).not.toHaveBeenCalled();
      expect(playerService.applyCancelCooldown).not.toHaveBeenCalled();
      for (const id of players) {
        expect(playerService.getQueueBlock(id)).toBeNull();
        expect(playerService.get(id)).toEqual({
          discordId: id,
          username: `name-of-${id}`,
          currentQueues: [],
          currentMatch: null,
        });
      }
    };

    it('a ready timeout bans nobody from the queues, ready or not', async () => {
      const t = await setup(4, TOURNAMENT_OPTIONS);
      await t.click('ready', 'p1');

      await advanceTime(READY_TIMEOUT + CLOSE_DELAY);

      expect(t.onMatchEnd).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'ready_timeout', notReadyPlayers: ['p2', 'p3', 'p4'] }),
      );
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expectNoPenalties(t.players);
    });

    it('a cancel vote and a vote timeout put nobody on a queue cooldown', async () => {
      const voted = await setup(4, TOURNAMENT_OPTIONS);
      await voted.readyAll();
      await voted.vote([
        ['p1', 'cancel'],
        ['p2', 'cancel'],
        ['p3', 'cancel'],
      ]);
      await advanceTime(CLOSE_DELAY);
      expect(voted.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: 'cancel_vote' }));
      expectNoPenalties(voted.players);

      const timedOut = await setup(4, TOURNAMENT_OPTIONS);
      await timedOut.readyAll();
      await advanceTime(VOTE_TIMEOUT + CLOSE_DELAY);
      expect(timedOut.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: 'vote_timeout' }));
      expectNoPenalties(timedOut.players);
    });

    it('a tournament match with tournament players the queues never saw penalises nobody either', async () => {
      const t = await setup(2, { ...TOURNAMENT_OPTIONS, knownPlayers: false });
      t.match.tournamentId = 'cup-1';
      t.match.encounterId = 'encounter-1';

      await advanceTime(READY_TIMEOUT + CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(playerService.penalizeReadyMiss).not.toHaveBeenCalled();
      expect(playerService.get('p1')).toBeUndefined();
    });
  });

  describe('initialize', () => {
    it('saves the match, creates one text and two voice channels and waits for players to ready up', async () => {
      const { handler, guild, match, client, textChannel, voiceChannel1, voiceChannel2 } = await setup(4);

      expect(handler.getState()).toBe(MatchState.READY_UP);
      expect(handler.getId()).toBe(MATCH_ID);
      expect(persistedState()).toBe(MatchState.READY_UP);
      expect(persistedStates()).toEqual([MatchState.CREATED, MatchState.READY_UP]);

      expect(guild.createdChannels).toHaveLength(3);
      expect(match.discordChannelId).toBe(textChannel.id);
      expect(match.discordVoiceChannel1Id).toBe(voiceChannel1.id);
      expect(match.discordVoiceChannel2Id).toBe(voiceChannel2.id);
      expect(MatchModel.fake.docs[0]).toMatchObject({
        matchId: MATCH_ID,
        discordChannelId: textChannel.id,
        discordVoiceChannel1Id: voiceChannel1.id,
        discordVoiceChannel2Id: voiceChannel2.id,
      });

      // The match message is posted to the text channel and every player gets a DM.
      expect(textChannel.sentMessages).toHaveLength(1);
      for (const id of match.players) {
        expect(client.getUser(id).sentMessages).toHaveLength(1);
      }
      expect(client.listenerCount('interactionCreate')).toBe(1);
    });

    it('only lets the players (and the bot) see the match channel', async () => {
      const { guild, textChannel, voiceChannel1, voiceChannel2, client } = await setup(4);
      const idsWithOverwrite = (channel: typeof textChannel) =>
        channel.options.permissionOverwrites.map((overwrite: any) => overwrite.id).sort();

      expect(idsWithOverwrite(textChannel)).toEqual(
        [guild.roles.everyone.id, client.user.id, 'p1', 'p2', 'p3', 'p4'].sort(),
      );
      expect(idsWithOverwrite(voiceChannel1)).toEqual([guild.roles.everyone.id, client.user.id, 'p1', 'p2'].sort());
      expect(idsWithOverwrite(voiceChannel2)).toEqual([guild.roles.everyone.id, client.user.id, 'p3', 'p4'].sort());
    });

    it('still starts the match when a player cannot be sent a DM', async () => {
      const client = createFakeClient();
      failAlways(client.getUser('p1').send, new Error('Cannot send messages to this user'));
      const match = createMatch(2);
      match.players.forEach((id) => playerService.seed(id, { currentMatch: MATCH_ID }));

      const handler = new MatchHandler({
        client: client as any,
        guild: createFakeGuild() as any,
        category: createFakeCategory() as any,
        match,
      });
      await handler.initialize();

      expect(handler.getState()).toBe(MatchState.READY_UP);
      expect(client.getUser('p2').sentMessages).toHaveLength(1);
    });

    it('rejects and registers no interaction listener when the match channel cannot be created', async () => {
      const client = createFakeClient();
      const guild = createFakeGuild();
      const error = failOnce(guild.channels.create, new Error('Missing Permissions'));

      const handler = new MatchHandler({
        client: client as any,
        guild: guild as any,
        category: createFakeCategory() as any,
        match: createMatch(2),
      });

      await expect(handler.initialize()).rejects.toBe(error);
      expect(client.listenerCount('interactionCreate')).toBe(0);
    });
  });

  describe('embed field values (Discord accepts 1 to 1024 characters)', () => {
    const fieldValues = (payload: any): Record<string, string> =>
      Object.fromEntries(payload.embeds[0].data.fields.map((field: any) => [field.name, field.value]));
    const lastEdit = (message: any) => message.edits[message.edits.length - 1];

    it('shows a dash for a team without players', async () => {
      const t = await setup(1);

      // p1 alone: the first "half" is empty.
      expect(t.match.teams).toEqual({ team1: [], team2: ['p1'] });
      expect(fieldValues(t.textChannel.sentMessages[0].payload)).toMatchObject({ Red: '—', Blue: '<@p1>' });

      await t.readyAll();
      await advanceTime(1000);
      expect(fieldValues(lastEdit(t.textChannel.sentMessages[0]))).toMatchObject({ Red: '—', Blue: '<@p1>' });

      await t.vote([['p1', 'team2']]);
      await advanceTime(1000);
      expect(fieldValues(lastEdit(t.textChannel.sentMessages[0]))).toMatchObject({ Red: '—', Blue: '<@p1>' });
      expect(fieldValues(t.resultsChannel.sentMessages[0].payload)).toMatchObject({ Red: '—', Blue: '<@p1>' });

      await advanceTime(CLOSE_DELAY);
      expect(fieldValues(t.client.getUser('p1').sentMessages[0].edits[0])).toMatchObject({ Red: '—', Blue: '<@p1>' });
    });

    it('cuts the lists of very large teams at a whole mention and says how many are missing', async () => {
      // 300 players: every team list, and the list of players who are not ready, is far beyond 1024 characters.
      const t = await setup(300);
      const check = (payload: any, names: string[]) => {
        const values = fieldValues(payload);
        for (const name of names) {
          expect(values[name].length).toBeLessThanOrEqual(1024);
          expect(values[name].length).toBeGreaterThan(900);
          const lines = values[name].split('\n');
          const mentions = lines.slice(0, -1).filter((line) => line.startsWith('<@'));
          const all = name === 'Ready Status' ? 300 : 150;
          expect(lines[lines.length - 1]).toBe(`… +${all - mentions.length} more`);
          expect(mentions.length).toBeGreaterThan(100);
          mentions.forEach((line) => expect(line).toMatch(/^<@p\d+>$/));
        }
        // Every field has a value.
        Object.values(values).forEach((value) => expect(value.length).toBeGreaterThan(0));
      };

      check(t.textChannel.sentMessages[0].payload, ['Red', 'Blue', 'Ready Status']);
      expect(fieldValues(t.textChannel.sentMessages[0].payload)['Ready Status']).toMatch(
        /^0\/300\n\n\*\*Waiting for:\*\*\n<@p1>\n<@p2>\n/,
      );

      await t.handler.forceResult(1);
      await advanceTime(1000);
      check(lastEdit(t.textChannel.sentMessages[0]), ['Red', 'Blue']);
      check(t.resultsChannel.sentMessages[0].payload, ['Red', 'Blue']);
    });

    it('leaves the lists of ordinary teams alone', async () => {
      const t = await setup(10);

      expect(fieldValues(t.textChannel.sentMessages[0].payload)).toMatchObject({
        Red: '<@p1>\n<@p2>\n<@p3>\n<@p4>\n<@p5>',
        Blue: '<@p6>\n<@p7>\n<@p8>\n<@p9>\n<@p10>',
      });
    });
  });

  describe('happy path', () => {
    it('goes ready-up -> in progress -> completed -> closed and reports the result before closing', async () => {
      const t = await setup(4);

      // Ready-up: the match only starts once the last player is ready.
      await t.click('ready', 'p1');
      await t.click('ready', 'p2');
      await t.click('ready', 'p3');
      expect(t.handler.getState()).toBe(MatchState.READY_UP);
      expect(t.match.readyPlayers).toEqual(['p1', 'p2', 'p3']);
      expect(t.match.startedAt).toBeNull();

      await t.click('ready', 'p4');
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.startedAt).toBeInstanceOf(Date);
      expect(persistedState()).toBe(MatchState.IN_PROGRESS);

      // Voting: three of four votes for team 1 decide the match.
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.onMatchResult).not.toHaveBeenCalled();

      await t.vote([['p3', 'team1']]);
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(persistedState()).toBe(MatchState.COMPLETED);

      // The result is stored and handed to the queue right away ...
      expect(MatchResultModel.fake.instances).toHaveLength(1);
      const result = MatchResultModel.fake.instances[0];
      expect(result).toMatchObject({
        matchId: MATCH_ID,
        queueId: QUEUE_ID,
        gamemodeId: 'gamemode-1',
        winningTeam: 1,
        map: 'ctf_test',
        teams: { team1: ['p1', 'p2'], team2: ['p3', 'p4'] },
        players: ['p1', 'p2', 'p3', 'p4'],
        displayNames: { p1: 'name-of-p1', p2: 'name-of-p2', p3: 'name-of-p3', p4: 'name-of-p4' },
      });
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
      expect(t.onMatchResult).toHaveBeenCalledWith(result);
      expect(t.resultsChannel.sentMessages).toHaveLength(1);

      // ... but the match stays open (channels, player state) for another 10 seconds.
      await advanceTime(CLOSE_DELAY - 1);
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(t.onMatchClose).not.toHaveBeenCalled();
      expect(t.textChannel.delete).not.toHaveBeenCalled();
      expect(currentMatches(t.players)).toEqual([MATCH_ID, MATCH_ID, MATCH_ID, MATCH_ID]);

      await advanceTime(1);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(persistedState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.onMatchClose).toHaveBeenCalledWith(MATCH_ID);
      expect(t.callbacks).toEqual(['result', 'close']);

      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
      expect(t.voiceChannel1.delete).toHaveBeenCalledTimes(1);
      expect(t.voiceChannel2.delete).toHaveBeenCalledTimes(1);
      expect(t.match.discordChannelId).toBeNull();
      expect(t.match.discordVoiceChannel1Id).toBeNull();
      expect(t.match.discordVoiceChannel2Id).toBeNull();
      expect(MatchModel.fake.docs[0]).toMatchObject({ state: MatchState.CLOSED, discordChannelId: null });

      expect(currentMatches(t.players)).toEqual([null, null, null, null]);
      expect(t.client.listenerCount('interactionCreate')).toBe(0);

      expect(persistedStates()).toEqual([
        MatchState.CREATED,
        MatchState.READY_UP,
        MatchState.IN_PROGRESS,
        MatchState.COMPLETED,
        MatchState.CLOSED,
      ]);
    });

    it('records team 2 as the winner when team 2 gets the votes', async () => {
      const t = await setup(4);
      await t.readyAll();

      await t.vote([
        ['p1', 'team2'],
        ['p3', 'team2'],
        ['p4', 'team2'],
      ]);

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(MatchResultModel.fake.instances[0]).toMatchObject({ winningTeam: 2 });
      expect(t.onMatchResult).toHaveBeenCalledWith(expect.objectContaining({ winningTeam: 2 }));
    });

    it('falls back to the Discord id as display name when a user cannot be fetched', async () => {
      const t = await setup(2);
      await t.readyAll();
      t.client.users.fetch.mockImplementation(async (id: string) => {
        if (id === 'p2') throw new Error('Unknown User');
        return t.client.getUser(id);
      });

      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      expect(MatchResultModel.fake.instances[0].displayNames).toEqual({ p1: 'name-of-p1', p2: 'p2' });
    });

    it('updates the DM of each player once the match closes', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      const dm = t.client.getUser('p1').sentMessages[0];
      expect(dm.edit).not.toHaveBeenCalled();

      await advanceTime(CLOSE_DELAY);

      expect(dm.edit).toHaveBeenCalledTimes(1);
    });

    it('ignores further ready clicks of a player who is already ready', async () => {
      const t = await setup(2);

      await t.click('ready', 'p1');
      await t.click('ready', 'p1');

      expect(t.match.readyPlayers).toEqual(['p1']);
      expect(t.handler.getState()).toBe(MatchState.READY_UP);
    });
  });

  describe('timeouts', () => {
    it('cancels the match when not everyone is ready after 3 minutes, and closes it 10 seconds later', async () => {
      const t = await setup(4);
      await t.click('ready', 'p1');

      await advanceTime(READY_TIMEOUT - 1);
      expect(t.handler.getState()).toBe(MatchState.READY_UP);

      await advanceTime(1);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(persistedState()).toBe(MatchState.CANCELLED);
      expect(t.resultsChannel.sentMessages).toHaveLength(0);
      expect(t.onMatchClose).not.toHaveBeenCalled();

      await advanceTime(CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.onMatchResult).not.toHaveBeenCalled();
      expect(MatchResultModel.fake.instances).toHaveLength(0);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
      expect(currentMatches(t.players)).toEqual([null, null, null, null]);
      expect(t.client.listenerCount('interactionCreate')).toBe(0);
      expect(persistedStates()).toEqual([
        MatchState.CREATED,
        MatchState.READY_UP,
        MatchState.CANCELLED,
        MatchState.CLOSED,
      ]);
    });

    it('does not apply the ready timeout once the match has started', async () => {
      const t = await setup(2);
      await t.readyAll();

      await advanceTime(READY_TIMEOUT + CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
    });

    it('cancels a started match without a result after 2 hours, and closes it 10 seconds later', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      await advanceTime(VOTE_TIMEOUT - 1);
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);

      await advanceTime(1);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);

      await advanceTime(CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.onMatchResult).not.toHaveBeenCalled();
      expect(MatchResultModel.fake.instances).toHaveLength(0);
      expect(currentMatches(t.players)).toEqual([null, null, null, null]);
    });

    it('does not apply the vote timeout once the match is completed', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      await advanceTime(CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);

      await advanceTime(VOTE_TIMEOUT + CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('voting', () => {
    // A decision needs MORE THAN HALF OF ALL players in the match (not of the votes cast). Ties decide nothing.
    const T1 = 'team1' as const;
    const T2 = 'team2' as const;
    const X = 'cancel' as const;
    type Outcome = 'undecided' | 'team1 wins' | 'team2 wins' | 'cancelled';
    const cases: Array<[number, string, Outcome, Array<'team1' | 'team2' | 'cancel'>]> = [
      [2, '1 vote for team 1', 'undecided', [T1]],
      [2, '2 votes for team 1', 'team1 wins', [T1, T1]],
      [2, '2 votes for team 2', 'team2 wins', [T2, T2]],
      [2, 'a 1:1 tie', 'undecided', [T1, T2]],
      [2, '1 cancel vote', 'undecided', [X]],
      [2, '2 cancel votes', 'cancelled', [X, X]],
      [2, '1 win vote and 1 cancel vote', 'undecided', [T1, X]],

      [4, '2 votes for team 1 (exactly half)', 'undecided', [T1, T1]],
      [4, '3 votes for team 1', 'team1 wins', [T1, T1, T1]],
      [4, '3 votes for team 2', 'team2 wins', [T2, T2, T2]],
      [4, 'a 2:2 tie', 'undecided', [T1, T1, T2, T2]],
      [4, '2 cancel votes (exactly half)', 'undecided', [X, X]],
      [4, '3 cancel votes', 'cancelled', [X, X, X]],
      [4, 'everyone voted but nothing has a majority', 'undecided', [T1, T1, X, T2]],
      [4, '2 cancel votes against 2 win votes', 'undecided', [X, X, T1, T1]],

      [6, '3 votes for team 1 (exactly half)', 'undecided', [T1, T1, T1]],
      [6, '4 votes for team 1', 'team1 wins', [T1, T1, T1, T1]],
      [6, '4 votes for team 2', 'team2 wins', [T2, T2, T2, T2]],
      [6, 'a 3:3 tie', 'undecided', [T1, T1, T1, T2, T2, T2]],
      [6, '3 cancel votes (exactly half)', 'undecided', [X, X, X]],
      [6, '4 cancel votes', 'cancelled', [X, X, X, X]],
      [6, '3 votes for team 1 against 2 for team 2 and 1 cancel', 'undecided', [T1, T1, T1, T2, T2, X]],
    ];

    it.each(cases)('with %i players, %s -> %s', async (playerCount, _description, outcome, choices) => {
      const t = await setup(playerCount);
      await t.readyAll();

      // The i-th choice is cast by the i-th player.
      await t.vote(choices.map((choice, i) => [t.players[i], choice]));

      const expectedState = {
        undecided: MatchState.IN_PROGRESS,
        'team1 wins': MatchState.COMPLETED,
        'team2 wins': MatchState.COMPLETED,
        cancelled: MatchState.CANCELLED,
      }[outcome];
      expect(t.handler.getState()).toBe(expectedState);

      if (outcome === 'team1 wins' || outcome === 'team2 wins') {
        const winningTeam = outcome === 'team1 wins' ? 1 : 2;
        expect(MatchResultModel.fake.instances).toHaveLength(1);
        expect(MatchResultModel.fake.instances[0].winningTeam).toBe(winningTeam);
        expect(t.onMatchResult).toHaveBeenCalledTimes(1);
      } else {
        expect(MatchResultModel.fake.instances).toHaveLength(0);
        expect(t.onMatchResult).not.toHaveBeenCalled();
      }
    });

    it('closes a match cancelled by vote after 10 seconds, without a result', async () => {
      const t = await setup(4);
      await t.readyAll();

      await t.vote([
        ['p1', 'cancel'],
        ['p2', 'cancel'],
        ['p4', 'cancel'],
      ]);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(t.resultsChannel.sentMessages).toHaveLength(0);

      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.callbacks).toEqual(['close']);
      expect(MatchResultModel.fake.instances).toHaveLength(0);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
      expect(currentMatches(t.players)).toEqual([null, null, null, null]);
    });

    it('counts a player only once, however often they click', async () => {
      const t = await setup(4);
      await t.readyAll();

      await t.vote([
        ['p1', 'team1'],
        ['p1', 'team1'],
        ['p1', 'team1'],
      ]);

      expect(t.match.votes).toEqual({ team1: ['p1'], team2: [], cancel: [] });
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
    });

    it('moves a vote when a player switches, so that a switch can decide the match', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
        ['p3', 'team2'],
        ['p4', 'cancel'],
      ]);
      expect(t.match.votes).toEqual({ team1: ['p1', 'p2'], team2: ['p3'], cancel: ['p4'] });

      await t.vote([['p4', 'team2']]);
      expect(t.match.votes).toEqual({ team1: ['p1', 'p2'], team2: ['p3', 'p4'], cancel: [] });
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);

      await t.vote([['p3', 'team1']]);
      expect(t.match.votes).toEqual({ team1: ['p1', 'p2', 'p3'], team2: ['p4'], cancel: [] });
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(MatchResultModel.fake.instances[0].winningTeam).toBe(1);
    });

    it('lets a player take a deciding vote away again before the majority is reached', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
        ['p1', 'team2'],
        ['p3', 'team1'],
      ]);

      expect(t.match.votes).toEqual({ team1: ['p2', 'p3'], team2: ['p1'], cancel: [] });
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
    });

    it('persists votes that do not decide the match yet', async () => {
      const t = await setup(4);
      await t.readyAll();

      await t.vote([['p2', 'team2']]);

      expect(MatchModel.fake.docs[0].votes).toEqual({ team1: [], team2: ['p2'], cancel: [] });
    });

    it('does not accept votes before the match has started', async () => {
      const t = await setup(2);
      await t.click('ready', 'p1');

      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      expect(t.match.votes).toEqual({ team1: [], team2: [], cancel: [] });
      expect(t.handler.getState()).toBe(MatchState.READY_UP);
    });

    it('does not accept votes once the match is decided', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
        ['p3', 'team1'],
      ]);

      await t.vote([
        ['p4', 'team2'],
        ['p1', 'team2'],
        ['p4', 'cancel'],
      ]);

      expect(t.match.votes).toEqual({ team1: ['p1', 'p2', 'p3'], team2: [], cancel: [] });
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(MatchResultModel.fake.instances).toHaveLength(1);
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
    });
  });

  describe('interactions', () => {
    it('rejects ready clicks, votes and auto-join from users who are not in the match', async () => {
      const t = await setup(2);

      const ready = await t.click('ready', 'outsider');
      expect(t.match.readyPlayers).toEqual([]);
      expect(ready.editReply).toHaveBeenCalledTimes(1);

      await t.readyAll();
      await t.vote([
        ['outsider', 'team1'],
        ['outsider', 'cancel'],
        ['p1', 'team2'],
      ]);
      expect(t.match.votes).toEqual({ team1: [], team2: ['p1'], cancel: [] });

      await t.vote([['p2', 'team2']]);
      await t.click('autojoin_queue', 'outsider');
      await advanceTime(CLOSE_DELAY);
      expect(t.onPlayersJoinQueue).not.toHaveBeenCalled();
    });

    it('acknowledges its own buttons and answers them through editReply', async () => {
      const t = await setup(2);

      const interaction = await t.click('ready', 'p1');

      expect(interaction.deferReply).toHaveBeenCalledTimes(1);
      expect(interaction.editReply).toHaveBeenCalledTimes(1);
      expect(interaction.reply).not.toHaveBeenCalled();
    });

    it('ignores buttons of other matches and interactions that are not buttons', async () => {
      const t = await setup(2);

      const otherMatch = await t.click('ready', 'p1', OTHER_MATCH_ID);
      const notAButton = createFakeButtonInteraction(`ready_${MATCH_ID}`, 'p1');
      notAButton.isButton.mockReturnValue(false);
      t.client.emit('interactionCreate', notAButton);
      await flushPromises();

      for (const interaction of [otherMatch, notAButton]) {
        expect(interaction.deferReply).not.toHaveBeenCalled();
        expect(interaction.editReply).not.toHaveBeenCalled();
      }
      expect(t.match.readyPlayers).toEqual([]);
    });

    it('drops a click whose acknowledgement fails', async () => {
      const t = await setup(2);
      const interaction = createFakeButtonInteraction(`ready_${MATCH_ID}`, 'p1');
      failOnce(interaction.deferReply, new Error('Unknown interaction'));

      t.client.emit('interactionCreate', interaction);
      await flushPromises();

      expect(t.match.readyPlayers).toEqual([]);
      expect(interaction.editReply).not.toHaveBeenCalled();
    });

    it('handles clicks that arrive at the same moment one after the other', async () => {
      const t = await setup(4);
      await t.readyAll();

      // Four votes in the same tick: the third one decides, the fourth must not be counted or decide again.
      for (const id of ['p1', 'p2', 'p3', 'p4']) {
        t.client.emit('interactionCreate', createFakeButtonInteraction(`vote_team1_${MATCH_ID}`, id));
      }
      await flushPromises();

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(t.match.votes.team1).toEqual(['p1', 'p2', 'p3']);
      expect(MatchResultModel.fake.instances).toHaveLength(1);
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
    });

    it('answers a refresh click without changing the match', async () => {
      const t = await setup(2);

      const interaction = await t.click('refresh_match', 'p1');

      expect(interaction.editReply).toHaveBeenCalledTimes(1);
      expect(t.handler.getState()).toBe(MatchState.READY_UP);
      expect(t.match.readyPlayers).toEqual([]);
    });

    it('removes its interaction listener when the match closes, so later clicks are ignored', async () => {
      const t = await setup(2);
      const unrelatedListener = jest.fn();
      t.client.on('interactionCreate', unrelatedListener);
      expect(t.client.listenerCount('interactionCreate')).toBe(2);

      await t.handler.forceCancel();

      expect(t.client.listeners('interactionCreate')).toEqual([unrelatedListener]);
      const late = await t.click('ready', 'p1');
      expect(late.deferReply).not.toHaveBeenCalled();
      expect(t.match.readyPlayers).toEqual([]);
    });
  });

  describe('auto-join', () => {
    const playToCompletion = async (t: Awaited<ReturnType<typeof setup>>) => {
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
        ['p3', 'team1'],
      ]);
    };

    it('re-queues only the players who registered, in one call, after the match is closed', async () => {
      const t = await setup(4);
      await playToCompletion(t);

      await t.click('autojoin_queue', 'p1');
      await t.click('autojoin_queue', 'p3');
      await t.click('autojoin_queue', 'outsider');
      expect(t.onPlayersJoinQueue).not.toHaveBeenCalled();

      await advanceTime(CLOSE_DELAY);

      expect(t.onPlayersJoinQueue).toHaveBeenCalledTimes(1);
      expect(t.onPlayersJoinQueue).toHaveBeenCalledWith(['p1', 'p3'], QUEUE_ID);
      expect(t.callbacks).toEqual(['result', 'close', 'autojoin']);
    });

    it('lets a player unregister again by clicking a second time', async () => {
      const t = await setup(4);
      await playToCompletion(t);

      await t.click('autojoin_queue', 'p1');
      await t.click('autojoin_queue', 'p2');
      await t.click('autojoin_queue', 'p1');
      await advanceTime(CLOSE_DELAY);

      expect(t.onPlayersJoinQueue).toHaveBeenCalledWith(['p2'], QUEUE_ID);
    });

    it('does not call the queue when nobody registered', async () => {
      const t = await setup(4);
      await playToCompletion(t);

      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onPlayersJoinQueue).not.toHaveBeenCalled();
    });

    it('also re-queues registered players of a cancelled match', async () => {
      const t = await setup(2);
      await advanceTime(READY_TIMEOUT);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);

      await t.click('autojoin_queue', 'p2');
      await advanceTime(CLOSE_DELAY);

      expect(t.onPlayersJoinQueue).toHaveBeenCalledWith(['p2'], QUEUE_ID);
    });

    it('closes normally when the queue rejects the auto-join', async () => {
      const t = await setup(2);
      await advanceTime(READY_TIMEOUT);
      await t.click('autojoin_queue', 'p1');
      t.onPlayersJoinQueue.mockRejectedValueOnce(new Error('queue is gone'));

      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
    });

    it('closes normally without an auto-join callback, even if players registered', async () => {
      const t = await setup(2, { withAutojoin: false });
      await advanceTime(READY_TIMEOUT);
      await t.click('autojoin_queue', 'p1');

      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('forceCancel', () => {
    it('closes a match that is waiting for ready-ups immediately, without a result', async () => {
      const t = await setup(4);
      await t.click('ready', 'p1');

      await t.handler.forceCancel('test');

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(persistedStates()).toEqual([
        MatchState.CREATED,
        MatchState.READY_UP,
        MatchState.CANCELLED,
        MatchState.CLOSED,
      ]);
      expect(t.callbacks).toEqual(['close']);
      expect(MatchResultModel.fake.instances).toHaveLength(0);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
      expect(t.voiceChannel1.delete).toHaveBeenCalledTimes(1);
      expect(t.voiceChannel2.delete).toHaveBeenCalledTimes(1);
      expect(currentMatches(t.players)).toEqual([null, null, null, null]);
      expect(t.client.listenerCount('interactionCreate')).toBe(0);
    });

    it('closes a running match immediately and discards the votes cast so far', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      await t.handler.forceCancel();

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.callbacks).toEqual(['close']);
      expect(MatchResultModel.fake.instances).toHaveLength(0);
      expect(currentMatches(t.players)).toEqual([null, null, null, null]);
    });

    it('leaves no timer behind that could act on the closed match', async () => {
      const t = await setup(4);
      await t.handler.forceCancel();

      await advanceTime(READY_TIMEOUT + VOTE_TIMEOUT + CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
    });

    it('closes only once when called during the 10 second delay of a cancelled match', async () => {
      const t = await setup(4);
      await advanceTime(READY_TIMEOUT);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);

      await t.handler.forceCancel();
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      await advanceTime(CLOSE_DELAY);

      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
    });

    it('still closes the match when the cancellation notice cannot be sent', async () => {
      const t = await setup(4);
      failAlways(t.textChannel.send, new Error('Missing Access'));

      await t.handler.forceCancel();

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
    });
  });

  describe('state guards', () => {
    // Between the ready timeout and the close 10 seconds later the Ready button may still be clicked.
    it('does not start a match from a Ready click that arrives after the ready timeout', async () => {
      const t = await setup(2);
      await t.click('ready', 'p1');
      await advanceTime(READY_TIMEOUT);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);

      await t.click('ready', 'p2');

      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(t.match.startedAt).toBeNull();
      expect(t.match.readyPlayers).toEqual(['p1']);
      await advanceTime(CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
    });

    it('does not count Ready clicks once the match is in progress or completed', async () => {
      const t = await setup(2);
      await t.readyAll();
      const startedAt = t.match.startedAt;

      await t.click('ready', 'p1');
      expect(t.match.readyPlayers).toEqual(['p1', 'p2']);
      expect(t.match.startedAt).toBe(startedAt);

      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      const late = await t.click('ready', 'p1');

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(late.editReply).toHaveBeenCalledTimes(1);
    });

    it('only registers players for auto-join once the match has ended', async () => {
      const t = await setup(2);

      const duringReadyUp = await t.click('autojoin_queue', 'p1');
      await t.readyAll();
      const duringMatch = await t.click('autojoin_queue', 'p2');
      expect(duringReadyUp.editReply).toHaveBeenCalledTimes(1);
      expect(duringMatch.editReply).toHaveBeenCalledTimes(1);

      await t.vote([
        ['p1', 'cancel'],
        ['p2', 'cancel'],
      ]);
      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onPlayersJoinQueue).not.toHaveBeenCalled();
    });

    it('forceCancel keeps the outcome of a completed match and only closes it early', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      const messagesBefore = t.textChannel.sentMessages.length;

      await t.handler.forceCancel('shutdown');

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(persistedStates()).toEqual([
        MatchState.CREATED,
        MatchState.READY_UP,
        MatchState.IN_PROGRESS,
        MatchState.COMPLETED,
        MatchState.CLOSED,
      ]);
      expect(t.textChannel.sentMessages).toHaveLength(messagesBefore);
      expect(t.callbacks).toEqual(['result', 'close']);

      await advanceTime(CLOSE_DELAY);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
    });

    it('forceCancel on a closed match does nothing', async () => {
      const t = await setup(2);
      await t.handler.forceCancel();
      const updates = MatchModel.updateOne.mock.calls.length;

      await t.handler.forceCancel();

      expect(MatchModel.updateOne.mock.calls).toHaveLength(updates);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
    });

    it('closes once when forceCancel is called twice at the same moment', async () => {
      const t = await setup(2);

      await Promise.all([t.handler.forceCancel(), t.handler.forceCancel()]);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
    });
  });

  describe('failing Discord and database calls', () => {
    // captureTimerRejections turns a rejection that escapes a timer callback into an ordinary assertion failure.
    it('closes the match when the channel cannot be written to as the ready timeout fires', async () => {
      const unhandledRejections = captureTimerRejections();
      const t = await setup(2);
      failAlways(t.textChannel.send, new Error('Missing Access'));

      await advanceTime(READY_TIMEOUT);
      await advanceTime(CLOSE_DELAY);

      expect(unhandledRejections).toEqual([]);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(currentMatches(t.players)).toEqual([null, null]);
    });

    it('finishes closing the match when clearing one player fails', async () => {
      const unhandledRejections = captureTimerRejections();
      const t = await setup(2);
      failOnce(playerService.clearPlayerMatch, new Error('database unavailable'));

      await advanceTime(READY_TIMEOUT);
      await advanceTime(CLOSE_DELAY);

      expect(unhandledRejections).toEqual([]);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
      expect(playerService.get('p2')?.currentMatch).toBeNull();
      // The player whose release could not be stored is not kept locked in the closed match either.
      expect(playerService.get('p1')?.currentMatch).toBeNull();
    });

    it('closes the match when the channel cannot be written to as the vote timeout fires', async () => {
      const unhandledRejections = captureTimerRejections();
      const t = await setup(2);
      await t.readyAll();
      failAlways(t.textChannel.send, new Error('Unknown Channel'));

      await advanceTime(VOTE_TIMEOUT);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      await advanceTime(CLOSE_DELAY);

      expect(unhandledRejections).toEqual([]);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
    });

    it('still times out a match whose start could not be announced', async () => {
      const t = await setup(2);
      await t.click('ready', 'p1');
      failAlways(t.textChannel.send, new Error('Unknown Channel'));
      await t.click('ready', 'p2');
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);

      await advanceTime(VOTE_TIMEOUT + CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(currentMatches(t.players)).toEqual([null, null]);
    });

    it('closes a completed match whose result could not be announced', async () => {
      const t = await setup(2);
      await t.readyAll();
      failAlways(t.textChannel.send, new Error('Unknown Channel'));
      failAlways(t.resultsChannel.send, new Error('Unknown Channel'));

      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.callbacks).toEqual(['result', 'close']);
    });

    it('releases the players, deletes the other channels and tells the queue when a channel cannot be deleted', async () => {
      const unhandledRejections = captureTimerRejections();
      const t = await setup(4);
      failAlways(t.textChannel.delete, new Error('Unknown Channel'));
      failAlways(t.voiceChannel1.delete, new Error('Missing Permissions'));

      await advanceTime(READY_TIMEOUT);
      await advanceTime(CLOSE_DELAY);

      expect(unhandledRejections).toEqual([]);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.voiceChannel2.delete).toHaveBeenCalledTimes(1);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(currentMatches(t.players)).toEqual([null, null, null, null]);
      expect(t.client.listenerCount('interactionCreate')).toBe(0);
      // The ids of the channels that are still there stay in the database.
      expect(MatchModel.fake.docs[0]).toMatchObject({
        state: MatchState.CLOSED,
        discordChannelId: t.textChannel.id,
        discordVoiceChannel1Id: t.voiceChannel1.id,
        discordVoiceChannel2Id: null,
      });
    });

    it('still re-queues auto-join players when the queue callback for the close throws', async () => {
      const t = await setup(2);
      await advanceTime(READY_TIMEOUT);
      await t.click('autojoin_queue', 'p1');
      t.onMatchClose.mockImplementationOnce(() => {
        throw new Error('queue is gone');
      });

      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onPlayersJoinQueue).toHaveBeenCalledWith(['p1'], QUEUE_ID);
    });

    it('still closes when the DM of a player cannot be updated', async () => {
      const t = await setup(2);
      failAlways(t.client.getUser('p1').sentMessages[0].edit, new Error('Cannot send messages to this user'));

      await advanceTime(READY_TIMEOUT + CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.client.getUser('p2').sentMessages[0].edit).toHaveBeenCalledTimes(1);
    });
  });

  describe('player state', () => {
    it('does not clear the match of a player who is already in a different match', async () => {
      const t = await setup(2);
      await advanceTime(READY_TIMEOUT);
      playerService.seed('p1', { currentMatch: OTHER_MATCH_ID });

      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(playerService.get('p2')?.currentMatch).toBeNull();
      expect(playerService.get('p1')?.currentMatch).toBe(OTHER_MATCH_ID);
    });

    // Tournament players may never have used a queue, so PlayerService has never heard of them.
    it('runs and closes a match whose players are unknown to the player service', async () => {
      const t = await setup(2, { knownPlayers: false });

      await t.readyAll();
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      await t.vote([
        ['p1', 'team2'],
        ['p2', 'team2'],
      ]);
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.callbacks).toEqual(['result', 'close']);
      expect(t.guild.createdChannels.every((channel) => channel.deleted)).toBe(true);
      expect(playerService.setPlayerMatch).not.toHaveBeenCalled();
      expect(playerService.get('p1')).toBeUndefined();
    });
  });

  describe('options', () => {
    /** The custom ids of the buttons on the match message as last posted or edited. */
    const buttonIds = (t: Awaited<ReturnType<typeof setup>>): string[] => {
      const message = t.textChannel.sentMessages[0];
      const payload = message.edits.length > 0 ? message.edits[message.edits.length - 1] : message.payload;
      return payload.components.flatMap((row: any) => row.components.map((button: any) => button.data.custom_id));
    };

    it('uses the queue behaviour by default', () => {
      expect(DEFAULT_MATCH_HANDLER_OPTIONS).toEqual({
        readyTimeoutMs: READY_TIMEOUT,
        voteTimeoutMs: VOTE_TIMEOUT,
        closeDelayMs: CLOSE_DELAY,
        resultStaysMs: 0,
        onMatchResultTimeoutMs: 30 * 1000,
        allowCancelVote: true,
        createVoiceChannels: true,
        onReadyTimeout: 'cancel',
        onVoteTimeout: 'cancel',
        postCancelledToResultsChannel: false,
        mapSelection: {
          mode: 'random',
          turnTimeoutMs: 30 * 1000,
          voteWindowMs: 45 * 1000,
          poolSize: 5,
          firstBan: 'random',
          voteResolution: 'weighted',
        },
      });
    });

    describe('postCancelledToResultsChannel', () => {
      const cancelByVote = async (handlerOptions?: Partial<MatchHandlerOptions>) => {
        const t = await setup(4, { handlerOptions });
        await t.readyAll();
        await t.vote([
          ['p1', 'cancel'],
          ['p2', 'cancel'],
          ['p3', 'cancel'],
        ]);
        await advanceTime(CLOSE_DELAY);
        return t;
      };

      it('by default posts no cancelled match to the results channel, whatever cancelled it', async () => {
        const voted = await cancelByVote();
        const notReady = await setup(4);
        await advanceTime(READY_TIMEOUT + CLOSE_DELAY);
        const noResult = await setup(4);
        await noResult.readyAll();
        await advanceTime(VOTE_TIMEOUT + CLOSE_DELAY);

        for (const t of [voted, notReady, noResult]) {
          expect(t.handler.getState()).toBe(MatchState.CLOSED);
          expect(t.resultsChannel.sentMessages).toHaveLength(0);
        }
      });

      it('by default still posts a completed match', async () => {
        const t = await setup(4);
        await t.readyAll();
        await t.vote([
          ['p1', 'team1'],
          ['p2', 'team1'],
          ['p3', 'team1'],
        ]);

        expect(t.resultsChannel.sentMessages).toHaveLength(1);
        expect(t.resultsChannel.sentMessages[0].payload.embeds[0].data.title).toBe('Match Completed 🏆');
      });

      it('when switched on posts cancelled matches too', async () => {
        const voted = await cancelByVote({ postCancelledToResultsChannel: true });
        const notReady = await setup(4, { handlerOptions: { postCancelledToResultsChannel: true } });
        await advanceTime(READY_TIMEOUT + CLOSE_DELAY);

        for (const t of [voted, notReady]) {
          expect(t.resultsChannel.sentMessages).toHaveLength(1);
          expect(t.resultsChannel.sentMessages[0].payload.embeds[0].data.title).toBe('Match Cancelled ❌');
        }
      });

      it('never posts a force-cancelled match', async () => {
        const t = await setup(4, { handlerOptions: { postCancelledToResultsChannel: true } });

        await t.handler.forceCancel('admin');

        expect(t.resultsChannel.sentMessages).toHaveLength(0);
      });
    });

    it('keeps the defaults for options that are left out or undefined', async () => {
      const t = await setup(2, { handlerOptions: { readyTimeoutMs: undefined, closeDelayMs: 500 } });

      await advanceTime(READY_TIMEOUT - 1);
      expect(t.handler.getState()).toBe(MatchState.READY_UP);
      await advanceTime(1);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      await advanceTime(500);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
    });

    it('honours a short ready timeout', async () => {
      const t = await setup(2, { handlerOptions: { readyTimeoutMs: 30_000 } });
      await t.click('ready', 'p1');

      await advanceTime(29_999);
      expect(t.handler.getState()).toBe(MatchState.READY_UP);

      await advanceTime(1);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
    });

    it('honours the vote timeout', async () => {
      const t = await setup(2, { handlerOptions: { voteTimeoutMs: 15 * 60 * 1000 } });
      await t.readyAll();

      await advanceTime(15 * 60 * 1000 - 1);
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);

      await advanceTime(1);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
    });

    it('honours the close delay, after a result and after a cancellation, and names it in the notice', async () => {
      const completed = await setup(2, { handlerOptions: { closeDelayMs: 60_000 } });
      await completed.readyAll();
      await completed.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      const notice = completed.textChannel.sentMessages[completed.textChannel.sentMessages.length - 1];
      expect(notice.payload.embeds[0].data.description).toContain('60 seconds');
      await advanceTime(59_999);
      expect(completed.handler.getState()).toBe(MatchState.COMPLETED);
      await advanceTime(1);
      expect(completed.handler.getState()).toBe(MatchState.CLOSED);

      const cancelled = await setup(2, { handlerOptions: { closeDelayMs: 1_000 } });
      await advanceTime(READY_TIMEOUT);
      await advanceTime(999);
      expect(cancelled.handler.getState()).toBe(MatchState.CANCELLED);
      await advanceTime(1);
      expect(cancelled.handler.getState()).toBe(MatchState.CLOSED);
    });

    it('says "10 seconds" in the notices by default', async () => {
      const t = await setup(2);
      await advanceTime(READY_TIMEOUT);

      const notice = t.textChannel.sentMessages[t.textChannel.sentMessages.length - 1];
      expect(notice.payload.embeds[0].data.description).toBe(
        'You can join queues once this match closes. The match will be closed in 10 seconds.',
      );
    });

    it('offers the cancel vote by default', async () => {
      const t = await setup(2);
      await t.readyAll();
      await advanceTime(1000);

      expect(buttonIds(t)).toEqual([
        `vote_team1_${MATCH_ID}`,
        `vote_team2_${MATCH_ID}`,
        `vote_cancel_${MATCH_ID}`,
        `refresh_match_${MATCH_ID}`,
      ]);
    });

    it('hides the cancel vote and rejects cancel votes when it is switched off', async () => {
      const t = await setup(2, { handlerOptions: { allowCancelVote: false } });
      await t.readyAll();
      await advanceTime(1000);

      expect(buttonIds(t)).toEqual([`vote_team1_${MATCH_ID}`, `vote_team2_${MATCH_ID}`, `refresh_match_${MATCH_ID}`]);
      const votesField = t.textChannel.sentMessages[0].edits
        .slice(-1)[0]
        .embeds[0].data.fields.find((field: any) => field.name === 'Votes');
      expect(votesField.value).not.toContain('Cancel');

      await t.vote([['p1', 'team1']]);
      const rejected = await t.click('vote_cancel', 'p1');
      await t.click('vote_cancel', 'p2');

      expect(rejected.editReply).toHaveBeenCalledTimes(1);
      // The rejected click neither counts nor takes the player's earlier vote away.
      expect(t.match.votes).toEqual({ team1: ['p1'], team2: [], cancel: [] });
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);

      await t.vote([['p2', 'team1']]);
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
    });

    it('creates no voice channels when they are switched off, and closes cleanly', async () => {
      const t = await setup(4, { handlerOptions: { createVoiceChannels: false } });

      expect(t.guild.createdChannels).toHaveLength(1);
      expect(t.match.discordChannelId).toBe(t.textChannel.id);
      expect(t.match.discordVoiceChannel1Id).toBeNull();
      expect(t.match.discordVoiceChannel2Id).toBeNull();

      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
        ['p3', 'team1'],
      ]);
      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.textChannel.deleted).toBe(true);
      expect(t.callbacks).toEqual(['result', 'close']);
    });

    it.each([
      ['readyTimeoutMs', 0],
      ['readyTimeoutMs', Number.NaN],
      ['voteTimeoutMs', Number.POSITIVE_INFINITY],
      ['voteTimeoutMs', 2 ** 31],
      ['closeDelayMs', -1],
    ])('refuses %s = %p instead of arming a timer that fires at once', (option, value) => {
      const create = () =>
        new MatchHandler({
          client: createFakeClient() as any,
          guild: createFakeGuild() as any,
          category: createFakeCategory() as any,
          match: createMatch(2),
          options: { [option]: value },
        });

      expect(create).toThrow(option);
    });

    it('refuses a ready-timeout behaviour it does not implement', () => {
      const create = () =>
        new MatchHandler({
          client: createFakeClient() as any,
          guild: createFakeGuild() as any,
          category: createFakeCategory() as any,
          match: createMatch(2),
          options: { onReadyTimeout: 'forfeit' as any },
        });

      expect(create).toThrow('onReadyTimeout');
    });
  });

  describe('a result that cannot be saved', () => {
    const completeWithFailingSave = async () => {
      const t = await setup(2);
      await t.readyAll();
      MatchResultModel.fake.save.mockRejectedValueOnce(new Error('database unavailable'));
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      return t;
    };

    it('is not reported to the queue', async () => {
      const t = await completeWithFailingSave();

      expect(MatchResultModel.fake.docs).toHaveLength(0);
      expect(t.onMatchResult).not.toHaveBeenCalled();
    });

    it('still completes and closes the match, and tells the players that it does not count', async () => {
      const t = await completeWithFailingSave();

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      const announcement = t.textChannel.sentMessages[t.textChannel.sentMessages.length - 1];
      expect(announcement.payload.content).toContain('Red wins!');
      expect(announcement.payload.embeds[0].data.description).toContain('could not be saved');

      await advanceTime(CLOSE_DELAY);

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.callbacks).toEqual(['close']);
      expect(currentMatches(t.players)).toEqual([null, null]);
      expect(MatchModel.fake.docs[0]).toMatchObject({ outcome: 'completed', winningTeam: 1, resultSource: 'votes' });
    });

    it('is reported through onMatchEnd as completed, with the winner, flagged as not saved', async () => {
      const t = await completeWithFailingSave();

      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        outcome: 'completed',
        reason: 'votes',
        winningTeam: 1,
        resultSource: 'votes',
        resultSaved: false,
      });
    });

    it('does not mention the problem when the result was saved', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      const announcement = t.textChannel.sentMessages[t.textChannel.sentMessages.length - 1];
      expect(announcement.payload.content).toBe('🏆 **Match completed!** Red wins!');
      expect(announcement.payload.embeds[0].data.description).toBe('GG! The match will be closed in 10 seconds.');
    });
  });

  describe('onMatchEnd', () => {
    it('reports a match completed by votes, after the result and before the close', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.vote([
        ['p1', 'team2'],
        ['p2', 'team2'],
      ]);
      expect(t.onMatchEnd).not.toHaveBeenCalled();

      await t.vote([['p3', 'team2']]);

      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        outcome: 'completed',
        reason: 'votes',
        winningTeam: 2,
        resultSource: 'votes',
        resultSaved: true,
      });
      expect(t.order).toEqual(['result', 'end']);

      await t.click('autojoin_queue', 'p1');
      await advanceTime(CLOSE_DELAY);

      expect(t.order).toEqual(['result', 'end', 'close', 'autojoin']);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
    });

    it('reports a ready timeout with the players who were not ready', async () => {
      const t = await setup(4);
      await t.click('ready', 'p3');
      await t.click('ready', 'p1');

      await advanceTime(READY_TIMEOUT);

      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        outcome: 'cancelled',
        reason: 'ready_timeout',
        notReadyPlayers: ['p2', 'p4'],
      });
      expect(t.order).toEqual(['end']);

      await advanceTime(CLOSE_DELAY);
      expect(t.order).toEqual(['end', 'close']);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
    });

    it('reports a vote timeout', async () => {
      const t = await setup(2);
      await t.readyAll();

      await advanceTime(VOTE_TIMEOUT);

      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith({ matchId: MATCH_ID, outcome: 'cancelled', reason: 'vote_timeout' });
    });

    it('reports a match cancelled by vote', async () => {
      const t = await setup(2);
      await t.readyAll();

      await t.vote([
        ['p1', 'cancel'],
        ['p2', 'cancel'],
      ]);

      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith({ matchId: MATCH_ID, outcome: 'cancelled', reason: 'cancel_vote' });
    });

    it('reports forceCancel before the match is closed, with the reason given', async () => {
      const t = await setup(2);
      await t.readyAll();

      await t.handler.forceCancel('Queue shutdown');

      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        outcome: 'cancelled',
        reason: 'force_cancel',
        detail: 'Queue shutdown',
      });
      expect(t.order).toEqual(['end', 'close']);
    });

    it('reports once when forceCancel closes a match that has already ended', async () => {
      const cancelled = await setup(2);
      await advanceTime(READY_TIMEOUT);
      await cancelled.handler.forceCancel();
      await advanceTime(CLOSE_DELAY);
      expect(cancelled.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(cancelled.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: 'ready_timeout' }));

      const completed = await setup(2);
      await completed.readyAll();
      await completed.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      await completed.handler.forceCancel();
      await completed.handler.forceCancel();
      expect(completed.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(completed.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'completed' }));
    });

    it('reports nothing while the match is undecided', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
        ['p3', 'team2'],
        ['p4', 'cancel'],
      ]);

      expect(t.onMatchEnd).not.toHaveBeenCalled();
    });

    it('closes the match even if the callback throws, rejects or never settles', async () => {
      const failures: Array<() => void | Promise<void>> = [
        () => {
          throw new Error('listener bug');
        },
        () => Promise.reject(new Error('listener rejected')),
        () => new Promise<void>(() => undefined),
      ];
      for (const failure of failures) {
        const unhandledRejections = captureTimerRejections();
        const t = await setup(2);
        t.onMatchEnd.mockImplementation(failure);

        await advanceTime(READY_TIMEOUT);
        expect(t.handler.getState()).toBe(MatchState.CANCELLED);
        await advanceTime(CLOSE_DELAY);

        expect(t.handler.getState()).toBe(MatchState.CLOSED);
        expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
        expect(t.onMatchClose).toHaveBeenCalledTimes(1);
        expect(unhandledRejections).toEqual([]);
        jest.restoreAllMocks();
        silenceConsole();
      }
    });

    it('is still reported when the outcome cannot be announced', async () => {
      const t = await setup(2);
      await t.readyAll();
      failAlways(t.textChannel.send, new Error('Unknown Channel'));
      failAlways(t.resultsChannel.send, new Error('Unknown Channel'));

      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      expect(t.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'completed', winningTeam: 1 }));
    });
  });

  describe('stored outcome', () => {
    const storedOutcome = () => {
      const { outcome, winningTeam, resultSource } = MatchModel.fake.docs[0];
      return { outcome, winningTeam, resultSource };
    };

    it('is empty while the match is undecided', async () => {
      const t = await setup(2);
      expect(storedOutcome()).toEqual({ outcome: null, winningTeam: null, resultSource: null });

      await t.readyAll();
      await t.vote([['p1', 'team1']]);

      expect(storedOutcome()).toEqual({ outcome: null, winningTeam: null, resultSource: null });
    });

    it('keeps winner and source of a completed match after it is closed', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([
        ['p1', 'team2'],
        ['p2', 'team2'],
      ]);
      expect(storedOutcome()).toEqual({ outcome: 'completed', winningTeam: 2, resultSource: 'votes' });
      expect(t.match).toMatchObject({ outcome: 'completed', winningTeam: 2, resultSource: 'votes' });

      await advanceTime(CLOSE_DELAY);

      expect(persistedState()).toBe(MatchState.CLOSED);
      expect(storedOutcome()).toEqual({ outcome: 'completed', winningTeam: 2, resultSource: 'votes' });
    });

    it('keeps "cancelled" after a cancelled match is closed, however it was cancelled', async () => {
      const timedOut = await setup(2);
      await advanceTime(READY_TIMEOUT);
      expect(storedOutcome()).toEqual({ outcome: 'cancelled', winningTeam: null, resultSource: null });
      await advanceTime(CLOSE_DELAY);
      expect(timedOut.handler.getState()).toBe(MatchState.CLOSED);
      expect(storedOutcome()).toEqual({ outcome: 'cancelled', winningTeam: null, resultSource: null });

      MatchModel.fake.reset();
      const forced = await setup(2);
      await forced.handler.forceCancel();
      expect(persistedState()).toBe(MatchState.CLOSED);
      expect(storedOutcome()).toEqual({ outcome: 'cancelled', winningTeam: null, resultSource: null });
    });

    it('shows the stored winner in the DMs and the results channel without looking the result up again', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([
        ['p1', 'team2'],
        ['p2', 'team2'],
      ]);
      await advanceTime(CLOSE_DELAY);

      const title = (userId: string) => t.client.getUser(userId).sentMessages[0].edits[0].embeds[0].data.title;
      expect(title('p1')).toContain('Lost');
      expect(title('p2')).toContain('Won');
      const resultField = t.resultsChannel.sentMessages[0].payload.embeds[0].data.fields.find(
        (field: any) => field.name === 'Result',
      );
      expect(resultField.value).toBe('Blue won');
      expect(MatchResultModel.findOne).not.toHaveBeenCalled();
    });
  });

  describe('forceResult', () => {
    /** The fields of the match message as last posted or edited. */
    const resultField = (t: Awaited<ReturnType<typeof setup>>) => {
      const message = t.textChannel.sentMessages[0];
      return message.edits[message.edits.length - 1].embeds[0].data.fields.find((field: any) =>
        field.name.includes('Result'),
      );
    };

    it('completes a running match with the given winner, whatever the votes say', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      await expect(t.handler.forceResult(2, 'Red did not show up')).resolves.toBe(true);

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(t.match).toMatchObject({ outcome: 'completed', winningTeam: 2, resultSource: 'forced' });
      expect(MatchModel.fake.docs[0]).toMatchObject({ outcome: 'completed', winningTeam: 2, resultSource: 'forced' });
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(MatchResultModel.fake.docs[0]).toMatchObject({ matchId: MATCH_ID, winningTeam: 2 });
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
      expect(t.onMatchResult).toHaveBeenCalledWith(expect.objectContaining({ winningTeam: 2 }));
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        outcome: 'completed',
        reason: 'forced_result',
        detail: 'Red did not show up',
        winningTeam: 2,
        resultSource: 'forced',
        resultSaved: true,
      });

      const announcement = t.textChannel.sentMessages[t.textChannel.sentMessages.length - 1];
      expect(announcement.payload.content).toContain('Blue wins!');
      expect(announcement.payload.content).toContain('Red did not show up');

      await advanceTime(CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.order).toEqual(['result', 'end', 'close']);
      expect(currentMatches(t.players)).toEqual([null, null, null, null]);
      expect(MatchModel.fake.docs[0]).toMatchObject({ outcome: 'completed', winningTeam: 2, resultSource: 'forced' });
    });

    it('shows the forced winner, not the vote counts, in the match message and the DMs', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      await t.handler.forceResult(2);
      await advanceTime(1000);

      expect(resultField(t).value).toContain('Blue Wins!');
      expect(resultField(t).value).toContain('set by an administrator');
      expect(resultField(t).value).not.toContain('Final Votes');

      await advanceTime(CLOSE_DELAY);
      const title = (userId: string) => t.client.getUser(userId).sentMessages[0].edits[0].embeds[0].data.title;
      expect(title('p1')).toContain('Lost');
      expect(title('p4')).toContain('Won');
    });

    it('still shows the vote counts for a match decided by votes', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      await advanceTime(1000);

      expect(resultField(t).value).toBe('**Red Wins!**\n\nFinal Votes:\nRed: 2\nBlue: 0');
    });

    it('completes a match that is still waiting for ready-ups', async () => {
      const t = await setup(2);
      await t.click('ready', 'p1');

      await expect(t.handler.forceResult(1)).resolves.toBe(true);

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(MatchResultModel.fake.instances[0]).toMatchObject({ winningTeam: 1 });
      expect(MatchResultModel.fake.instances[0].startedAt).toBeDefined();
      expect(t.onMatchEnd).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        outcome: 'completed',
        reason: 'forced_result',
        winningTeam: 1,
        resultSource: 'forced',
        resultSaved: true,
      });

      // Neither the ready timeout nor a late Ready click touches the completed match.
      await t.click('ready', 'p2');
      await advanceTime(CLOSE_DELAY - 1);
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      await advanceTime(1 + READY_TIMEOUT + VOTE_TIMEOUT);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
    });

    it('stops the voting: later votes do not count and the vote timeout does not fire', async () => {
      const t = await setup(4);
      await t.readyAll();
      await t.handler.forceResult(1);

      await t.vote([
        ['p1', 'team2'],
        ['p2', 'team2'],
        ['p3', 'team2'],
      ]);

      expect(t.match.votes).toEqual({ team1: [], team2: [], cancel: [] });
      expect(t.match.winningTeam).toBe(1);
      expect(MatchResultModel.fake.instances).toHaveLength(1);
    });

    it('is refused once the match is decided or closed, and changes nothing then', async () => {
      const completed = await setup(2);
      await completed.readyAll();
      await completed.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      await expect(completed.handler.forceResult(2)).resolves.toBe(false);
      expect(completed.match).toMatchObject({ winningTeam: 1, resultSource: 'votes' });
      expect(MatchResultModel.fake.instances).toHaveLength(1);
      expect(completed.onMatchEnd).toHaveBeenCalledTimes(1);

      const cancelled = await setup(2);
      await advanceTime(READY_TIMEOUT);
      await expect(cancelled.handler.forceResult(1)).resolves.toBe(false);
      expect(cancelled.handler.getState()).toBe(MatchState.CANCELLED);

      await advanceTime(CLOSE_DELAY);
      await expect(cancelled.handler.forceResult(1)).resolves.toBe(false);
      expect(cancelled.handler.getState()).toBe(MatchState.CLOSED);
      expect(cancelled.match.outcome).toBe('cancelled');
      expect(cancelled.onMatchResult).not.toHaveBeenCalled();
    });

    it('decides once when called twice at the same moment', async () => {
      const t = await setup(2);
      await t.readyAll();

      const results = await Promise.all([t.handler.forceResult(1), t.handler.forceResult(2)]);

      expect(results).toEqual([true, false]);
      expect(t.match.winningTeam).toBe(1);
      expect(MatchResultModel.fake.instances).toHaveLength(1);
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
    });

    it('rejects a team that does not exist', async () => {
      const t = await setup(2);
      await t.readyAll();

      await expect(t.handler.forceResult(3 as any)).rejects.toThrow('winningTeam');

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
    });

    it('does not report a forced result that could not be saved either', async () => {
      const t = await setup(2);
      await t.readyAll();
      MatchResultModel.fake.save.mockRejectedValueOnce(new Error('database unavailable'));

      await expect(t.handler.forceResult(2)).resolves.toBe(true);

      expect(t.onMatchResult).not.toHaveBeenCalled();
      expect(t.onMatchEnd).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'completed', winningTeam: 2, resultSaved: false }),
      );
    });
  });

  // The end of a match is reported over several awaits (database, Discord, the queue's callbacks). Whoever asks for
  // the close in the meantime has to wait for that, or the queue sees the close before the result.
  describe('forceCancel while the end of the match is still being reported', () => {
    const resultsPost = (t: Awaited<ReturnType<typeof setup>>) => {
      expect(t.resultsChannel.sentMessages).toHaveLength(1);
      const embed = t.resultsChannel.sentMessages[0].payload.embeds[0].data;
      return { title: embed.title, result: embed.fields.find((field: any) => field.name === 'Result').value };
    };
    /** Starts forceCancel and records when its promise resolves. */
    const startForceCancel = (t: Awaited<ReturnType<typeof setup>>, reason?: string) => {
      const call = { resolved: false, closedWhenResolved: false, promise: Promise.resolve() };
      call.promise = t.handler.forceCancel(reason).then(() => {
        call.resolved = true;
        call.closedWhenResolved = t.onMatchClose.mock.calls.length === 1 && t.textChannel.deleted;
      });
      return call;
    };

    it('waits for the result to be saved and reported before it closes', async () => {
      const t = await setup(2);
      await t.readyAll();
      const save = createDeferred();
      const store = MatchResultModel.fake.save.getMockImplementation()!;
      MatchResultModel.fake.save.mockImplementationOnce(async (instance: any) => {
        await save.promise;
        return store(instance);
      });
      await t.vote([
        ['p1', 'team2'],
        ['p2', 'team2'],
      ]);
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(MatchResultModel.fake.docs).toHaveLength(0);

      const cancel = startForceCancel(t, 'shutdown');
      await flushPromises();

      // Nothing is closed, and nobody is released, while the result is not stored yet.
      expect(cancel.resolved).toBe(false);
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(t.onMatchClose).not.toHaveBeenCalled();
      expect(t.textChannel.delete).not.toHaveBeenCalled();
      expect(currentMatches(t.players)).toEqual([MATCH_ID, MATCH_ID]);

      save.resolve();
      await cancel.promise;

      expect(cancel.closedWhenResolved).toBe(true);
      expect(t.order).toEqual(['result', 'end', 'close']);
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(MatchResultModel.fake.instances).toHaveLength(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'completed', winningTeam: 2, resultSaved: true }),
      );
      expect(resultsPost(t)).toEqual({ title: 'Match Completed 🏆', result: 'Blue won' });
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(MatchModel.fake.docs[0]).toMatchObject({ state: MatchState.CLOSED, outcome: 'completed' });

      // The close delay was skipped, and its timer does not close a second time.
      await advanceTime(CLOSE_DELAY);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
    });

    it('waits for onMatchResult (the rating update) before it releases the players', async () => {
      const t = await setup(2);
      await t.readyAll();
      const ratings = createDeferred();
      t.onMatchResult.mockImplementationOnce(async () => {
        await ratings.promise;
        t.order.push('result');
      });
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);

      const cancel = startForceCancel(t);
      await flushPromises();

      expect(cancel.resolved).toBe(false);
      expect(t.order).toEqual([]);
      expect(t.onMatchClose).not.toHaveBeenCalled();
      expect(currentMatches(t.players)).toEqual([MATCH_ID, MATCH_ID]);
      expect(t.resultsChannel.sentMessages).toHaveLength(0);

      ratings.resolve();
      await cancel.promise;

      expect(cancel.closedWhenResolved).toBe(true);
      expect(t.order).toEqual(['result', 'end', 'close']);
      expect(resultsPost(t)).toEqual({ title: 'Match Completed 🏆', result: 'Red won' });
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(currentMatches(t.players)).toEqual([null, null]);
    });

    it('waits for a cancellation that is still being announced', async () => {
      const t = await setup(2);
      const announced = createDeferred<any>();
      t.textChannel.send.mockImplementationOnce(() => announced.promise);
      await advanceTime(READY_TIMEOUT);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(t.onMatchEnd).not.toHaveBeenCalled();

      const cancel = startForceCancel(t);
      await flushPromises();

      expect(cancel.resolved).toBe(false);
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(t.onMatchClose).not.toHaveBeenCalled();

      announced.resolve({});
      await cancel.promise;

      expect(cancel.closedWhenResolved).toBe(true);
      expect(t.order).toEqual(['end', 'close']);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'ready_timeout', notReadyPlayers: ['p1', 'p2'] }),
      );
      expect(t.resultsChannel.sentMessages).toHaveLength(0);
      expect(MatchResultModel.fake.instances).toHaveLength(0);
      expect(MatchModel.fake.docs[0]).toMatchObject({ state: MatchState.CLOSED, outcome: 'cancelled' });

      await advanceTime(CLOSE_DELAY);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
    });

    it('does not let a second forceCancel close the match before the first has reported it', async () => {
      const t = await setup(2);
      await t.readyAll();
      const announced = createDeferred<any>();
      t.textChannel.send.mockImplementationOnce(() => announced.promise);

      const first = startForceCancel(t, 'first');
      const second = startForceCancel(t, 'second');
      await flushPromises();

      expect(first.resolved).toBe(false);
      expect(second.resolved).toBe(false);
      expect(t.onMatchEnd).not.toHaveBeenCalled();
      expect(t.onMatchClose).not.toHaveBeenCalled();
      expect(currentMatches(t.players)).toEqual([MATCH_ID, MATCH_ID]);

      announced.resolve({});
      await Promise.all([first.promise, second.promise]);

      expect(first.closedWhenResolved).toBe(true);
      expect(second.closedWhenResolved).toBe(true);
      expect(t.order).toEqual(['end', 'close']);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: 'force_cancel', detail: 'first' }));
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
    });

    it('waits for a forced result that is still being reported', async () => {
      const t = await setup(2);
      const ratings = createDeferred();
      t.onMatchResult.mockImplementationOnce(async () => {
        await ratings.promise;
        t.order.push('result');
      });
      const forced = t.handler.forceResult(2, 'council');
      await flushPromises();

      const cancel = startForceCancel(t);
      await flushPromises();
      expect(cancel.resolved).toBe(false);
      expect(t.onMatchClose).not.toHaveBeenCalled();

      ratings.resolve();
      await cancel.promise;

      expect(await forced).toBe(true);
      expect(t.order).toEqual(['result', 'end', 'close']);
      expect(resultsPost(t)).toEqual({ title: 'Match Completed 🏆', result: 'Blue won' });
    });
  });

  describe('an onMatchResult that never settles', () => {
    const TIMEOUT = 30 * 1000;
    const timeoutLogs = () =>
      (console.error as jest.Mock).mock.calls.filter(([message]) => /onMatchResult .*did not settle/.test(message));

    const decideWithHangingCallback = async (handlerOptions?: Partial<MatchHandlerOptions>) => {
      const t = await setup(2, { handlerOptions });
      await t.readyAll();
      t.onMatchResult.mockImplementation(() => new Promise<void>(() => undefined));
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
      return t;
    };

    it('stops being waited for after 30 seconds: the match is reported and closed all the same', async () => {
      const t = await decideWithHangingCallback();

      await advanceTime(TIMEOUT - 1);
      expect(t.onMatchEnd).not.toHaveBeenCalled();
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(timeoutLogs()).toHaveLength(0);

      await advanceTime(1);
      expect(timeoutLogs()).toHaveLength(1);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'completed', winningTeam: 1, resultSaved: true }),
      );
      expect(t.resultsChannel.sentMessages).toHaveLength(1);
      expect(t.onMatchClose).not.toHaveBeenCalled();

      await advanceTime(CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(currentMatches(t.players)).toEqual([null, null]);
    });

    it('honours the configured timeout', async () => {
      const t = await decideWithHangingCallback({ onMatchResultTimeoutMs: 500 });

      await advanceTime(499);
      expect(t.onMatchEnd).not.toHaveBeenCalled();
      await advanceTime(1);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
    });

    it('alerts the administrators once when it gives up waiting, and not when the callback is in time', async () => {
      const alerted = jest.spyOn(adminAlerts, 'alert').mockImplementation(() => undefined);
      const t = await decideWithHangingCallback({ onMatchResultTimeoutMs: 500 });

      await advanceTime(499);
      expect(alerted).not.toHaveBeenCalled();
      await advanceTime(1 + CLOSE_DELAY);

      expect(alerted).toHaveBeenCalledTimes(1);
      expect(alerted.mock.calls[0][0]).toContain('did not finish within 0.5 seconds');
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
    });

    it('holds a forceCancel back only until the timeout', async () => {
      const t = await decideWithHangingCallback();
      let resolved = false;
      const cancel = t.handler.forceCancel('shutdown').then(() => {
        resolved = true;
      });

      await advanceTime(TIMEOUT - 1);
      expect(resolved).toBe(false);
      expect(t.onMatchClose).not.toHaveBeenCalled();

      await advanceTime(1);
      await cancel;
      expect(t.order).toEqual(['end', 'close']);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
    });

    it('does not complain about a callback that rejects after the timeout', async () => {
      const t = await setup(2);
      await t.readyAll();
      const ratings = createDeferred();
      t.onMatchResult.mockImplementation(() => ratings.promise);
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      await advanceTime(TIMEOUT + CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);

      ratings.reject(new Error('late failure'));
      await flushPromises(); // an unhandled rejection would fail the test here
    });

    it('leaves no timeout behind when the callback settles in time', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      await advanceTime(TIMEOUT + CLOSE_DELAY);

      expect(timeoutLogs()).toHaveLength(0);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
    });

    it('refuses a timeout that is not a positive number of milliseconds', () => {
      for (const onMatchResultTimeoutMs of [0, -1, NaN, Infinity]) {
        expect(
          () =>
            new MatchHandler({
              client: createFakeClient() as any,
              guild: createFakeGuild() as any,
              category: createFakeCategory() as any,
              match: createMatch(2),
              options: { onMatchResultTimeoutMs },
            }),
        ).toThrow(/onMatchResultTimeoutMs/);
      }
    });
  });

  // A click is answered (editReply) before its consequences are persisted. Whatever happens during that await - a
  // timer, a forced result - must find the match in the state the click has already put it in.
  describe('a click that is still being answered', () => {
    /** Clicks a button whose answer stays pending until `answered` is resolved. */
    const slowClick = async (t: Awaited<ReturnType<typeof setup>>, button: Button, userId: string) => {
      const answered = createDeferred<any>();
      const interaction = createFakeButtonInteraction(`${button}_${MATCH_ID}`, userId);
      interaction.editReply.mockImplementationOnce(() => answered.promise);
      t.client.emit('interactionCreate', interaction);
      await flushPromises();
      expect(interaction.editReply).toHaveBeenCalledTimes(1);
      return { interaction, answered };
    };

    it('starts the match when the ready timeout fires while the last Ready click is being answered', async () => {
      const t = await setup(2);
      await t.click('ready', 'p1');
      await advanceTime(READY_TIMEOUT - 1);
      const { answered } = await slowClick(t, 'ready', 'p2');

      await advanceTime(1);

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.onMatchEnd).not.toHaveBeenCalled();

      answered.resolve(undefined);
      await flushPromises();

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(persistedState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.startedAt).toBeInstanceOf(Date);
      expect(t.textChannel.sentMessages.some((m) => /Match started/.test(m.payload.content))).toBe(true);
      expect(t.onMatchEnd).not.toHaveBeenCalled();

      // It is an ordinary running match from here on: the vote timeout counts from the last Ready click, which
      // came 1 ms before the ready timeout.
      await advanceTime(VOTE_TIMEOUT - 2);
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      await advanceTime(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: 'vote_timeout' }));
    });

    it('cancels with the players who are really not ready when a Ready click that is not the last is being answered', async () => {
      const t = await setup(4);
      await t.click('ready', 'p1');
      await advanceTime(READY_TIMEOUT - 1);
      const { answered } = await slowClick(t, 'ready', 'p3');

      await advanceTime(1);

      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        outcome: 'cancelled',
        reason: 'ready_timeout',
        notReadyPlayers: ['p2', 'p4'],
      });

      answered.resolve(undefined);
      await flushPromises();
      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(persistedState()).toBe(MatchState.CANCELLED);
      expect(t.match.startedAt).toBeNull();

      await advanceTime(CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
    });

    it('starts the match even if the last Ready click cannot be answered', async () => {
      const t = await setup(2);
      await t.click('ready', 'p1');
      const interaction = createFakeButtonInteraction(`ready_${MATCH_ID}`, 'p2');
      failAlways(interaction.editReply, new Error('Unknown interaction'));
      t.client.emit('interactionCreate', interaction);
      await flushPromises();

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(persistedState()).toBe(MatchState.IN_PROGRESS);

      await advanceTime(READY_TIMEOUT + CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.onMatchEnd).not.toHaveBeenCalled();
    });

    it('persists a Ready click that is not the last even if it cannot be answered', async () => {
      const t = await setup(4);
      const interaction = createFakeButtonInteraction(`ready_${MATCH_ID}`, 'p2');
      failAlways(interaction.editReply, new Error('Unknown interaction'));
      t.client.emit('interactionCreate', interaction);
      await flushPromises();

      expect(t.handler.getState()).toBe(MatchState.READY_UP);
      expect(MatchModel.fake.docs[0].readyPlayers).toEqual(['p2']);
    });

    it('completes the match when the vote timeout fires while the deciding vote is being answered', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([['p1', 'team2']]);
      await advanceTime(VOTE_TIMEOUT - 1);
      const { answered } = await slowClick(t, 'vote_team2', 'p2');

      await advanceTime(1);

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(t.match.winningTeam).toBe(2);

      answered.resolve(undefined);
      await flushPromises();

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'completed', reason: 'votes', winningTeam: 2, resultSaved: true }),
      );
      expect(t.order).toEqual(['result', 'end']);
      await advanceTime(CLOSE_DELAY);
      expect(t.order).toEqual(['result', 'end', 'close']);
    });

    it('cancels the match when the vote timeout fires while a vote that decides nothing is being answered', async () => {
      const t = await setup(4);
      await t.readyAll();
      await advanceTime(VOTE_TIMEOUT - 1);
      const { answered } = await slowClick(t, 'vote_team1', 'p1');

      await advanceTime(1);
      answered.resolve(undefined);
      await flushPromises();

      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: 'vote_timeout' }));
      expect(MatchResultModel.fake.instances).toHaveLength(0);
    });

    it('keeps the voted result when forceCancel arrives while the deciding vote is being answered', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([['p1', 'team1']]);
      const { answered } = await slowClick(t, 'vote_team1', 'p2');

      await t.handler.forceCancel('shutdown');

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.order).toEqual(['result', 'end', 'close']);
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(MatchModel.fake.docs[0]).toMatchObject({ outcome: 'completed', winningTeam: 1 });
      expect(t.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'completed', reason: 'votes' }));
      answered.resolve(undefined);
      await flushPromises();
    });

    it('refuses forceResult once the deciding vote is cast, even while that vote is being answered', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([['p1', 'team1']]);
      const { answered } = await slowClick(t, 'vote_team1', 'p2');

      expect(await t.handler.forceResult(2, 'council')).toBe(false);
      answered.resolve(undefined);
      await flushPromises();

      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(MatchResultModel.fake.docs[0]).toMatchObject({ winningTeam: 1, resultSource: 'votes' });
      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
    });

    it('cancels by vote when the vote timeout fires while the deciding cancel vote is being answered', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([['p1', 'cancel']]);
      await advanceTime(VOTE_TIMEOUT - 1);
      const { answered } = await slowClick(t, 'vote_cancel', 'p2');

      await advanceTime(1);
      answered.resolve(undefined);
      await flushPromises();

      expect(t.onMatchEnd).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith({ matchId: MATCH_ID, outcome: 'cancelled', reason: 'cancel_vote' });
    });

    it('decides the match even if the deciding vote cannot be answered', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([['p1', 'team1']]);
      const interaction = createFakeButtonInteraction(`vote_team1_${MATCH_ID}`, 'p2');
      failAlways(interaction.editReply, new Error('Unknown interaction'));
      t.client.emit('interactionCreate', interaction);
      await flushPromises();

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(t.order).toEqual(['result', 'end']);
    });
  });

  // The tournament context itself (and the webhook payload) is covered in match_context.test.ts.
  describe('result source on the MatchResult', () => {
    it('is votes for a voted result of a queue match, which carries no tournament context', async () => {
      const t = await setup(2);
      await t.readyAll();
      await t.vote([
        ['p1', 'team2'],
        ['p2', 'team2'],
      ]);

      const stored = MatchResultModel.fake.docs[0];
      expect(stored).toMatchObject({ matchId: MATCH_ID, winningTeam: 2, resultSource: 'votes' });
      for (const field of ['tournamentId', 'encounterId', 'gameNumber', 'edits']) {
        expect(stored).not.toHaveProperty(field);
        expect(MatchModel.fake.docs[0]).not.toHaveProperty(field);
      }
    });

    it('is forced for a forced result', async () => {
      const t = await setup(2);
      await t.handler.forceResult(1);

      expect(MatchResultModel.fake.docs[0]).toMatchObject({ winningTeam: 1, resultSource: 'forced' });
    });
  });
});

describe('matchFoundContent', () => {
  // Discord ids are 17 to 19 digits; a mention of the longest is 22 characters.
  const ids = (count: number) => Array.from({ length: count }, (_, i) => String(1000000000000000000n + BigInt(i)));
  const mentions = (playerIds: string[]) => playerIds.map((id) => `<@${id}>`).join(' ');

  it('mentions every player of an ordinary match', () => {
    expect(matchFoundContent(['1', '2', '3', '4'])).toBe('Match found! <@1> <@2> <@3> <@4>');
    expect(matchFoundContent(['1'])).toBe('Match found! <@1>');
  });

  it('mentions everyone as long as the line fits into one message', () => {
    // 12 + 86 * 23 = 1990 characters
    const players = ids(86);

    const content = matchFoundContent(players);

    expect(content).toBe(`Match found! ${mentions(players)}`);
    expect(content).toHaveLength(1990);
  });

  it('uses the limit to the last character', () => {
    // 12 + 86 * 23 + 10 = 2000 characters
    const players = [...ids(86), '123456'];

    expect(matchFoundContent(players)).toBe(`Match found! ${mentions(players)}`);
    expect(matchFoundContent(players)).toHaveLength(2000);
  });

  it.each([87, 100, 200, 1000])(
    'stays within the limit for %i players and says how many are not mentioned',
    (count) => {
      const players = ids(count);

      const content = matchFoundContent(players);

      expect(content.length).toBeLessThanOrEqual(2000);
      const [, list, left] = content.match(/^Match found! ((?:<@\d+> ?)+) and (\d+) more players$/)!;
      const mentioned = list.split(' ');
      // Whole mentions, in order, and nobody is lost between the mentions and the count.
      expect(mentioned).toEqual(players.slice(0, mentioned.length).map((id) => `<@${id}>`));
      expect(mentioned.length + Number(left)).toBe(count);
      expect(mentioned.length).toBeGreaterThanOrEqual(85);
    },
  );

  it('says "1 more player" when a single player is left out', () => {
    const content = matchFoundContent(['1', '2', '9'.repeat(3000)]);

    expect(content).toBe('Match found! <@1> <@2> and 1 more player');
  });
});

describe('MatchHandler running a tournament game', () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  /** The embed of the match message as last posted or edited. */
  const matchEmbed = (t: Setup) => {
    const message = t.textChannel.sentMessages[0];
    const payload = message.edits.length > 0 ? message.edits[message.edits.length - 1] : message.payload;
    return payload.embeds[0].data;
  };
  const contents = (t: Setup): string[] => t.textChannel.sentMessages.map((message) => message.payload.content ?? '');

  describe("onVoteTimeout: 'wait'", () => {
    const start = async (onStalled: jest.Mock = jest.fn()) => {
      const t = await setup(4, { handlerOptions: { onVoteTimeout: 'wait' }, config: { onStalled } });
      await t.readyAll();
      return { ...t, onStalled };
    };

    it('keeps the match open without a result and reports it exactly once', async () => {
      const t = await start();
      await advanceTime(VOTE_TIMEOUT - 1);
      expect(t.onStalled).not.toHaveBeenCalled();

      await advanceTime(1);
      expect(t.onStalled).toHaveBeenCalledWith({ matchId: MATCH_ID, kind: 'vote_timeout' });
      expect(contents(t).some((content) => content.includes('has no result yet'))).toBe(true);

      await advanceTime(3 * VOTE_TIMEOUT);
      expect(t.onStalled).toHaveBeenCalledTimes(1);
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.onMatchEnd).not.toHaveBeenCalled();
      expect(t.textChannel.deleted).toBe(false);
    });

    it('still lets the players vote the result afterwards', async () => {
      const t = await start();
      await advanceTime(VOTE_TIMEOUT);

      await t.vote([
        ['p1', 'team2'],
        ['p2', 'team2'],
        ['p3', 'team2'],
      ]);

      expect(t.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: 'votes', winningTeam: 2 }));
      await advanceTime(CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
    });

    it('still lets somebody else force the result or cancel the match', async () => {
      const forced = await start();
      await advanceTime(VOTE_TIMEOUT);
      await expect(forced.handler.forceResult(1, 'council')).resolves.toBe(true);
      expect(forced.onMatchEnd).toHaveBeenCalledWith(
        expect.objectContaining({ winningTeam: 1, resultSource: 'forced' }),
      );

      const cancelled = await start();
      await advanceTime(VOTE_TIMEOUT);
      await cancelled.handler.forceCancel('council');
      expect(cancelled.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'cancelled' }));
      expect(cancelled.handler.getState()).toBe(MatchState.CLOSED);
    });

    it('does not report a match that got its result in time', async () => {
      const t = await start();
      await t.handler.forceResult(1);

      await advanceTime(VOTE_TIMEOUT);

      expect(t.onStalled).not.toHaveBeenCalled();
    });

    it.each([
      [
        'throws',
        () => {
          throw new Error('broken');
        },
      ],
      [
        'rejects',
        async () => {
          throw new Error('broken');
        },
      ],
      ['never settles', () => new Promise<void>(() => undefined)],
    ])('stays open and tells the players when the callback %s', async (_what, callback) => {
      const t = await start(jest.fn(callback));

      await advanceTime(VOTE_TIMEOUT);

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(contents(t).some((content) => content.includes('has no result yet'))).toBe(true);
    });
  });

  describe("onReadyTimeout: 'wait'", () => {
    const start = async () => {
      const onStalled = jest.fn();
      const t = await setup(4, { handlerOptions: { onReadyTimeout: 'wait' }, config: { onStalled } });
      return { ...t, onStalled };
    };

    it('stays in the ready-up and reports once who was not ready, in match order', async () => {
      const t = await start();
      await t.click('ready', 'p3');

      await advanceTime(READY_TIMEOUT);
      expect(t.onStalled).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        kind: 'ready_timeout',
        notReadyPlayers: ['p1', 'p2', 'p4'],
      });
      expect(contents(t).some((content) => content.includes('You can still ready up'))).toBe(true);

      await advanceTime(3 * READY_TIMEOUT);
      expect(t.onStalled).toHaveBeenCalledTimes(1);
      expect(t.handler.getState()).toBe(MatchState.READY_UP);
      expect(t.onMatchEnd).not.toHaveBeenCalled();
    });

    it('starts the match when the missing players ready up after all', async () => {
      const t = await start();
      await t.click('ready', 'p1');
      await advanceTime(READY_TIMEOUT);

      for (const id of ['p2', 'p3', 'p4']) await t.click('ready', id);

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(persistedState()).toBe(MatchState.IN_PROGRESS);
    });

    it('does not report a match that started in time', async () => {
      const t = await start();
      await t.readyAll();

      await advanceTime(READY_TIMEOUT);

      expect(t.onStalled).not.toHaveBeenCalled();
    });
  });

  it("does not call onStalled where a timeout cancels the match ('cancel', the default)", async () => {
    const onStalled = jest.fn();
    const t = await setup(2, { config: { onStalled } });

    await advanceTime(READY_TIMEOUT);

    expect(t.handler.getState()).toBe(MatchState.CANCELLED);
    expect(onStalled).not.toHaveBeenCalled();
  });

  describe('display', () => {
    const display = {
      title: 'Test Cup · Round 1 · Match 2',
      textChannelName: 'test-cup-r1-m2',
      voiceChannelNames: ['Test Cup R1 M2 Vex', 'Test Cup R1 M2 Moth'] as [string, string],
      teamNames: ['Vex', 'Moth'] as [string, string],
    };
    const teamFields = (embed: any): string[] =>
      embed.fields.map((field: any) => field.name).filter((name: string) => /^(Red|Blue)/.test(name));

    it('names the channels, the match and its teams', async () => {
      const t = await setup(2, { config: { display } });

      expect(t.guild.createdChannels.map((channel) => channel.name)).toEqual([
        'test-cup-r1-m2',
        'Test Cup R1 M2 Vex',
        'Test Cup R1 M2 Moth',
      ]);
      expect(matchEmbed(t).title).toBe('Test Cup · Round 1 · Match 2');
      expect(teamFields(matchEmbed(t))).toEqual(['Red · Vex', 'Blue · Moth']);
    });

    it('keeps the names while the match runs and in the announcement and the results channel', async () => {
      const t = await setup(2, { config: { display } });
      await t.readyAll();
      await advanceTime(1000);
      expect(teamFields(matchEmbed(t))).toEqual(['Red · Vex', 'Blue · Moth']);

      await t.vote([
        ['p1', 'team2'],
        ['p2', 'team2'],
      ]);
      expect(contents(t)).toContain('🏆 **Match completed!** Blue (Moth) wins!');

      await advanceTime(CLOSE_DELAY);
      const posted = t.resultsChannel.sentMessages[0].payload.embeds[0].data;
      expect(posted.description).toContain('Test Cup · Round 1 · Match 2');
      expect(teamFields(posted)).toEqual(['Red · Vex', 'Blue · Moth']);
    });

    it('is the match id and the plain colours without it', async () => {
      const t = await setup(2);

      expect(t.guild.createdChannels.map((channel) => channel.name)).toEqual([
        'match-match-00',
        'Match match-00 - Red',
        'Match match-00 - Blue',
      ]);
      expect(matchEmbed(t).title).toBe('Match match-00');
      expect(teamFields(matchEmbed(t))).toEqual(['Red', 'Blue']);
    });

    // BUG: matchNamesOf cuts to 100 code points, the handler then to 100 UTF-16 units (`slice(0, 100)`), which can
    // leave half of a surrogate pair at the end: not valid text for Discord.
    it('does not cut a voice channel name in the middle of a character', async () => {
      const long = `x${'𝓥'.repeat(80)}`;
      const t = await setup(2, { config: { display: { voiceChannelNames: [long, long] } } });

      expect(t.voiceChannel1.name).not.toMatch(/[\ud800-\udbff]$/);
    });
  });

  describe('extraAccess', () => {
    const COUNCIL = { id: 'council-role', type: 'role' as const };
    const HELPER = { id: 'helper', type: 'member' as const };
    const TEXT = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];
    const VOICE = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect];
    const channelsOf = (t: Setup) => [t.textChannel, t.voiceChannel1, t.voiceChannel2];
    const createdWith = (t: Setup): any[][] => channelsOf(t).map((channel) => channel.options.permissionOverwrites);
    const idsIn = (overwrites: any[]): string[] => overwrites.map((overwrite) => overwrite.id);

    /** A running match whose channels record permissionOverwrites.set (the shared fakes do not have it). */
    const withOverwrites = async (extraAccess: MatchHandlerConfig['extraAccess'] = []) => {
      const t = await setup(4, { config: { extraAccess } });
      const sets = channelsOf(t).map((channel) => {
        const set = jest.fn(async (_overwrites: any[]) => undefined);
        Object.assign(channel, { permissionOverwrites: { set } });
        return set;
      });
      return { ...t, sets };
    };

    it('opens the text channel and both voice channels to it when they are created', async () => {
      const t = await setup(4, { config: { extraAccess: [COUNCIL, HELPER] } });

      createdWith(t).forEach((overwrites, i) => {
        const allow = i === 0 ? TEXT : VOICE;
        expect(overwrites).toContainEqual({ id: 'council-role', type: OverwriteType.Role, allow });
        expect(overwrites).toContainEqual({ id: 'helper', type: OverwriteType.Member, allow });
      });
      expect(t.handler.getExtraAccess()).toEqual([COUNCIL, HELPER]);
    });

    it('ignores duplicates, the players, @everyone and the bot, whose access is settled', async () => {
      const t = await setup(4, {
        config: {
          extraAccess: [
            HELPER,
            HELPER,
            { id: 'p1', type: 'member' },
            { id: 'guild-1-everyone', type: 'role' },
            { id: 'bot-user', type: 'member' },
          ],
        },
      });

      expect(t.handler.getExtraAccess()).toEqual([HELPER]);
      for (const overwrites of createdWith(t)) {
        expect(new Set(idsIn(overwrites)).size).toBe(overwrites.length);
      }
      // A player of team 1 does not get into the channel of team 2 this way.
      expect(idsIn(createdWith(t)[2])).not.toContain('p1');
    });

    it('can be given while the match runs, on all three channels, and leaves the players their access', async () => {
      const t = await withOverwrites();

      await expect(t.handler.setExtraAccess([COUNCIL])).resolves.toBe(true);

      t.sets.forEach((set, i) => {
        expect(set).toHaveBeenCalledTimes(1);
        expect(set.mock.calls[0][0]).toEqual([
          ...createdWith(t)[i],
          { id: 'council-role', type: OverwriteType.Role, allow: i === 0 ? TEXT : VOICE },
        ]);
      });
    });

    it('does nothing when the list is the same, in whatever order', async () => {
      const t = await withOverwrites([COUNCIL, HELPER]);

      await expect(t.handler.setExtraAccess([HELPER, COUNCIL, HELPER])).resolves.toBe(false);

      for (const set of t.sets) expect(set).not.toHaveBeenCalled();
    });

    it('is taken from who is no longer listed', async () => {
      const t = await withOverwrites([COUNCIL, HELPER]);

      await expect(t.handler.setExtraAccess([HELPER])).resolves.toBe(true);

      for (const set of t.sets) {
        expect(idsIn(set.mock.calls[0][0])).toContain('helper');
        expect(idsIn(set.mock.calls[0][0])).not.toContain('council-role');
      }
      expect(t.handler.getExtraAccess()).toEqual([HELPER]);
    });

    it('still updates the other channels when one cannot be updated', async () => {
      const t = await withOverwrites();
      failOnce(t.sets[0], new Error('Missing Permissions'));

      await expect(t.handler.setExtraAccess([COUNCIL])).resolves.toBe(true);

      expect(t.sets[1]).toHaveBeenCalledTimes(1);
      expect(t.sets[2]).toHaveBeenCalledTimes(1);
    });

    it('keeps somebody out whom a role of the list would let in, but no player of the match', async () => {
      const t = await withOverwrites();

      await t.handler.setExtraAccess([
        COUNCIL,
        { id: 'out', type: 'member', denied: true },
        { id: 'p1', type: 'member', denied: true },
      ]);

      const deny = [PermissionFlagsBits.ViewChannel];
      t.sets.forEach((set, i) => {
        const overwrites = set.mock.calls[0][0];
        expect(overwrites).toContainEqual({
          id: 'out',
          type: OverwriteType.Member,
          deny: i === 0 ? deny : [...deny, PermissionFlagsBits.Connect],
        });
        expect(overwrites.filter(({ id, deny: denied }) => id === 'p1' && denied)).toEqual([]);
      });
      // Taken back: the list differs only in that.
      await expect(t.handler.setExtraAccess([COUNCIL])).resolves.toBe(true);
    });

    it('is left alone once the match is closed', async () => {
      const t = await withOverwrites();
      await t.handler.forceCancel('over');

      await expect(t.handler.setExtraAccess([COUNCIL])).resolves.toBe(false);

      for (const set of t.sets) expect(set).not.toHaveBeenCalled();
    });
  });

  describe('rated', () => {
    const storedResult = async (config: Partial<MatchHandlerConfig>) => {
      MatchResultModel.fake.reset();
      const t = await setup(2, { config });
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
      return { stored: MatchResultModel.fake.docs[0], reported: t.onMatchResult.mock.calls[0][0] };
    };

    it('false is stored on the result and reported with it', async () => {
      const { stored, reported } = await storedResult({ rated: false });

      expect(stored.rated).toBe(false);
      expect(reported.rated).toBe(false);
    });

    it('true, or left out, stores the result exactly as it always was: without the field', async () => {
      const absent = await storedResult({});
      const explicit = await storedResult({ rated: true });

      expect(absent.stored).not.toHaveProperty('rated');
      expect(JSON.stringify(explicit.stored)).toBe(JSON.stringify(absent.stored));
      // Apart from the flag, an unrated result is the same as well.
      const { rated, ...unrated } = (await storedResult({ rated: false })).stored;
      expect(rated).toBe(false);
      expect(unrated).toEqual(absent.stored);
    });
  });

  describe('stand-ins (the simulated players of a trial tournament)', () => {
    type StandInConfig = NonNullable<MatchHandlerConfig['standIns']>;
    const mate = { id: 'sim-1', team: 1, ready: true, votes: true } as const;
    const foes = [
      { id: 'sim-2', team: 2, ready: true, votes: true },
      { id: 'sim-3', team: 2, ready: true, votes: true },
    ] as const;
    /** p1 against nobody but stand-ins: what `createMatch(1)` puts into team 2 moves to team 1. */
    const alone = async (standIns: StandInConfig, options: Partial<MatchHandlerOptions> = {}) => {
      const t = await setup(1, { withAutojoin: false, handlerOptions: options, config: { standIns, rated: false } });
      return t;
    };
    const lastEmbed = (channel: { sentMessages: Array<{ payload: any; edits: any[] }> }): string => {
      const [message] = channel.sentMessages;
      const { embeds } = message.edits[message.edits.length - 1] ?? message.payload;
      return JSON.stringify(embeds.map((embed: any) => embed.toJSON?.() ?? embed));
    };

    it.each([
      ['a result', 'team1'],
      ['a cancel vote', 'cancel'],
    ] as const)('without any nothing is different, through a whole match with %s', async (_what, choice) => {
      const play = async (config: Partial<MatchHandlerConfig>) => {
        jest.setSystemTime(new Date('2026-01-10T12:00:00Z'));
        MatchModel.fake.reset();
        MatchResultModel.fake.reset();
        const t = await setup(4, { config });
        await t.readyAll();
        await advanceTime(1000);
        await t.vote([
          ['p1', choice],
          ['p2', choice],
          ['p3', choice],
        ]);
        await advanceTime(CLOSE_DELAY);
        const messages = (channel: any) => channel.sentMessages.map(({ payload, edits }: any) => [payload, edits]);
        return JSON.stringify([
          messages(t.textChannel),
          messages(t.resultsChannel),
          t.order,
          t.onMatchEnd.mock.calls,
          MatchModel.fake.docs,
          MatchResultModel.fake.docs,
        ]).replace(/"_id":"[^"]*"/g, '"_id":""');
      };
      const without = await play({});
      expect(without).toContain('<@p1>');
      expect(await play({ standIns: [] })).toBe(without);
    });

    it('are named, ready at once, and vote with the real player; nothing stored knows them', async () => {
      const t = await alone([mate, ...foes]);
      expect(lastEmbed(t.textChannel)).toContain('3/4');
      expect(lastEmbed(t.textChannel)).toContain('🤖 Sim 3');
      await t.readyAll();
      expect(t.match.state).toBe(MatchState.IN_PROGRESS);
      await t.vote([['p1', 'team2']]);

      expect(t.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'completed', winningTeam: 2 }));
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(JSON.stringify([MatchModel.fake.docs, MatchResultModel.fake.docs])).not.toContain('sim-');
      const asked = JSON.stringify(t.guild.channels.create.mock.calls, (_key, value) =>
        typeof value === 'bigint' ? String(value) : value,
      );
      expect(asked).toContain('"p1"');
      expect(asked).not.toContain('sim-');
      expect(lastEmbed(t.textChannel)).not.toContain('<@sim');
    });

    it('one that is not ready lets the match run into its timeout and is reported', async () => {
      const t = await alone([{ ...mate, ready: false }, ...foes]);
      await t.readyAll();
      expect(t.match.state).toBe(MatchState.READY_UP);
      await advanceTime(READY_TIMEOUT);
      expect(t.onMatchEnd).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'ready_timeout', notReadyPlayers: ['sim-1'] }),
      );
    });

    it('those who do not vote keep the majority away until they do', async () => {
      const t = await alone([mate, ...foes.map((foe) => ({ ...foe, votes: false }))]);
      await t.readyAll();
      await t.vote([['p1', 'team1']]);
      expect(t.match.state).toBe(MatchState.IN_PROGRESS);
      expect(t.handler.getStandIns().votes.team1).toEqual(['p1', 'sim-1']);
      await t.handler.setStandInVotes('sim-9', true);
      expect(t.match.state).toBe(MatchState.IN_PROGRESS);
      await t.handler.setStandInVotes('sim-2', true);
      expect(t.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ winningTeam: 1, resultSource: 'votes' }));
    });

    it('follow the first real vote where there are two real players: three of four decide', async () => {
      const t = await setup(2, {
        withAutojoin: false,
        config: {
          standIns: [mate, foes[0]],
          rated: false,
        },
      });
      await t.readyAll();
      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team2'],
      ]);
      // The first vote alone made three of four.
      expect(t.onMatchEnd).toHaveBeenCalledWith(expect.objectContaining({ winningTeam: 1 }));
      expect(t.handler.getStandIns().players).toEqual(['sim-1', 'sim-2']);
    });

    it('one who left casts no vote', async () => {
      const t = await alone([mate, ...foes]);
      await t.readyAll();
      expect(t.handler.retirePlayer('sim-2')).toBe(true);
      expect(t.handler.retirePlayer('sim-3')).toBe(true);
      expect(t.handler.retirePlayer('sim-4')).toBe(false);
      await t.vote([['p1', 'team1']]);
      expect(t.match.state).toBe(MatchState.IN_PROGRESS);
    });
  });
});
