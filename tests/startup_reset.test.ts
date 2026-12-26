/**
 * Characterisation tests for StartupResetService: what happens to matches left over from the previous run.
 * The Match model is an in-memory fake (`MatchModel.fake.docs` is "the database"); channels live in a fake guild.
 */
import { StartupResetService } from '../src/services/startup_reset';
import { Match } from '../src/models/Match';
import { PlayerService } from '../src/services/players';
import { MatchState } from '../src/types';
import { createFakeGuild, failOnce, FakeGuild, silenceConsole } from './helpers/discord_fakes';
import { asFakeModel } from './helpers/model_fakes';
import { createFakePlayerService, FakePlayerService } from './helpers/player_service_fake';

jest.mock('../src/models/Match', () => ({ Match: require('./helpers/model_fakes').createFakeModel() }));
jest.mock('../src/models/MatchResult', () => ({ MatchResult: require('./helpers/model_fakes').createFakeModel() }));
jest.mock('../src/services/players', () => ({ PlayerService: { getInstance: jest.fn() } }));
jest.mock('../src/config/environment', () => ({ config: { api: { resultsWebhookUrl: '' } } }));

const MatchModel = asFakeModel(Match);

const ACTIVE_STATES = [MatchState.INITIAL, MatchState.CREATED, MatchState.READY_UP, MatchState.IN_PROGRESS];
const FINISHED_STATES = [MatchState.COMPLETED, MatchState.CANCELLED, MatchState.CLOSED];

let guild: FakeGuild;
let playerService: FakePlayerService;

const channelIds = (matchId: string) => [`${matchId}-text`, `${matchId}-voice1`, `${matchId}-voice2`];

/** Stores a match in the given state whose three channels still exist in the guild. */
function seedMatchWithChannels(matchId: string, state: MatchState) {
  const [discordChannelId, discordVoiceChannel1Id, discordVoiceChannel2Id] = channelIds(matchId);
  MatchModel.fake.seed({ matchId, state, discordChannelId, discordVoiceChannel1Id, discordVoiceChannel2Id });
  return channelIds(matchId).map((id) => guild.addChannel(id));
}

const stateOf = (matchId: string) => MatchModel.fake.docs.find((doc) => doc.matchId === matchId)?.state;
const existingChannels = (matchId: string) => channelIds(matchId).filter((id) => guild.getChannel(id));

