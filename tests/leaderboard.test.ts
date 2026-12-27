/**
 * Leaderboard: the embeds it builds from rating data and the button handlers, with RatingService stubbed.
 *
 * Not covered: reusing an existing channel or leaderboard message on startup (needs permission overwrites and
 * message authors/embeds that the Discord fakes do not model) and the rendered charts themselves.
 */
jest.mock('../src/models', () => ({}));
jest.mock('../src/services/rating_chart', () => ({ renderRatingHistoryChart: jest.fn() }));

import { ChannelType, MessageFlags } from 'discord.js';
import { Leaderboard } from '../src/services/leaderboard';
import { renderRatingHistoryChart } from '../src/services/rating_chart';
import {
  advanceTime,
  createFakeButtonInteraction,
  createFakeCategory,
  createFakeClient,
  createFakeGuild,
  FakeClient,
  FakeGuild,
  flushPromises,
  silenceConsole,
  useFakeTimersKeepingImmediate,
} from './helpers/discord_fakes';

const GAMEMODE = 'ctf';
const renderChart = renderRatingHistoryChart as jest.Mock;

type BoardEntry = {
  player: string;
  rating: { mu: number; sigma: number };
  ordinal: number;
  ordinalDiff: number;
  matches: number;
  wins: number;
};

function boardEntry(player: string, ordinalValue: number, matches: number = 10, wins: number = 5): BoardEntry {
  return { player, rating: { mu: 25, sigma: 5 }, ordinal: ordinalValue, ordinalDiff: 0.5, matches, wins };
}

/** The displayed rating: 1000 plus 20 per ordinal point, without decimals. */
const displayed = (ordinalValue: number) => (1000 + 20 * ordinalValue).toFixed(0);

const fieldsOf = (embed: any): Array<{ name: string; value: string; inline?: boolean }> => embed.toJSON().fields ?? [];
const linesOf = (embed: any, index: number): string[] => fieldsOf(embed)[index].value.split('\n');
const mentionsIn = (text: string): string[] => [...text.matchAll(/<@([^>]+)>/g)].map((match) => match[1]);

