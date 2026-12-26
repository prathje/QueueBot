/**
 * The map-selection phase of MatchHandler (MatchState.MAP_SELECTION): how the rules of services/map_selection.ts are
 * wired to buttons, timers and the Match document. Driven like tests/match_handler.test.ts: through the constructor,
 * initialize(), button interactions emitted on the client, forceCancel(), forceResult() and time.
 *
 * The rules themselves (turn order, draws, trimming) are covered in tests/map_selection.test.ts.
 */
import { MatchEndEvent, MatchHandler, MatchHandlerOptionOverrides, UNDECIDED_MAP } from '../src/services/match_handler';
import { Match } from '../src/models/Match';
import { MatchResult } from '../src/models/MatchResult';
import { PlayerService } from '../src/services/players';
import { config } from '../src/config/environment';
import { IMatch, MatchState } from '../src/types';
import {
  advanceTime,
  createFakeButtonInteraction,
  createFakeCategory,
  createFakeChannel,
  createFakeClient,
  createFakeGuild,
  failAlways,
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
const TURN_TIMEOUT = 30 * 1000;
const VOTE_WINDOW = 45 * 1000;
/** The match message is edited through a MessageUpdater, at most once per 750 ms. */
const MESSAGE_UPDATE = 1000;

const MATCH_ID = 'match-0001-aaaa-bbbb';
const NOW = new Date('2026-01-10T12:00:00.000Z');
const POOL = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];

function createMatch(playerCount: number, overrides: Partial<IMatch> = {}): IMatch {
  const players = Array.from({ length: playerCount }, (_, i) => `p${i + 1}`);
  const half = Math.ceil(playerCount / 2);
  return {
    id: MATCH_ID,
    queueId: 'queue-1',
    gamemodeId: 'gamemode-1',
    players,
    teams: { team1: players.slice(0, half), team2: players.slice(half) },
    map: null,
    mapPool: [...POOL],
    state: MatchState.INITIAL,
    discordChannelId: null,
    discordVoiceChannel1Id: null,
    discordVoiceChannel2Id: null,
    readyPlayers: [],
    votes: { team1: [], team2: [], cancel: [] },
    createdAt: new Date(),
    startedAt: null,
    updatedAt: new Date(),
    ...overrides,
  };
}

let playerService: FakePlayerService;

interface SetupOptions {
  players?: number;
  match?: Partial<IMatch>;
  mapSelection?: MatchHandlerOptionOverrides['mapSelection'];
  options?: MatchHandlerOptionOverrides;
  /** False: stay in the ready-up. By default everyone readies up, which starts the map selection. */
  ready?: boolean;
}

/** A match of p1..pN (first half Red, second half Blue) in ban mode with Red banning first, unless told otherwise. */
async function setup(given: SetupOptions = {}) {
  const client = createFakeClient();
  const guild = createFakeGuild();
  const resultsChannel = createFakeChannel('results-channel');
  const match = createMatch(given.players ?? 4, given.match);
  match.players.forEach((id) => playerService.seed(id, { currentMatch: MATCH_ID }));

  const onMatchResult = jest.fn(async (_result: any) => {});
  const onMatchEnd = jest.fn((_event: MatchEndEvent): void => {});
  const onMatchClose = jest.fn((_matchId: string) => {});

  const handler = new MatchHandler({
    client: client as any,
    guild: guild as any,
    category: createFakeCategory() as any,
    match,
    resultsChannel: resultsChannel as any,
    onMatchResult,
    onMatchEnd,
    onMatchClose,
    options: {
      ...given.options,
      mapSelection: { mode: 'ban', firstBan: 'team1', ...given.mapSelection },
    },
  });
  await handler.initialize();
  const [textChannel] = guild.createdChannels;

  /** Emits a button click and waits until the handler has finished with it. */
  const clickId = async (customId: string, userId: string) => {
    const interaction = createFakeButtonInteraction(customId, userId);
    client.emit('interactionCreate', interaction);
    await flushPromises();
    return interaction;
  };
  const click = (button: string, userId: string) => clickId(`${button}_${MATCH_ID}`, userId);
  /** Clicks the button of a map, given by name (its position in the pool of the match) or by position. */
  const pick = (userId: string, map: string | number) => {
    const position = typeof map === 'number' ? map : (match.mapPool ?? []).indexOf(map);
    return clickId(`map_pick_${MATCH_ID}_${position}`, userId);
  };
  const readyAll = async () => {
    for (const id of match.players) await click('ready', id);
  };
  if (given.ready !== false) await readyAll();

  /** The match message as the players see it once pending edits are through. */
  const shown = async () => {
    await advanceTime(MESSAGE_UPDATE);
    const message = textChannel.sentMessages[0];
    const payload = message.edits.length > 0 ? message.edits[message.edits.length - 1] : message.payload;
    const embed = payload.embeds[0].data;
    const buttons: Array<{ id: string; label: string }> = payload.components.flatMap((row: any) =>
      row.components.map((button: any) => ({ id: button.data.custom_id, label: button.data.label })),
    );
    return {
      description: embed.description as string,
      fields: Object.fromEntries(embed.fields.map((field: any) => [field.name, field.value])) as Record<string, string>,
      labels: buttons.map((button) => button.label),
      ids: buttons.map((button) => button.id),
      rows: payload.components.map((row: any) => row.components.length) as number[],
    };
  };
  /** What was posted to the match channel after the match message. */
  const posts = () => textChannel.sentMessages.slice(1).map((message) => message.payload.content as string);

  return {
    client,
    handler,
    match,
    textChannel,
    resultsChannel,
    onMatchResult,
    onMatchEnd,
    onMatchClose,
    click,
    clickId,
    pick,
    readyAll,
    shown,
    posts,
  };
}