beforeEach(() => {
  silenceConsole();
  MatchModel.fake.reset();
  guild = createFakeGuild();
  playerService = createFakePlayerService();
  (PlayerService.getInstance as jest.Mock).mockReturnValue(playerService);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('StartupResetService', () => {
  describe('resetAllMatches', () => {
    it.each(ACTIVE_STATES)('cancels a match left in state %s and deletes its channels', async (state) => {
      const channels = seedMatchWithChannels('m1', state);

      await StartupResetService.resetAllMatches(guild as any);

      expect(stateOf('m1')).toBe(MatchState.CANCELLED);
      for (const channel of channels) {
        expect(channel.delete).toHaveBeenCalledTimes(1);
      }
      expect(existingChannels('m1')).toEqual([]);
    });

    it.each(FINISHED_STATES)('leaves the state of a %s match alone', async (state) => {
      MatchModel.fake.seed({ matchId: 'm1', state, discordChannelId: null });

      await StartupResetService.resetAllMatches(guild as any);

      expect(stateOf('m1')).toBe(state);
    });

    it('handles several leftover matches in one go and touches no other channel', async () => {
      seedMatchWithChannels('m1', MatchState.READY_UP);
      seedMatchWithChannels('m2', MatchState.IN_PROGRESS);
      MatchModel.fake.seed({ matchId: 'm3', state: MatchState.CLOSED, discordChannelId: null });
      const unrelated = guild.addChannel('general');

      await StartupResetService.resetAllMatches(guild as any);

      expect(stateOf('m1')).toBe(MatchState.CANCELLED);
      expect(stateOf('m2')).toBe(MatchState.CANCELLED);
      expect(stateOf('m3')).toBe(MatchState.CLOSED);
      expect(existingChannels('m1')).toEqual([]);
      expect(existingChannels('m2')).toEqual([]);
      expect(unrelated.delete).not.toHaveBeenCalled();
    });

    it('cancels a match that never got channels', async () => {
      MatchModel.fake.seed({
        matchId: 'm1',
        state: MatchState.INITIAL,
        discordChannelId: null,
        discordVoiceChannel1Id: null,
        discordVoiceChannel2Id: null,
      });

      await StartupResetService.resetAllMatches(guild as any);

      expect(stateOf('m1')).toBe(MatchState.CANCELLED);
      expect(guild.channels.fetch).not.toHaveBeenCalled();
    });

    it('carries on when a channel is already gone or cannot be deleted', async () => {
      MatchModel.fake.seed({
        matchId: 'm1',
        state: MatchState.READY_UP,
        discordChannelId: 'already-deleted',
        discordVoiceChannel1Id: 'm1-voice1',
        discordVoiceChannel2Id: 'm1-voice2',
      });
      const voice1 = guild.addChannel('m1-voice1');
      const voice2 = guild.addChannel('m1-voice2');
      failOnce(voice1.delete, new Error('Missing Permissions'));
      seedMatchWithChannels('m2', MatchState.IN_PROGRESS);

      await expect(StartupResetService.resetAllMatches(guild as any)).resolves.toBeUndefined();

      expect(voice2.delete).toHaveBeenCalledTimes(1);
      expect(existingChannels('m2')).toEqual([]);
      expect(stateOf('m1')).toBe(MatchState.CANCELLED);
      expect(stateOf('m2')).toBe(MatchState.CANCELLED);
    });

    it('does not reject when the database fails', async () => {
      MatchModel.find.mockRejectedValueOnce(new Error('database unavailable'));

      await expect(StartupResetService.resetAllMatches(guild as any)).resolves.toBeUndefined();
    });

    // BUG: only matches in an active state are looked at. A match that reached COMPLETED or CANCELLED but was not
    // closed before the bot stopped (the 10 second close delay, or a failed close) keeps its channels forever.
    it.failing.each([MatchState.COMPLETED, MatchState.CANCELLED])(
      'deletes the channels a %s match still has',
      async (state) => {
        const channels = seedMatchWithChannels('m1', state);

        await StartupResetService.resetAllMatches(guild as any);

        for (const channel of channels) {
          expect(channel.delete).toHaveBeenCalledTimes(1);
        }
        expect(existingChannels('m1')).toEqual([]);
        expect(stateOf('m1')).toBe(state);
      },
    );
  });

  describe('resetAllPlayers', () => {
    it('resets all players through the PlayerService', async () => {
      await StartupResetService.resetAllPlayers();

      expect(playerService.resetAllPlayers).toHaveBeenCalledTimes(1);
    });
  });

  describe('performStartupReset', () => {
    it('resets the players first, then cancels leftover matches and deletes their channels', async () => {
      seedMatchWithChannels('m1', MatchState.IN_PROGRESS);
      playerService.seed('p1', { currentMatch: 'm1', currentQueues: ['q1'] });
      const order: string[] = [];
      const resetPlayers = playerService.resetAllPlayers.getMockImplementation()!;
      playerService.resetAllPlayers.mockImplementation(async () => {
        order.push('players');
        return resetPlayers();
      });
      const findMatches = MatchModel.find.getMockImplementation()!;
      MatchModel.find.mockImplementation(async (query: any) => {
        order.push('matches');
        return findMatches(query);
      });

      await StartupResetService.performStartupReset(guild as any);

      expect(order).toEqual(['players', 'matches']);
      expect(playerService.get('p1')).toMatchObject({ currentMatch: null, currentQueues: [] });
      expect(stateOf('m1')).toBe(MatchState.CANCELLED);
      expect(existingChannels('m1')).toEqual([]);
    });
  });
});