describe('Leaderboard', () => {
  let client: FakeClient;
  let guild: FakeGuild;
  let ratingService: {
    getLeaderboard: jest.Mock;
    getPlayerRatingHistory: jest.Mock;
    getPlayerRatingHistoryAscending: jest.Mock;
    getPlayerRating: jest.Mock;
    getTierlistEntries: jest.Mock;
  };
  let leaderboard: Leaderboard;

  beforeEach(() => {
    useFakeTimersKeepingImmediate();
    silenceConsole();
    client = createFakeClient();
    guild = createFakeGuild();
    ratingService = {
      getLeaderboard: jest.fn(async () => []),
      getPlayerRatingHistory: jest.fn(async () => []),
      getPlayerRatingHistoryAscending: jest.fn(async () => []),
      getPlayerRating: jest.fn(async () => ({ mu: 25, sigma: 25 / 3 })),
      getTierlistEntries: jest.fn(async () => []),
    };
    renderChart.mockReset();
    renderChart.mockResolvedValue(null);
    leaderboard = new Leaderboard(client as any, guild as any, ratingService as any, GAMEMODE, 'Capture the Flag');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const initialize = () => leaderboard.initialize(createFakeCategory('category-1') as any);
  const channel = () => guild.createdChannels[0];
  const boardMessage = () => channel().sentMessages[0];

  /** Deliver a button press and wait for the handler. */
  async function press(customId: string, userId: string = 'user-1') {
    const interaction = createFakeButtonInteraction(customId, userId);
    client.emit('interactionCreate', interaction);
    await flushPromises();
    return interaction;
  }

  describe('initialize', () => {
    test('creates the text channel "<gamemode>-leaderboard" in the category', async () => {
      await initialize();

      expect(guild.createdChannels).toHaveLength(1);
      expect(channel().options).toMatchObject({
        name: 'ctf-leaderboard',
        type: ChannelType.GuildText,
        parent: 'category-1',
      });
      expect(leaderboard.getLeaderboardChannelId()).toBe(channel().id);
    });

    test('has no channel before it is initialised', () => {
      expect(leaderboard.getLeaderboardChannelId()).toBeNull();
    });

    test('posts the top 30 with the three buttons of this gamemode', async () => {
      ratingService.getLeaderboard.mockResolvedValue([boardEntry('a', 10)]);

      await initialize();

      expect(ratingService.getLeaderboard).toHaveBeenCalledWith(30);
      expect(channel().sentMessages).toHaveLength(1);
      const { embeds, components } = boardMessage().payload;
      expect(embeds).toHaveLength(1);
      expect(components).toHaveLength(1);
      expect(components[0].toJSON().components.map((button: any) => button.custom_id)).toEqual([
        'show_rank_ctf',
        'show_history_ctf',
        'show_tierlist_ctf',
      ]);
    });

    test('rejects when the channel cannot be created', async () => {
      guild.channels.create.mockRejectedValueOnce(new Error('missing permissions'));

      await expect(initialize()).rejects.toThrow('missing permissions');
    });
  });

  describe('leaderboard embed', () => {
    const postedEmbed = async (entries: BoardEntry[]) => {
      ratingService.getLeaderboard.mockResolvedValue(entries);
      await initialize();
      return boardMessage().payload.embeds[0];
    };

    test('has no fields while nobody has played', async () => {
      const embed = await postedEmbed([]);

      expect(fieldsOf(embed)).toEqual([]);
      expect(embed.toJSON().description).toEqual(expect.any(String));
    });

    test('has three inline columns with one line per player, in leaderboard order', async () => {
      const entries = [boardEntry('a', 12.5), boardEntry('b', 3), boardEntry('c', 0), boardEntry('d', -4.2)];

      const embed = await postedEmbed(entries);

      expect(fieldsOf(embed)).toHaveLength(3);
      fieldsOf(embed).forEach((field) => {
        expect(field.inline).toBe(true);
        expect(field.value.split('\n')).toHaveLength(4);
      });
      expect(linesOf(embed, 1)).toEqual(['<@a>', '<@b>', '<@c>', '<@d>']);
    });

    test('shows the displayed rating (1000 + 20 per ordinal point) with win rate and match count', async () => {
      const embed = await postedEmbed([boardEntry('a', 12.5, 8, 6), boardEntry('b', -4.2, 3, 1)]);

      const [first, second] = linesOf(embed, 2);
      expect(first.startsWith(`${displayed(12.5)} `)).toBe(true);
      expect(first).toContain('75%');
      expect(first).toContain('8');
      expect(second.startsWith(`${displayed(-4.2)} `)).toBe(true);
      expect(second).toContain('33%');
    });

    test('gives the first three a medal and everybody else an English ordinal', async () => {
      const entries = Array.from({ length: 23 }, (_, i) => boardEntry(`p${i + 1}`, 30 - i));

      const ranks = linesOf(await postedEmbed(entries), 0);

      expect(ranks.slice(0, 3)).toEqual(['🥇', '🥈', '🥉']);
      expect(ranks.slice(3, 5)).toEqual(['4th', '5th']);
      expect(ranks.slice(10, 13)).toEqual(['11th', '12th', '13th']);
      expect(ranks.slice(20, 23)).toEqual(['21st', '22nd', '23rd']);
    });

    test('30 entries with long ids fit into the embed field limit', async () => {
      const entries = Array.from({ length: 30 }, (_, i) =>
        boardEntry(`1234567890123456${String(i).padStart(3, '0')}`, 30),
      );

      const embed = await postedEmbed(entries);

      fieldsOf(embed).forEach((field) => expect(field.value.length).toBeLessThanOrEqual(1024));
    });
  });

  describe('updateLeaderboard', () => {
    test('does nothing visible before initialisation', async () => {
      await expect(leaderboard.updateLeaderboard()).resolves.toBeUndefined();

      expect(guild.createdChannels).toEqual([]);
    });

    test('edits the posted message instead of sending a new one', async () => {
      await initialize();
      ratingService.getLeaderboard.mockResolvedValue([boardEntry('a', 10), boardEntry('b', 5)]);

      await leaderboard.updateLeaderboard();
      await advanceTime(1000);

      expect(channel().sentMessages).toHaveLength(1);
      expect(boardMessage().edits).toHaveLength(1);
      expect(linesOf(boardMessage().edits[0].embeds[0], 1)).toEqual(['<@a>', '<@b>']);
      expect(boardMessage().edits[0].components).toHaveLength(1);
    });

    test('several updates in quick succession result in one edit with the latest data', async () => {
      await initialize();

      for (const player of ['a', 'b', 'c']) {
        ratingService.getLeaderboard.mockResolvedValue([boardEntry(player, 10)]);
        await leaderboard.updateLeaderboard();
      }
      await advanceTime(1000);

      expect(boardMessage().edits).toHaveLength(1);
      expect(linesOf(boardMessage().edits[0].embeds[0], 1)).toEqual(['<@c>']);
    });

    test('does not throw when the rating data cannot be read', async () => {
      await initialize();
      ratingService.getLeaderboard.mockRejectedValue(new Error('database down'));

      await expect(leaderboard.updateLeaderboard()).resolves.toBeUndefined();
      await advanceTime(1000);

      expect(boardMessage().edits).toEqual([]);
    });
  });

  describe('getUserRank', () => {
    test('is the 1-based position in the leaderboard, with the entry', async () => {
      const entries = [boardEntry('a', 10), boardEntry('b', 5), boardEntry('c', 1)];
      ratingService.getLeaderboard.mockResolvedValue(entries);

      await expect(leaderboard.getUserRank('a')).resolves.toEqual({ rank: 1, entry: entries[0] });
      await expect(leaderboard.getUserRank('c')).resolves.toEqual({ rank: 3, entry: entries[2] });
    });

    test('is null for a player who is not on the leaderboard', async () => {
      ratingService.getLeaderboard.mockResolvedValue([boardEntry('a', 10)]);

      await expect(leaderboard.getUserRank('nobody')).resolves.toBeNull();
    });

    test('rejects when the leaderboard cannot be read: that is not "no matches"', async () => {
      ratingService.getLeaderboard.mockRejectedValue(new Error('database down'));

      await expect(leaderboard.getUserRank('a')).rejects.toThrow('database down');
    });
  });

  describe('createUserRankEmbed', () => {
    const rankFields = (rank: number, entry: BoardEntry) =>
      fieldsOf(leaderboard.createUserRankEmbed(entry.player, rank, entry)).map((field) => field.value);

    test('shows rank, displayed rating and matches with the win rate', () => {
      const [rank, ratingValue, matches] = rankFields(4, boardEntry('a', 7.25, 20, 13));

      expect(rank).toBe('4th');
      expect(ratingValue).toBe(displayed(7.25));
      expect(matches).toContain('20');
      expect(matches).toContain('65%');
    });

    test('mentions the player', () => {
      const embed = leaderboard.createUserRankEmbed('user-9', 1, boardEntry('user-9', 1));

      expect(mentionsIn(embed.toJSON().description!)).toEqual(['user-9']);
    });

    test.each([
      [1, '🥇'],
      [2, '🥈'],
      [3, '🥉'],
      [4, '4th'],
      [11, '11th'],
      [12, '12th'],
      [13, '13th'],
      [21, '21st'],
      [22, '22nd'],
      [23, '23rd'],
      [101, '101st'],
      [111, '111th'],
      [112, '112th'],
      [1000, '1000th'],
    ])('rank %i is shown as %s', (rank, expected) => {
      expect(rankFields(rank, boardEntry('a', 1))[0]).toBe(expected);
    });

    test('rounds the displayed rating to a whole number', () => {
      expect(rankFields(5, boardEntry('a', 0.26))[1]).toBe('1005');
      expect(rankFields(5, boardEntry('a', -0.26))[1]).toBe('995');
      expect(rankFields(5, boardEntry('a', 0))[1]).toBe('1000');
    });

    test('shows no win rate for an entry without matches', () => {
      expect(rankFields(5, boardEntry('a', 0, 0, 0))[2]).toBe('0');
    });
  });

  describe('createUserHistoryEmbed', () => {
    const history = [
      { date: new Date('2026-05-03T10:00:00.000Z'), ordinalDiff: 1.26 },
      { date: new Date('2026-05-02T10:00:00.000Z'), ordinalDiff: -0.74 },
      { date: new Date('2026-05-01T10:00:00.000Z'), ordinalDiff: 0 },
      { date: new Date('2026-04-30T10:00:00.000Z'), ordinalDiff: -0.001 },
    ];

    test('shows the current rating first', () => {
      const embed = leaderboard.createUserHistoryEmbed('a', history, { mu: 30, sigma: 5 });

      // ordinal = mu - 3 sigma = 15
      expect(fieldsOf(embed)[0].value).toBe(displayed(15));
    });

    test('lists one relative Discord timestamp per match, in the given order', () => {
      const embed = leaderboard.createUserHistoryEmbed('a', history, { mu: 30, sigma: 5 });

      expect(linesOf(embed, 1)).toEqual(history.map((row) => `<t:${row.date.getTime() / 1000}:R>`));
    });

    test('lists the signed, scaled change per match and never shows "-0"', () => {
      const embed = leaderboard.createUserHistoryEmbed('a', history, { mu: 30, sigma: 5 });

      expect(linesOf(embed, 2)).toEqual(['+25', '-15', '+0', '+0']);
    });

    test('accepts dates that were serialised to strings', () => {
      const embed = leaderboard.createUserHistoryEmbed('a', [{ date: '2026-05-03T10:00:00.000Z', ordinalDiff: 1 }], {
        mu: 25,
        sigma: 5,
      });

      expect(linesOf(embed, 1)).toEqual([`<t:${Date.parse('2026-05-03T10:00:00.000Z') / 1000}:R>`]);
    });
  });

  describe('buttons', () => {
    beforeEach(async () => {
      await initialize();
    });

    describe('show rank', () => {
      test('replies privately with the rank of the user who pressed', async () => {
        ratingService.getLeaderboard.mockResolvedValue([boardEntry('a', 10), boardEntry('user-1', 5, 4, 1)]);

        const interaction = await press('show_rank_ctf', 'user-1');

        expect(interaction.editReply).toHaveBeenCalledTimes(1);
        expect(interaction.reply).not.toHaveBeenCalled();
        const reply = interaction.editReply.mock.calls[0][0];
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(reply.embeds).toHaveLength(1);
        expect(fieldsOf(reply.embeds[0]).map((field) => field.value)).toEqual([
          '🥈',
          displayed(5),
          expect.stringContaining('25%'),
        ]);
      });

      test('looks the user up among everybody, not only the visible top 30 or the first 1000', async () => {
        await press('show_rank_ctf');

        expect(ratingService.getLeaderboard).toHaveBeenLastCalledWith(2 ** 31 - 1);
      });

      test('tells an unranked user so, privately and without an embed', async () => {
        ratingService.getLeaderboard.mockResolvedValue([boardEntry('a', 10)]);

        const interaction = await press('show_rank_ctf', 'user-1');

        const reply = interaction.editReply.mock.calls[0][0];
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(reply.embeds).toBeUndefined();
        expect(reply.content).toEqual(expect.any(String));
      });
    });

    describe('show history', () => {
      const rows = [
        { date: new Date('2026-05-03T10:00:00.000Z'), ordinalDiff: 1 },
        { date: new Date('2026-05-02T10:00:00.000Z'), ordinalDiff: -1 },
      ];

      test('asks for the last 10 matches of the user who pressed', async () => {
        await press('show_history_ctf', 'user-1');

        expect(ratingService.getPlayerRatingHistory).toHaveBeenCalledWith('user-1', 10);
      });

      test('tells a user without matches so, privately and without an embed', async () => {
        const interaction = await press('show_history_ctf');

        const reply = interaction.editReply.mock.calls[0][0];
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(reply.embeds).toBeUndefined();
        expect(ratingService.getPlayerRating).not.toHaveBeenCalled();
      });

      test('replies with the history embed alone when no chart can be rendered', async () => {
        ratingService.getPlayerRatingHistory.mockResolvedValue(rows);
        ratingService.getPlayerRating.mockResolvedValue({ mu: 30, sigma: 5 });

        const interaction = await press('show_history_ctf', 'user-1');

        const reply = interaction.editReply.mock.calls[0][0];
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(reply.embeds).toHaveLength(1);
        expect(reply.files).toEqual([]);
        expect(fieldsOf(reply.embeds[0])[0].value).toBe(displayed(15));
        expect(linesOf(reply.embeds[0], 2)).toEqual(['+20', '-20']);
      });

      test('still replies when rendering a chart throws', async () => {
        ratingService.getPlayerRatingHistory.mockResolvedValue(rows);
        renderChart.mockRejectedValue(new Error('canvas missing'));

        const interaction = await press('show_history_ctf');

        const reply = interaction.editReply.mock.calls[0][0];
        expect(reply.embeds).toHaveLength(1);
        expect(reply.files).toEqual([]);
      });

      test('attaches a last-week and an all-time chart built from the full history', async () => {
        const full = [...rows].reverse();
        ratingService.getPlayerRatingHistory.mockResolvedValue(rows);
        ratingService.getPlayerRatingHistoryAscending.mockResolvedValue(full);
        renderChart.mockResolvedValue(Buffer.from('png'));

        const interaction = await press('show_history_ctf', 'user-1');

        const reply = interaction.editReply.mock.calls[0][0];
        expect(reply.embeds).toHaveLength(2);
        expect(reply.files).toHaveLength(2);
        const fileNames = reply.files.map((file: any) => file.name);
        expect(new Set(fileNames).size).toBe(2);
        // every embed image points at one of the attached files
        const images = reply.embeds.map((embed: any) => embed.toJSON().image.url);
        expect(images.sort()).toEqual(fileNames.map((name: string) => `attachment://${name}`).sort());

        expect(ratingService.getPlayerRatingHistoryAscending).toHaveBeenCalledWith('user-1');
        expect(renderChart).toHaveBeenCalledTimes(2);
        const [weekCall, overallCall] = renderChart.mock.calls;
        expect(weekCall[0]).toBe(full);
        expect(overallCall[0]).toBe(full);
        const asOf: Date = weekCall[1];
        expect(weekCall[2].since.getTime()).toBe(asOf.getTime() - 7 * 24 * 60 * 60 * 1000);
        expect(overallCall[2].since).toBeUndefined();
      });
    });

    describe('show tierlist', () => {
      const tierEntry = (player: string, ordinalValue: number, sigma: number = 3) => ({
        player,
        ordinal: ordinalValue,
        sigma,
        matches: 10,
        wins: 5,
      });
      const tierFields = async () => {
        const interaction = await press('show_tierlist_ctf');
        const reply = interaction.editReply.mock.calls[0][0];
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(reply.embeds).toHaveLength(1);
        return fieldsOf(reply.embeds[0]);
      };

      test('has no tiers while nobody has played', async () => {
        expect(await tierFields()).toEqual([]);
      });

      test('cuts settled players into five tiers at 5/15/35/65/100 percent, best first', async () => {
        const players = Array.from({ length: 20 }, (_, i) => `p${String(i + 1).padStart(2, '0')}`);
        ratingService.getTierlistEntries.mockResolvedValue(players.map((player, i) => tierEntry(player, 40 - i)));

        const fields = await tierFields();

        expect(fields).toHaveLength(5);
        expect(fields.map((field) => mentionsIn(field.value))).toEqual([
          players.slice(0, 1),
          players.slice(1, 3),
          players.slice(3, 7),
          players.slice(7, 13),
          players.slice(13, 20),
        ]);
      });

      test('keeps players with an unsettled rating (sigma above 5) out of the tiers', async () => {
        ratingService.getTierlistEntries.mockResolvedValue([
          tierEntry('new-and-lucky', 50, 7),
          ...Array.from({ length: 20 }, (_, i) => tierEntry(`p${i}`, 40 - i, 5)),
          tierEntry('new-and-unlucky', -10, 5.01),
        ]);

        const fields = await tierFields();

        // five tiers plus a note about provisional players, who are counted but not named
        expect(fields).toHaveLength(6);
        const named = fields.flatMap((field) => mentionsIn(field.value));
        expect(named).toHaveLength(20);
        expect(named).not.toContain('new-and-lucky');
        expect(named).not.toContain('new-and-unlucky');
        expect(mentionsIn(fields[0].value)).toEqual(['p0']);
      });

      // Current rule: tiers are pure percentiles, so the top tiers stay empty in a small pool (the best of
      // fewer than 20 players is never in the first tier, a lone player lands in the last one).
      test('small pools leave the top tiers empty', async () => {
        ratingService.getTierlistEntries.mockResolvedValue([
          tierEntry('a', 30),
          tierEntry('b', 20),
          tierEntry('c', 10),
        ]);
        expect((await tierFields()).map((field) => mentionsIn(field.value))).toEqual([[], [], ['a'], [], ['b', 'c']]);

        ratingService.getTierlistEntries.mockResolvedValue([tierEntry('only', 30)]);
        expect((await tierFields()).map((field) => mentionsIn(field.value))).toEqual([[], [], [], [], ['only']]);
      });

      test('shows win rate and match count next to each player', async () => {
        ratingService.getTierlistEntries.mockResolvedValue([{ ...tierEntry('only', 30), matches: 8, wins: 6 }]);

        const line = (await tierFields())[4].value.split('\n')[0];

        expect(line).toContain('<@only>');
        expect(line).toContain('75%');
        expect(line).toContain('8');
      });

      test('truncates a crowded tier so that every field stays within the embed limit', async () => {
        const entries = Array.from({ length: 400 }, (_, i) =>
          tierEntry(`12345678901234567${String(i).padStart(3, '0')}`, 400 - i),
        );
        ratingService.getTierlistEntries.mockResolvedValue(entries);

        const fields = await tierFields();

        fields.forEach((field) => expect(field.value.length).toBeLessThanOrEqual(1024));
        const lastTier = mentionsIn(fields[4].value);
        expect(lastTier.length).toBeGreaterThan(0);
        expect(lastTier.length).toBeLessThan(140);
        // the players that are shown are the best of the tier, in order
        expect(lastTier).toEqual(entries.slice(260, 260 + lastTier.length).map((entry) => entry.player));
      });

      test('replies with an error text when the entries cannot be read', async () => {
        ratingService.getTierlistEntries.mockRejectedValue(new Error('database down'));

        const interaction = await press('show_tierlist_ctf');

        const reply = interaction.editReply.mock.calls[0][0];
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(reply.embeds).toBeUndefined();
        expect(reply.content).toEqual(expect.any(String));
      });
    });

    describe('routing', () => {
      test('ignores the buttons of another gamemode', async () => {
        const interaction = await press('show_rank_dm');

        expect(interaction.deferReply).not.toHaveBeenCalled();
        expect(interaction.editReply).not.toHaveBeenCalled();
      });

      test('ignores a gamemode whose id merely starts with this one', async () => {
        const interaction = await press('show_rank_ctf2');

        expect(interaction.deferReply).not.toHaveBeenCalled();
        expect(interaction.editReply).not.toHaveBeenCalled();
      });

      test('ignores interactions that are not buttons', async () => {
        const interaction = createFakeButtonInteraction('show_rank_ctf', 'user-1');
        interaction.isButton.mockReturnValue(false);

        client.emit('interactionCreate', interaction);
        await flushPromises();

        expect(interaction.deferReply).not.toHaveBeenCalled();
        expect(interaction.editReply).not.toHaveBeenCalled();
      });
    });
  });

  describe('cleanup', () => {
    test('removes the buttons from the message but keeps the leaderboard', async () => {
      ratingService.getLeaderboard.mockResolvedValue([boardEntry('a', 10)]);
      await initialize();

      await leaderboard.cleanup();

      expect(boardMessage().deleted).toBe(false);
      expect(boardMessage().edits).toHaveLength(1);
      expect(boardMessage().edits[0].components).toEqual([]);
      expect(linesOf(boardMessage().edits[0].embeds[0], 1)).toEqual(['<@a>']);
    });

    test('stops reacting to buttons', async () => {
      await initialize();

      await leaderboard.cleanup();
      const interaction = await press('show_rank_ctf');

      expect(interaction.deferReply).not.toHaveBeenCalled();
      expect(interaction.editReply).not.toHaveBeenCalled();
      expect(client.listenerCount('interactionCreate')).toBe(0);
    });

    test('leaves no pending edit behind', async () => {
      await initialize();
      await leaderboard.updateLeaderboard();

      await leaderboard.cleanup();
      await advanceTime(5000);

      expect(boardMessage().edits).toHaveLength(1);
      expect(boardMessage().edits[0].components).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    });

    test('still detaches the listener when the final edit fails', async () => {
      await initialize();
      ratingService.getLeaderboard.mockRejectedValue(new Error('database down'));

      await expect(leaderboard.cleanup()).resolves.toBeUndefined();

      expect(client.listenerCount('interactionCreate')).toBe(0);
    });

    test('is harmless on a leaderboard that was never initialised', async () => {
      await expect(leaderboard.cleanup()).resolves.toBeUndefined();
    });
  });
});