const reply = (interaction: { editReply: jest.Mock }) => interaction.editReply.mock.calls.map(([arg]) => arg.content);
const persisted = () => MatchModel.fake.docs.find((doc) => doc.matchId === MATCH_ID)!;
/** The states written to the database so far, without consecutive repeats. */
function persistedStates(): string[] {
  const states: string[] = MatchModel.updateOne.mock.calls.map(([, update]) => update.state);
  return states.filter((state, i) => i === 0 || state !== states[i - 1]);
}
const relative = (at: number) => `<t:${Math.ceil(at / 1000)}:R>`;

beforeEach(() => {
  useFakeTimersKeepingImmediate();
  jest.setSystemTime(NOW);
  silenceConsole();
  MatchModel.fake.reset();
  MatchResultModel.fake.reset();
  playerService = createFakePlayerService();
  (PlayerService.getInstance as jest.Mock).mockReturnValue(playerService);
  config.api.resultsWebhookUrl = '';
});

afterEach(() => {
  jest.clearAllTimers();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('MatchHandler map selection', () => {
  describe('whether there is a phase at all', () => {
    it('random mode (the default): no phase, and nothing about a map selection is stored', async () => {
      const t = await setup({ match: { map: 'ctf_test', mapPool: undefined }, mapSelection: { mode: 'random' } });

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(persistedStates()).toEqual(['created', 'ready_up', 'in_progress']);
      expect(t.match.map).toBe('ctf_test');
      expect(Object.keys(persisted())).not.toEqual(expect.arrayContaining(['mapPool']));
      expect(Object.keys(persisted())).not.toEqual(expect.arrayContaining(['mapSelection']));
      for (const [, update] of MatchModel.updateOne.mock.calls) {
        expect(Object.keys(update)).not.toEqual(expect.arrayContaining(['mapPool']));
        expect(Object.keys(update)).not.toEqual(expect.arrayContaining(['mapSelection']));
      }
      expect(t.posts()).toEqual(['🎮 **Match started!** Good luck and have fun!']);
    });

    it('a match that comes with its map keeps it, whatever the mode says', async () => {
      const t = await setup({ match: { map: 'ctf_test' }, mapSelection: { mode: 'ban' } });

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.map).toBe('ctf_test');
      expect(t.match.mapSelection).toBeUndefined();
      expect(persistedStates()).toEqual(['created', 'ready_up', 'in_progress']);
    });

    it('random mode picks the map from the pool itself when the match comes without one', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5);

      const t = await setup({ mapSelection: { mode: 'random' }, ready: false });

      expect(t.match.map).toBe('charlie');
      expect(persisted().map).toBe('charlie');
      expect(t.match.mapSelection).toBeUndefined();
    });

    it.each(['ban', 'vote'] as const)('%s mode with a pool of one map skips the phase', async (mode) => {
      const t = await setup({ match: { mapPool: ['only'] }, mapSelection: { mode } });

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.map).toBe('only');
      expect(t.match.mapSelection).toBeUndefined();
      expect(persistedStates()).toEqual(['created', 'ready_up', 'in_progress']);
    });

    it('a pool that only repeats one map is a pool of one map', async () => {
      const t = await setup({ match: { mapPool: ['only', 'only', ''] } });

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.map).toBe('only');
    });

    it('refuses a match that has neither a map nor a pool', () => {
      for (const mapPool of [undefined, []]) {
        expect(
          () =>
            new MatchHandler({
              client: createFakeClient() as any,
              guild: createFakeGuild() as any,
              category: createFakeCategory() as any,
              match: createMatch(4, { mapPool }),
            }),
        ).toThrow('has neither a map nor a map pool');
      }
    });

    it('rejects an invalid map selection configuration', () => {
      const create = (mapSelection: any) => () =>
        new MatchHandler({
          client: createFakeClient() as any,
          guild: createFakeGuild() as any,
          category: createFakeCategory() as any,
          match: createMatch(4),
          options: { mapSelection },
        });

      expect(create({ mode: 'pick' })).toThrow(/mapSelection\.mode/);
      expect(create({ turnTimeoutMs: 0 })).toThrow(/turnTimeoutMs/);
      expect(create({ poolSize: 21 })).toThrow(/poolSize/);
    });

    it('cuts a pool that is larger than poolSize down to it, at random', async () => {
      const maps = Array.from({ length: 12 }, (_, i) => `m${i}`);

      const t = await setup({ match: { mapPool: maps }, mapSelection: { poolSize: 4 }, ready: false });

      expect(t.match.mapPool).toHaveLength(4);
      expect(maps).toEqual(expect.arrayContaining(t.match.mapPool!));
      expect(persisted().mapPool).toEqual(t.match.mapPool);
    });

    it('never offers more than 20 maps: that is what fits on one message', async () => {
      const maps = Array.from({ length: 30 }, (_, i) => `m${i}`);

      const t = await setup({ match: { mapPool: maps }, mapSelection: { poolSize: 20 } });
      const message = await t.shown();

      expect(t.match.mapPool).toHaveLength(20);
      expect(message.rows).toEqual([5, 5, 5, 5, 1]);
    });
  });

  describe('before the phase (ready-up)', () => {
    it('stores the match without a map, with the pool and the mode', async () => {
      await setup({ ready: false });

      expect(persisted()).toMatchObject({
        state: 'ready_up',
        map: null,
        mapPool: POOL,
        mapSelection: { mode: 'ban', bans: [], votes: [] },
      });
    });

    it('tells the players how the map will be decided, in the match message and in the DM', async () => {
      const ban = await setup({ ready: false });
      const banMessage = await ban.shown();
      const banDm = ban.client.getUser('p1').sentMessages[0].payload.embeds[0].data.fields;

      expect(banMessage.description).toBe(
        'Map: *decided by map bans once everyone is ready*\nMap pool: alpha, bravo, charlie, delta, echo',
      );
      expect(banMessage.labels).toEqual(['Ready Up!', '🔄 Refresh']);
      expect(banDm.find((field: any) => field.name === 'Map').value).toBe('Decided by map bans');

      MatchModel.fake.reset();
      const vote = await setup({ mapSelection: { mode: 'vote' }, ready: false });
      const voteDm = vote.client.getUser('p1').sentMessages[0].payload.embeds[0].data.fields;

      expect((await vote.shown()).description).toBe(
        'Map: *decided by a vote once everyone is ready*\nMap pool: alpha, bravo, charlie, delta, echo',
      );
      expect(voteDm.find((field: any) => field.name === 'Map').value).toBe('Decided by a map vote');
    });

    it('a map button clicked before everyone is ready does nothing', async () => {
      const t = await setup({ ready: false });

      const early = await t.pick('p1', 'alpha');

      expect(reply(early)).toEqual(['The map is selected once everyone is ready!']);
      expect(t.handler.getState()).toBe(MatchState.READY_UP);
      expect(t.match.mapSelection).toEqual({ mode: 'ban', bans: [], votes: [] });
    });

    it('the ready timeout cancels the match as ever, and names who was not ready', async () => {
      const t = await setup({ ready: false });
      await t.click('ready', 'p1');

      await advanceTime(READY_TIMEOUT);

      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(t.onMatchEnd).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        outcome: 'cancelled',
        reason: 'ready_timeout',
        notReadyPlayers: ['p2', 'p3', 'p4'],
      });
      expect((await t.shown()).description).toBe('Map: *not decided*');
    });
  });

  describe('ban mode', () => {
    it('starts when the last player is ready: the match is not in progress and has no start time yet', async () => {
      const t = await setup({ ready: false });
      await t.click('ready', 'p1');
      await t.click('ready', 'p2');
      await t.click('ready', 'p3');
      expect(t.handler.getState()).toBe(MatchState.READY_UP);

      const last = await t.click('ready', 'p4');

      expect(reply(last)).toEqual(['You are ready!']);
      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
      expect(t.match.startedAt).toBeNull();
      expect(t.match.map).toBeNull();
      expect(persisted()).toMatchObject({
        state: 'map_selection',
        map: null,
        startedAt: null,
        mapSelection: { mode: 'ban', bans: [], votes: [], firstBanTeam: 1 },
      });
      expect(t.posts()).toEqual([
        '🗺️ **Everyone is ready - now the map!** The teams take turns banning a map with the buttons above until ' +
          'one is left. **Red** bans first. Every ban has 30 seconds.',
      ]);
    });

    it('shows whose turn it is, until when, and one button per map', async () => {
      const t = await setup();
      const deadline = Date.now() + TURN_TIMEOUT;

      const message = await t.shown();

      expect(message.description).toBe('Map: *being decided*\nMap pool: alpha, bravo, charlie, delta, echo');
      expect(message.fields['Map Ban']).toBe(
        `**Red** bans a map. Otherwise a random map is banned for them ${relative(deadline)}.`,
      );
      expect(message.fields.Red).toBe('<@p1>\n<@p2>');
      expect(message.fields.Blue).toBe('<@p3>\n<@p4>');
      expect(message.labels).toEqual(['Ban alpha', 'Ban bravo', 'Ban charlie', 'Ban delta', 'Ban echo', '🔄 Refresh']);
      expect(message.ids).toEqual([
        ...[0, 1, 2, 3, 4].map((position) => `map_pick_${MATCH_ID}_${position}`),
        `refresh_match_${MATCH_ID}`,
      ]);
      expect(message.rows).toEqual([5, 1]);
    });

    it('a ban removes the map, is recorded with who banned, and passes the turn', async () => {
      const t = await setup();

      const answer = await t.pick('p2', 'charlie');
      const deadline = Date.now() + TURN_TIMEOUT;

      expect(reply(answer)).toEqual(['You banned **charlie** for Red.']);
      expect(answer.deferReply).toHaveBeenCalledTimes(1);
      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
      expect(persisted().mapSelection).toEqual({
        mode: 'ban',
        bans: [{ map: 'charlie', team: 1, by: 'p2', at: NOW.toISOString(), auto: false }],
        votes: [],
        firstBanTeam: 1,
      });
      const message = await t.shown();
      expect(message.fields['Map Ban']).toBe(
        `**Blue** bans a map. Otherwise a random map is banned for them ${relative(deadline)}.\n\n` +
          '**Banned:**\n~~charlie~~ by Red (<@p2>)',
      );
      expect(message.labels).toEqual(['Ban alpha', 'Ban bravo', 'Ban delta', 'Ban echo', '🔄 Refresh']);
      // The buttons keep the position of their map in the pool.
      expect(message.ids.slice(0, 4)).toEqual([0, 1, 3, 4].map((position) => `map_pick_${MATCH_ID}_${position}`));
    });

    it('the teams alternate until one map is left; that map is played and the match starts', async () => {
      const t = await setup();

      await t.pick('p1', 'alpha');
      await t.pick('p3', 'echo');
      await t.pick('p2', 'bravo');
      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
      await advanceTime(5000);
      const last = await t.pick('p4', 'delta');

      expect(reply(last)).toEqual(['You banned **delta** for Blue.']);
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.map).toBe('charlie');
      expect(t.match.startedAt).toEqual(new Date(NOW.getTime() + 5000));
      expect(persisted()).toMatchObject({ state: 'in_progress', map: 'charlie' });
      expect(persisted().mapSelection.bans.map((ban: any) => [ban.map, ban.team, ban.by, ban.auto])).toEqual([
        ['alpha', 1, 'p1', false],
        ['echo', 2, 'p3', false],
        ['bravo', 1, 'p2', false],
        ['delta', 2, 'p4', false],
      ]);
      expect(persistedStates()).toEqual(['created', 'ready_up', 'map_selection', 'in_progress']);
      expect(t.posts().slice(1)).toEqual([
        '🗺️ **The map is charlie!**\nBanned: ~~alpha~~ (Red), ~~echo~~ (Blue), ~~bravo~~ (Red), ~~delta~~ (Blue)',
        '🎮 **Match started!** Good luck and have fun!',
      ]);

      const message = await t.shown();
      expect(message.description).toBe(
        'Map: **charlie**\nBanned: ~~alpha~~ (Red), ~~echo~~ (Blue), ~~bravo~~ (Red), ~~delta~~ (Blue)',
      );
      expect(message.labels).toEqual(['Red Wins', 'Blue Wins', 'Cancel Match', '🔄 Refresh']);
    });

    it.each([
      ['team1', undefined, 'Red'],
      ['team2', undefined, 'Blue'],
      ['lowerRated', 2, 'Blue'],
      ['lowerRated', 1, 'Red'],
    ] as const)('firstBan %s (lower rated team: %s) lets %s ban first', async (firstBan, lowerRatedTeam, team) => {
      // A random pick would be Red.
      jest.spyOn(Math, 'random').mockReturnValue(0);

      const t = await setup({ mapSelection: { firstBan, lowerRatedTeam } });

      expect((await t.shown()).fields['Map Ban']).toContain(`**${team}** bans a map.`);
      expect(t.match.mapSelection?.firstBanTeam).toBe(team === 'Red' ? 1 : 2);
    });

    it.each([
      ['random', undefined],
      ['random', 1],
      ['lowerRated', undefined],
      ['lowerRated', null],
    ] as const)('firstBan %s (lower rated team: %s) draws the first team at random', async (firstBan, hint) => {
      jest.spyOn(Math, 'random').mockReturnValue(0.9);

      const t = await setup({ mapSelection: { firstBan, lowerRatedTeam: hint } });

      expect(t.match.mapSelection?.firstBanTeam).toBe(2);
    });

    it('with an even number of maps the first team bans once more', async () => {
      const t = await setup({ match: { mapPool: POOL.slice(0, 4) } });

      await t.pick('p1', 'alpha');
      await t.pick('p3', 'bravo');
      await t.pick('p1', 'charlie');

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.map).toBe('delta');
    });

    it('refuses a ban by the team whose turn it is not', async () => {
      const t = await setup();

      const answer = await t.pick('p3', 'alpha');

      expect(reply(answer)).toEqual(["It is Red's turn to ban a map!"]);
      expect(t.match.mapSelection?.bans).toEqual([]);
    });

    it('refuses a second ban by the team that has just banned', async () => {
      const t = await setup();
      await t.pick('p1', 'alpha');

      const again = await t.pick('p2', 'bravo');

      expect(reply(again)).toEqual(["It is Blue's turn to ban a map!"]);
      expect(t.match.mapSelection?.bans.map((ban) => ban.map)).toEqual(['alpha']);
    });

    it('refuses someone who is not in the match', async () => {
      const t = await setup();

      const answer = await t.pick('intruder', 'alpha');

      expect(reply(answer)).toEqual(['You are not in this match!']);
      expect(t.match.mapSelection?.bans).toEqual([]);
    });

    it('refuses a map that is already banned (a stale button)', async () => {
      const t = await setup();
      await t.pick('p1', 'alpha');

      const stale = await t.pick('p3', 'alpha');

      expect(reply(stale)).toEqual(['**alpha** is already banned!']);
      expect(t.match.mapSelection?.bans.map((ban) => ban.map)).toEqual(['alpha']);
      // It is still Blue's turn.
      expect(reply(await t.pick('p3', 'bravo'))).toEqual(['You banned **bravo** for Blue.']);
    });

    it('refuses a position that is not in the pool', async () => {
      const t = await setup();

      const answer = await t.pick('p1', 7);

      expect(reply(answer)).toEqual(['That map is not in the pool of this match!']);
      expect(t.match.mapSelection?.bans).toEqual([]);
    });

    it.each([
      `map_pick_${MATCH_ID}_`,
      `map_pick_${MATCH_ID}_-1`,
      `map_pick_${MATCH_ID}_1.5`,
      `map_pick_${MATCH_ID}_alpha`,
      `map_pick_${MATCH_ID}_100`,
      `map_pick_${MATCH_ID}_0_0`,
      `map_pick_${MATCH_ID}`,
      'map_pick_match-0002-cccc-dddd_0',
      `map_pick_${MATCH_ID}x_0`,
    ])('ignores the malformed or foreign button id %s without an answer', async (customId) => {
      const t = await setup();

      const interaction = await t.clickId(customId, 'p1');

      expect(interaction.deferReply).not.toHaveBeenCalled();
      expect(interaction.editReply).not.toHaveBeenCalled();
      expect(t.match.mapSelection?.bans).toEqual([]);
    });

    it('two team-mates banning different maps at the same moment: one ban, the turn passes once', async () => {
      const t = await setup();
      const first = createFakeButtonInteraction(`map_pick_${MATCH_ID}_0`, 'p1');
      const second = createFakeButtonInteraction(`map_pick_${MATCH_ID}_1`, 'p2');

      t.client.emit('interactionCreate', first);
      t.client.emit('interactionCreate', second);
      await flushPromises();

      expect(reply(first)).toEqual(['You banned **alpha** for Red.']);
      expect(reply(second)).toEqual(["It is Blue's turn to ban a map!"]);
      expect(t.match.mapSelection?.bans.map((ban) => [ban.map, ban.by])).toEqual([['alpha', 'p1']]);
    });

    it('a double click bans once', async () => {
      const t = await setup();
      const clicks = [0, 1, 2].map(() => createFakeButtonInteraction(`map_pick_${MATCH_ID}_0`, 'p1'));

      for (const interaction of clicks) t.client.emit('interactionCreate', interaction);
      await flushPromises();

      expect(clicks.map(reply)).toEqual([
        ['You banned **alpha** for Red.'],
        ["It is Blue's turn to ban a map!"],
        ["It is Blue's turn to ban a map!"],
      ]);
      expect(t.match.mapSelection?.bans).toHaveLength(1);
    });

    it('a ban counts even if the click cannot be answered', async () => {
      const t = await setup();
      const interaction = createFakeButtonInteraction(`map_pick_${MATCH_ID}_0`, 'p1');
      failAlways(interaction.editReply);

      t.client.emit('interactionCreate', interaction);
      await flushPromises();

      expect(t.match.mapSelection?.bans.map((ban) => ban.map)).toEqual(['alpha']);
      expect(persisted().mapSelection.bans).toHaveLength(1);
    });

    describe('timeouts', () => {
      it('a turn that runs out bans a random remaining map for that team and passes the turn', async () => {
        const t = await setup();
        jest.spyOn(Math, 'random').mockReturnValue(0.5);

        await advanceTime(TURN_TIMEOUT - 1);
        expect(t.match.mapSelection?.bans).toEqual([]);
        await advanceTime(1);

        expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
        expect(persisted().mapSelection.bans).toEqual([
          {
            map: 'charlie',
            team: 1,
            by: null,
            at: new Date(NOW.getTime() + TURN_TIMEOUT).toISOString(),
            auto: true,
          },
        ]);
        const message = await t.shown();
        expect(message.fields['Map Ban']).toContain('**Blue** bans a map.');
        expect(message.fields['Map Ban']).toContain('~~charlie~~ by Red (timed out)');
        expect(message.labels).toEqual(['Ban alpha', 'Ban bravo', 'Ban delta', 'Ban echo', '🔄 Refresh']);
      });

      it('every turn gets the full time: a ban restarts the clock', async () => {
        const t = await setup();
        await advanceTime(TURN_TIMEOUT - 1000);
        await t.pick('p1', 'alpha');

        await advanceTime(TURN_TIMEOUT - 1);
        expect(t.match.mapSelection?.bans).toHaveLength(1);
        await advanceTime(1);

        expect(t.match.mapSelection?.bans.map((ban) => [ban.team, ban.auto])).toEqual([
          [1, false],
          [2, true],
        ]);
      });

      it('uses the configured turn timeout', async () => {
        const t = await setup({ mapSelection: { turnTimeoutMs: 5000 } });

        await advanceTime(4999);
        expect(t.match.mapSelection?.bans).toEqual([]);
        await advanceTime(1);

        expect(t.match.mapSelection?.bans).toHaveLength(1);
        expect(t.posts()[0]).toContain('Every ban has 5 seconds.');
      });

      it('when nobody ever bans, the match still starts after (maps - 1) turns', async () => {
        const t = await setup();

        await advanceTime(4 * TURN_TIMEOUT - 1);
        expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
        await advanceTime(1);

        expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
        expect(POOL).toContain(t.match.map);
        expect(t.match.mapSelection?.bans.map((ban) => [ban.team, ban.by, ban.auto])).toEqual([
          [1, null, true],
          [2, null, true],
          [1, null, true],
          [2, null, true],
        ]);
        expect(t.match.startedAt).toEqual(new Date(NOW.getTime() + 4 * TURN_TIMEOUT));
        expect(t.posts().slice(-2)).toEqual([
          expect.stringMatching(/^🗺️ \*\*The map is \w+!\*\*\nBanned: .*\(Red, timed out\)/),
          '🎮 **Match started!** Good luck and have fun!',
        ]);
      });

      it('a timeout whose database write and message update fail does not throw, and the phase goes on', async () => {
        const t = await setup();
        MatchModel.updateOne.mockRejectedValue(new Error('database down'));
        failAlways(t.textChannel.send);

        await advanceTime(4 * TURN_TIMEOUT);

        // flushPromises (in advanceTime) would have failed this test on an unhandled rejection.
        expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
        expect(t.match.mapSelection?.bans).toHaveLength(4);
      });

      it('the timer of a turn that was played does not fire for the next turn', async () => {
        const t = await setup({ match: { mapPool: POOL.slice(0, 3) } });
        await advanceTime(TURN_TIMEOUT - 1);
        await t.pick('p1', 'alpha');
        await t.pick('p3', 'bravo');

        expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
        await advanceTime(10 * TURN_TIMEOUT);

        expect(t.match.mapSelection?.bans).toHaveLength(2);
        expect(t.match.map).toBe('charlie');
        expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      });
    });

    describe('a team without players', () => {
      it('cannot ban: its turns are played for it on the spot, so a one-player match is not held up', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0);
        const t = await setup({
          players: 1,
          match: { mapPool: POOL.slice(0, 3) },
          mapSelection: { firstBan: 'team2' },
        });

        // Blue (empty) loses alpha at once; it is Red's turn.
        expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
        expect(t.match.mapSelection?.bans.map((ban) => [ban.map, ban.team, ban.auto])).toEqual([['alpha', 2, true]]);

        await t.pick('p1', 'bravo');

        expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
        expect(t.match.map).toBe('charlie');
      });

      it('a selection that the empty team alone decides ends in the moment everyone is ready', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0);
        const t = await setup({
          players: 1,
          match: { mapPool: POOL.slice(0, 2) },
          mapSelection: { firstBan: 'team2' },
        });

        expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
        expect(t.match.map).toBe('bravo');
        expect(t.posts()).toEqual([
          '🗺️ **The map is bravo!**\nBanned: ~~alpha~~ (Blue, timed out)',
          '🎮 **Match started!** Good luck and have fun!',
        ]);
        expect(persistedStates()).toEqual(['created', 'ready_up', 'in_progress']);
      });
    });
  });

  describe('vote mode', () => {
    const voteSetup = (given: SetupOptions = {}) =>
      setup({ ...given, mapSelection: { mode: 'vote', ...given.mapSelection } });

    it('starts when the last player is ready and shows the window and one button per map', async () => {
      const t = await voteSetup();
      const deadline = Date.now() + VOTE_WINDOW;

      const message = await t.shown();

      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
      expect(persisted()).toMatchObject({
        state: 'map_selection',
        map: null,
        mapPool: POOL,
        mapSelection: { mode: 'vote', bans: [], votes: [] },
      });
      expect(message.fields['Map Vote']).toBe(
        `Vote for the map you want to play. The vote closes ${relative(deadline)}.\n\n` +
          '0/4 voted\nalpha: 0\nbravo: 0\ncharlie: 0\ndelta: 0\necho: 0',
      );
      expect(message.labels).toEqual([...POOL, '🔄 Refresh']);
      expect(t.posts()).toEqual([
        '🗺️ **Everyone is ready - now the map!** Vote for the map you want to play with the buttons above. ' +
          'The vote closes after 45 seconds, or as soon as everyone has voted.',
      ]);
    });

    it('records a vote per player; a player can change it until the vote closes', async () => {
      const t = await voteSetup();

      const first = await t.pick('p1', 'alpha');
      const same = await t.pick('p1', 'alpha');
      const changed = await t.pick('p1', 'delta');
      await t.pick('p3', 'delta');

      expect(reply(first)).toEqual(['You voted for **alpha**. You can change your vote until the vote closes.']);
      expect(reply(same)).toEqual(['You already voted for **alpha**.']);
      expect(reply(changed)).toEqual(['You changed your vote to **delta**.']);
      expect(persisted().mapSelection.votes).toEqual([
        { player: 'p1', map: 'delta' },
        { player: 'p3', map: 'delta' },
      ]);
      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
      expect((await t.shown()).fields['Map Vote']).toContain(
        '2/4 voted\nalpha: 0\nbravo: 0\ncharlie: 0\ndelta: 2\necho: 0',
      );
    });

    it('closes as soon as everyone has voted and draws the map in proportion to the votes', async () => {
      const t = await voteSetup();
      await t.pick('p1', 'alpha');
      await t.pick('p2', 'echo');
      await t.pick('p3', 'echo');
      // Four lots: alpha, echo, echo, bravo. 0.8 is the last one.
      jest.spyOn(Math, 'random').mockReturnValue(0.8);
      await advanceTime(2000);

      await t.pick('p4', 'bravo');

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.map).toBe('echo');
      expect(t.match.startedAt).toEqual(new Date(NOW.getTime() + 2000));
      expect(persisted()).toMatchObject({ state: 'in_progress', map: 'echo' });
      expect(t.posts().slice(1)).toEqual([
        '🗺️ **The map is echo!**\nMap votes: alpha 1, bravo 1, echo 2',
        '🎮 **Match started!** Good luck and have fun!',
      ]);
      expect((await t.shown()).description).toBe('Map: **echo**\nMap votes: alpha 1, bravo 1, echo 2');
    });

    it('a map with one of four votes can win the weighted draw', async () => {
      const t = await voteSetup();
      jest.spyOn(Math, 'random').mockReturnValue(0);
      await t.pick('p1', 'alpha');
      await t.pick('p2', 'echo');
      await t.pick('p3', 'echo');
      await t.pick('p4', 'echo');

      expect(t.match.map).toBe('alpha');
    });

    it('plurality: the map with the most votes wins, whatever the draw', async () => {
      const t = await voteSetup({ mapSelection: { voteResolution: 'plurality' } });
      jest.spyOn(Math, 'random').mockReturnValue(0);
      await t.pick('p1', 'alpha');
      await t.pick('p2', 'echo');
      await t.pick('p3', 'echo');
      await t.pick('p4', 'echo');

      expect(t.match.map).toBe('echo');
    });

    it('plurality: a tie is broken at random among the tied maps', async () => {
      const t = await voteSetup({ mapSelection: { voteResolution: 'plurality' } });
      jest.spyOn(Math, 'random').mockReturnValue(0.99);
      await t.pick('p1', 'alpha');
      await t.pick('p2', 'alpha');
      await t.pick('p3', 'delta');
      await t.pick('p4', 'delta');

      expect(t.match.map).toBe('delta');
    });

    it('closes when the window runs out, with the votes there are', async () => {
      const t = await voteSetup();
      await t.pick('p1', 'bravo');

      await advanceTime(VOTE_WINDOW - 1);
      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
      await advanceTime(1);

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.map).toBe('bravo');
      expect(t.match.startedAt).toEqual(new Date(NOW.getTime() + VOTE_WINDOW));
    });

    it('without any vote the map is drawn uniformly from the pool', async () => {
      const t = await voteSetup();
      jest.spyOn(Math, 'random').mockReturnValue(0.5);

      await advanceTime(VOTE_WINDOW);

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      expect(t.match.map).toBe('charlie');
      expect(t.posts().slice(1)).toEqual([
        '🗺️ **The map is charlie!**\nNobody voted for a map: it was drawn at random.',
        '🎮 **Match started!** Good luck and have fun!',
      ]);
    });

    it('uses the configured vote window', async () => {
      const t = await voteSetup({ mapSelection: { voteWindowMs: 10_000 } });

      await advanceTime(9999);
      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
      await advanceTime(1);

      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
    });

    it('a vote after the vote has closed counts for nothing', async () => {
      const t = await voteSetup();
      await t.pick('p1', 'bravo');
      await advanceTime(VOTE_WINDOW);

      const late = await t.pick('p2', 'echo');

      expect(reply(late)).toEqual(['The map selection of this match is over!']);
      expect(t.match.map).toBe('bravo');
      expect(t.match.mapSelection?.votes).toEqual([{ player: 'p1', map: 'bravo' }]);
    });

    it('refuses someone who is not in the match, and a position that is not in the pool', async () => {
      const t = await voteSetup();

      expect(reply(await t.pick('intruder', 'alpha'))).toEqual(['You are not in this match!']);
      expect(reply(await t.pick('p1', 9))).toEqual(['That map is not in the pool of this match!']);
      expect(t.match.mapSelection?.votes).toEqual([]);
    });

    it('a storm of votes from one player is one vote: the last one', async () => {
      const t = await voteSetup();
      const clicks = [0, 1, 2, 3, 4, 0, 3].map((position) =>
        createFakeButtonInteraction(`map_pick_${MATCH_ID}_${position}`, 'p1'),
      );

      for (const interaction of clicks) t.client.emit('interactionCreate', interaction);
      await flushPromises();

      expect(t.match.mapSelection?.votes).toEqual([{ player: 'p1', map: 'delta' }]);
      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
    });
  });

  describe('the rest of the match flow', () => {
    it('the two-hour vote timeout only starts when the match is in progress', async () => {
      const t = await setup({ match: { mapPool: POOL.slice(0, 3) } });
      await advanceTime(TURN_TIMEOUT - 1000);
      await t.pick('p1', 'alpha');
      await advanceTime(TURN_TIMEOUT - 1000);
      await t.pick('p3', 'bravo');
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);

      await advanceTime(VOTE_TIMEOUT - 1);
      expect(t.handler.getState()).toBe(MatchState.IN_PROGRESS);
      await advanceTime(1);

      expect(t.handler.getState()).toBe(MatchState.CANCELLED);
      expect(t.onMatchEnd).toHaveBeenCalledWith({ matchId: MATCH_ID, outcome: 'cancelled', reason: 'vote_timeout' });
    });

    it('the ready timeout is gone once the map selection has started', async () => {
      const t = await setup({ mapSelection: { turnTimeoutMs: 10 * 60 * 1000 } });

      await advanceTime(READY_TIMEOUT + 1000);

      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
      expect(t.onMatchEnd).not.toHaveBeenCalled();
    });

    it('ready and result votes are refused during the map selection', async () => {
      const t = await setup();

      const ready = await t.click('ready', 'p1');
      const vote = await t.click('vote_team1', 'p1');
      const cancel = await t.click('vote_cancel', 'p1');
      const autojoin = await t.click('autojoin_queue', 'p1');

      expect(reply(ready)).toEqual(['Ready-up is no longer available for this match!']);
      expect(reply(vote)).toEqual(['The match has not started yet: the map is still being decided!']);
      expect(reply(cancel)).toEqual(['The match has not started yet: the map is still being decided!']);
      expect(reply(autojoin)).toEqual(['Auto-join is only available once the match has ended.']);
      expect(t.handler.getState()).toBe(MatchState.MAP_SELECTION);
      expect(t.match.votes).toEqual({ team1: [], team2: [], cancel: [] });
    });

    it('a completed match stores the map and the bans on its result, and hands them to onMatchResult', async () => {
      const t = await setup({ match: { mapPool: POOL.slice(0, 3) } });
      await t.pick('p1', 'alpha');
      await advanceTime(TURN_TIMEOUT);
      for (const id of ['p1', 'p2', 'p3']) await t.click('vote_team2', id);

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      const [result] = MatchResultModel.fake.docs;
      expect(POOL.slice(1, 3)).toContain(result.map);
      expect(result.map).toBe(t.match.map);
      expect(result.mapSelection).toEqual({
        mode: 'ban',
        pool: ['alpha', 'bravo', 'charlie'],
        bans: [
          { map: 'alpha', team: 1, by: 'p1', at: NOW.toISOString(), auto: false },
          {
            map: result.map === 'bravo' ? 'charlie' : 'bravo',
            team: 2,
            by: null,
            at: new Date(NOW.getTime() + TURN_TIMEOUT).toISOString(),
            auto: true,
          },
        ],
        votes: [],
        firstBanTeam: 1,
      });
      expect(t.onMatchResult).toHaveBeenCalledWith(expect.objectContaining({ map: result.map }));
      // The results channel and the DM name the map that was played.
      const summary = t.resultsChannel.sentMessages[0].payload.embeds[0].data.fields;
      expect(summary.find((field: any) => field.name === 'Map').value).toBe(result.map);
    });

    it('a vote-mode result stores the votes', async () => {
      const t = await setup({ players: 2, mapSelection: { mode: 'vote' } });
      await t.pick('p1', 'bravo');
      await t.pick('p2', 'bravo');
      for (const id of ['p1', 'p2']) await t.click('vote_team1', id);

      expect(MatchResultModel.fake.docs[0]).toMatchObject({
        map: 'bravo',
        mapSelection: {
          mode: 'vote',
          pool: POOL,
          bans: [],
          votes: [
            { player: 'p1', map: 'bravo' },
            { player: 'p2', map: 'bravo' },
          ],
        },
      });
    });

    it('a random-mode result has no map selection', async () => {
      const t = await setup({ match: { map: 'ctf_test', mapPool: undefined }, mapSelection: { mode: 'random' } });
      for (const id of ['p1', 'p2', 'p3']) await t.click('vote_team1', id);

      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(Object.keys(MatchResultModel.fake.docs[0])).not.toEqual(expect.arrayContaining(['mapSelection']));
    });

    describe('results webhook', () => {
      let fetchMock: jest.Mock;

      beforeEach(() => {
        config.api.resultsWebhookUrl = 'https://example.org/hook';
        fetchMock = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));
        jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock as any);
      });

      it('adds a mapSelection summary to the payload of a match whose map was banned', async () => {
        const t = await setup({ match: { mapPool: POOL.slice(0, 3) } });
        await t.pick('p1', 'alpha');
        await t.pick('p3', 'charlie');
        for (const id of ['p1', 'p2', 'p3']) await t.click('vote_team1', id);

        const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(Object.keys(payload)).toEqual([
          'matchId',
          'queueId',
          'gamemodeId',
          'winningTeam',
          'map',
          'teams',
          'players',
          'displayNames',
          'startedAt',
          'completedAt',
          'mapSelection',
          'server',
        ]);
        expect(payload.map).toBe('bravo');
        expect(payload.server).toBe('queue');
        expect(payload.mapSelection).toEqual({
          mode: 'ban',
          pool: ['alpha', 'bravo', 'charlie'],
          bans: [
            { map: 'alpha', team: 1, by: 'p1', at: NOW.toISOString(), auto: false },
            { map: 'charlie', team: 2, by: 'p3', at: NOW.toISOString(), auto: false },
          ],
          votes: [],
          firstBanTeam: 1,
        });
      });

      it('does not mention a map selection for a match with a random map', async () => {
        const t = await setup({ match: { map: 'ctf_test', mapPool: undefined }, mapSelection: { mode: 'random' } });
        for (const id of ['p1', 'p2', 'p3']) await t.click('vote_team1', id);

        expect(Object.keys(JSON.parse(fetchMock.mock.calls[0][1].body))).toEqual([
          'matchId',
          'queueId',
          'gamemodeId',
          'winningTeam',
          'map',
          'teams',
          'players',
          'displayNames',
          'startedAt',
          'completedAt',
          'server',
        ]);
      });
    });
  });

  describe.each(['ban', 'vote'] as const)('forceCancel and forceResult during the phase (%s)', (mode) => {
    it('forceCancel cancels and closes the match at once; no timer is left behind', async () => {
      const t = await setup({ mapSelection: { mode } });
      await t.pick('p1', 'alpha');

      await t.handler.forceCancel('Cancelled by an administrator');

      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(persisted()).toMatchObject({ state: 'closed', outcome: 'cancelled', map: null });
      expect(t.onMatchEnd).toHaveBeenCalledWith({
        matchId: MATCH_ID,
        outcome: 'cancelled',
        reason: 'force_cancel',
        detail: 'Cancelled by an administrator',
      });
      expect(t.onMatchClose).toHaveBeenCalledTimes(1);
      expect(MatchResultModel.fake.docs).toEqual([]);
      expect(t.textChannel.delete).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);

      await advanceTime(VOTE_TIMEOUT);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(t.match.map).toBeNull();
    });

    it('forceResult completes the match like during the ready-up; the result names no real map', async () => {
      const t = await setup({ mapSelection: { mode } });
      await t.pick('p1', 'alpha');

      await expect(t.handler.forceResult(2, 'Red left')).resolves.toBe(true);

      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
      expect(persisted()).toMatchObject({
        state: 'completed',
        outcome: 'completed',
        winningTeam: 2,
        resultSource: 'forced',
        map: null,
      });
      expect(MatchResultModel.fake.docs).toHaveLength(1);
      expect(MatchResultModel.fake.docs[0]).toMatchObject({
        winningTeam: 2,
        map: UNDECIDED_MAP,
        resultSource: 'forced',
        mapSelection: { mode, pool: POOL },
      });
      expect(UNDECIDED_MAP).toBe('undecided');
      expect(t.onMatchResult).toHaveBeenCalledTimes(1);
      expect(t.onMatchEnd).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'forced_result', winningTeam: 2, resultSaved: true }),
      );
      const message = await t.shown();
      expect(message.description).toBe('Map: *not decided*');
      const summary = t.resultsChannel.sentMessages[0].payload.embeds[0].data.fields;
      expect(summary.find((field: any) => field.name === 'Map').value).toBe('Not decided');

      // The selection is over: its timer is gone and its buttons are dead.
      const late = await t.pick('p3', 'bravo');
      expect(reply(late)).toEqual(['The map selection of this match is over!']);
      await advanceTime(CLOSE_DELAY);
      expect(t.handler.getState()).toBe(MatchState.CLOSED);
      expect(jest.getTimerCount()).toBe(0);
      expect(t.match.map).toBeNull();
    });

    it('a map button clicked after a cancel does nothing', async () => {
      const t = await setup({ mapSelection: { mode }, options: { closeDelayMs: 60_000 } });
      await t.handler.forceResult(1);

      const late = await t.pick('p1', 'alpha');

      expect(reply(late)).toEqual(['The map selection of this match is over!']);
      expect(t.handler.getState()).toBe(MatchState.COMPLETED);
    });
  });

  it('a result forced during the ready-up of a ban match is stored without a real map, too', async () => {
    const t = await setup({ ready: false });

    await expect(t.handler.forceResult(1)).resolves.toBe(true);

    expect(MatchResultModel.fake.docs[0]).toMatchObject({
      map: UNDECIDED_MAP,
      mapSelection: { mode: 'ban', pool: POOL, bans: [], votes: [] },
    });
  });
});
