/**
 * Characterisation tests for MatchHandler: they pin down what the match flow does today, driven only through the
 * public surface (constructor, initialize(), button interactions emitted on the client, forceCancel(), time).
 *
 * Known bugs are written as the DESIRED behaviour with `it.failing`; fixing one means dropping `.failing`.
 */
import { MatchHandler } from '../src/services/match_handler';
import { Match } from '../src/models/Match';
import { MatchResult } from '../src/models/MatchResult';
import { PlayerService } from '../src/services/players';
import { IMatch, MatchState } from '../src/types';
import {
  advanceTime,
  captureTimerRejections,
  createFakeButtonInteraction,
  createFakeCategory,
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
async function setup(playerCount: number = 4, options: { withAutojoin?: boolean } = {}) {
  const client = createFakeClient();
  const guild = createFakeGuild();
  const resultsChannel = createFakeChannel('results-channel');
  const match = createMatch(playerCount);
  match.players.forEach((id) => playerService.seed(id, { currentMatch: MATCH_ID }));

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

  const handler = new MatchHandler(
    client as any,
    guild as any,
    createFakeCategory() as any,
    match,
    options.withAutojoin === false ? undefined : onPlayersJoinQueue,
    onMatchClose,
    resultsChannel as any,
    onMatchResult,
  );
  await handler.initialize();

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
    onPlayersJoinQueue,
    onMatchClose,
    onMatchResult,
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

      const handler = new MatchHandler(client as any, createFakeGuild() as any, createFakeCategory() as any, match);
      await handler.initialize();

      expect(handler.getState()).toBe(MatchState.READY_UP);
      expect(client.getUser('p2').sentMessages).toHaveLength(1);
    });

    it('rejects and registers no interaction listener when the match channel cannot be created', async () => {
      const client = createFakeClient();
      const guild = createFakeGuild();
      const error = failOnce(guild.channels.create, new Error('Missing Permissions'));

      const handler = new MatchHandler(client as any, guild as any, createFakeCategory() as any, createMatch(2));

      await expect(handler.initialize()).rejects.toBe(error);
      expect(client.listenerCount('interactionCreate')).toBe(0);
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
      expect(t.resultsChannel.sentMessages).toHaveLength(1);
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
      expect(t.resultsChannel.sentMessages).toHaveLength(1);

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
      const client = createFakeClient();
      const guild = createFakeGuild();
      const onMatchClose = jest.fn();
      const onMatchResult = jest.fn(async () => undefined);
      const handler = new MatchHandler(
        client as any,
        guild as any,
        createFakeCategory() as any,
        createMatch(2),
        undefined,
        onMatchClose,
        null,
        onMatchResult,
      );
      await handler.initialize();
      const click = async (button: Button, userId: string) => {
        client.emit('interactionCreate', createFakeButtonInteraction(`${button}_${MATCH_ID}`, userId));
        await flushPromises();
      };

      await click('ready', 'p1');
      await click('ready', 'p2');
      expect(handler.getState()).toBe(MatchState.IN_PROGRESS);
      await click('vote_team2', 'p1');
      await click('vote_team2', 'p2');
      expect(handler.getState()).toBe(MatchState.COMPLETED);
      await advanceTime(CLOSE_DELAY);

      expect(handler.getState()).toBe(MatchState.CLOSED);
      expect(onMatchResult).toHaveBeenCalledTimes(1);
      expect(onMatchClose).toHaveBeenCalledTimes(1);
      expect(guild.createdChannels.every((channel) => channel.deleted)).toBe(true);
      expect(playerService.setPlayerMatch).not.toHaveBeenCalled();
      expect(playerService.get('p1')).toBeUndefined();
    });
  });

  describe('known bugs (desired behaviour, failing today)', () => {
    // BUG: a failed matchResult.save() is only logged; the queue is still handed the result (and updates ratings
    // from a match that was never stored).
    it.failing('does not report a result that could not be saved', async () => {
      const t = await setup(2);
      await t.readyAll();
      MatchResultModel.fake.save.mockRejectedValueOnce(new Error('database unavailable'));

      await t.vote([
        ['p1', 'team1'],
        ['p2', 'team1'],
      ]);

      expect(MatchResultModel.fake.docs).toHaveLength(0);
      expect(t.onMatchResult).not.toHaveBeenCalled();
    });
  });
});
