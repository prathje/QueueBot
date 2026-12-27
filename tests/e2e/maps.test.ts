/**
 * The map selection of a match, end to end: a 2v2 queue whose teams ban maps, a 1v1 queue whose players vote, and
 * the queues that pick the map at random, which must behave as they always did.
 */
import { EmulatedTextChannel, ScriptedPlayer, World } from '../emulator';
import {
  isDead,
  BAN_POOL,
  CLOSE_DELAY_MS,
  MESSAGE_UPDATE_MS,
  READY_TIMEOUT_MS,
  RunningMatch,
  TURN_TIMEOUT_MS,
  VOTE_POOL,
  VOTE_TIMEOUT_MS,
  VOTE_WINDOW_MS,
  banMap,
  banUntilDecided,
  bannedMaps,
  buttonLabels,
  fields,
  findMatch,
  isBlocked,
  joinQueue,
  mapButtonId,
  mapSelectionGamemodes,
  matchOf,
  penaltyOf,
  readyUp,
  relativeTime,
  staleClick,
  startMapSelection,
  startMatch,
  vote,
  voteMap,
  TOURNAMENT_CHANNELS,
} from './helpers';

const FOUR = ['alice', 'bob', 'carol', 'dave'];
const TWO = ['alice', 'bob'];

function mentions(players: ScriptedPlayer[]): string {
  return players.map((player) => player.mention).join('\n');
}

/** What the bot posted to the match channel after the match message. */
function posts(match: RunningMatch): string[] {
  return match.channel.history.slice(1).map((message) => message.content);
}

let world: World;

afterEach(() => world.dispose());

describe('a 2v2 whose teams ban the map', () => {
  let queue: EmulatedTextChannel;

  beforeEach(async () => {
    world = await World.start({ gamemodes: mapSelectionGamemodes() });
    queue = world.channel('duel-2v2');
  });

  it('says so in the queue message', () => {
    expect(fields(queue.history[0])).toEqual({
      'Players in Queue': '0/4',
      Algorithm: 'Fairest',
      'Map Selection': 'Map bans',
    });
    expect(fields(world.channel('duel-1v1').history[0])['Map Selection']).toBe('Map vote');
  });

  describe('when the queue fills up', () => {
    let match: RunningMatch;

    beforeEach(async () => {
      match = await findMatch(world, 'duel-2v2', FOUR);
    });

    it('stores the match without a map, with the pool and the mode', () => {
      expect(match.doc()).toMatchObject({
        state: 'ready_up',
        map: null,
        mapPool: BAN_POOL,
        mapSelection: { mode: 'ban', bans: [], votes: [] },
      });
    });

    it('tells the players in the DM and in the match message that the map is still to be banned', () => {
      const [message] = match.channel.history;

      for (const player of match.players) {
        expect(fields(player.dms()[0])).toEqual({
          'Match ID': match.id.slice(0, 8),
          Map: 'Decided by map bans',
          Players: '4 players',
        });
      }
      expect(message.embed?.description).toBe(
        'Map: *decided by map bans once everyone is ready*\nMap pool: ctf_one, ctf_two, ctf_three, ctf_four, ctf_five',
      );
      expect(buttonLabels(match)).toEqual(['Ready Up!', '🔄 Refresh']);
    });

    it('does not start the map selection before everyone is ready', async () => {
      for (const player of match.players.slice(0, 3)) await player.clickIn(match.channel, 'Ready Up!');
      await world.advance(MESSAGE_UPDATE_MS);

      expect(match.doc()).toMatchObject({ state: 'ready_up', map: null });
      expect(buttonLabels(match)).toEqual(['Ready Up!', '🔄 Refresh']);
    });

    it('a ready timeout cancels the match before anybody bans, with the usual penalties', async () => {
      const [ready, ...missing] = match.players;
      await ready.clickIn(match.channel, 'Ready Up!');

      await world.advance(READY_TIMEOUT_MS);

      expect(match.doc()).toMatchObject({ state: 'cancelled', outcome: 'cancelled', map: null });
      expect(match.doc().mapSelection.bans).toEqual([]);
      for (const player of missing) expect(penaltyOf(world, player)).toMatchObject({ misses: 1, reason: 'ready_miss' });
      expect(isBlocked(world, ready)).toBe(false);
      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
      expect(fields(ready.dms()[0]).Map).toBe('Not decided');
      expect(world.logs.error).toEqual([]);
    });
  });

  describe('once everyone is ready', () => {
    let match: RunningMatch;
    let readyAt: number;

    beforeEach(async () => {
      match = await findMatch(world, 'duel-2v2', FOUR);
      readyAt = Date.now();
      await readyUp(world, match);
    });

    it('is selecting the map: not in progress, no start time, the ready buttons are gone', () => {
      expect(match.doc()).toMatchObject({
        state: 'map_selection',
        map: null,
        startedAt: null,
        mapSelection: { mode: 'ban', bans: [], votes: [], firstBanTeam: 1 },
      });
      expect(posts(match)).toEqual([
        '🗺️ **Everyone is ready - now the map!** The teams take turns banning a map with the buttons above until ' +
          'one is left. **Red** bans first. Every ban has 30 seconds.',
      ]);
    });

    it('shows whose turn it is, the time left as a relative timestamp and one button per map', () => {
      const [message] = match.channel.history;

      expect(message.embed?.description).toBe(
        'Map: *being decided*\nMap pool: ctf_one, ctf_two, ctf_three, ctf_four, ctf_five',
      );
      expect(fields(message)).toEqual({
        Red: mentions(match.red),
        Blue: mentions(match.blue),
        'Map Ban': `**Red** bans a map. Otherwise a random map is banned for them ${relativeTime(readyAt + TURN_TIMEOUT_MS)}.`,
      });
      expect(buttonLabels(match)).toEqual([...BAN_POOL.map((map) => `Ban ${map}`), '🔄 Refresh']);
      expect(message.buttons.map((button) => button.customId)).toEqual([
        ...BAN_POOL.map((_, position) => `map_pick_${match.id}_${position}`),
        `refresh_match_${match.id}`,
      ]);
    });

    it('a ban is acknowledged privately, removes the button, names who banned and passes the turn', async () => {
      const bannedAt = Date.now();

      const reply = await banMap(match, match.red[1], 'ctf_three');
      await world.advance(MESSAGE_UPDATE_MS);

      expect(reply.content).toBe('You banned **ctf_three** for Red.');
      expect(reply.ephemeral).toBe(true);
      expect(match.doc().mapSelection.bans).toEqual([
        { map: 'ctf_three', team: 1, by: match.red[1].id, at: new Date(bannedAt), auto: false },
      ]);
      expect(fields(match.channel.history[0])['Map Ban']).toBe(
        `**Blue** bans a map. Otherwise a random map is banned for them ${relativeTime(bannedAt + TURN_TIMEOUT_MS)}.` +
          `\n\n**Banned:**\n~~ctf_three~~ by Red (${match.red[1].mention})`,
      );
      expect(buttonLabels(match)).toEqual(['Ban ctf_one', 'Ban ctf_two', 'Ban ctf_four', 'Ban ctf_five', '🔄 Refresh']);
    });

    it('is played to a result: four bans, the last map is announced and played, the result records it all', async () => {
      const [red1, red2] = match.red;
      const [blue1, blue2] = match.blue;

      await banMap(match, red1, 'ctf_one');
      await banMap(match, blue1, 'ctf_five');
      await banMap(match, red2, 'ctf_two');
      expect(match.doc()).toMatchObject({ state: 'map_selection', map: null, startedAt: null });
      const startedAt = Date.now();
      await banMap(match, blue2, 'ctf_four');
      await world.advance(MESSAGE_UPDATE_MS);

      const bans = 'Banned: ~~ctf_one~~ (Red), ~~ctf_five~~ (Blue), ~~ctf_two~~ (Red), ~~ctf_four~~ (Blue)';
      expect(match.doc()).toMatchObject({ state: 'in_progress', map: 'ctf_three', startedAt: new Date(startedAt) });
      expect(posts(match).slice(1)).toEqual([
        `🗺️ **The map is ctf_three!**\n${bans}`,
        '🎮 **Match started!** Good luck and have fun!',
      ]);
      expect(match.channel.history[0].embed?.description).toBe(`Map: **ctf_three**\n${bans}`);
      expect(buttonLabels(match)).toEqual(['Red Wins', 'Blue Wins', 'Cancel Match', '🔄 Refresh']);

      await vote(match, [red1, red2, blue1], 'Blue Wins');
      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'completed', winningTeam: 2, map: 'ctf_three' });
      const [result] = world.results();
      expect(result).toMatchObject({ matchId: match.id, map: 'ctf_three', winningTeam: 2 });
      expect(result.mapSelection).toMatchObject({ mode: 'ban', pool: BAN_POOL, votes: [], firstBanTeam: 1 });
      expect(result.mapSelection.bans.map((ban: any) => [ban.map, ban.team, ban.by, ban.auto])).toEqual([
        ['ctf_one', 1, red1.id, false],
        ['ctf_five', 2, blue1.id, false],
        ['ctf_two', 1, red2.id, false],
        ['ctf_four', 2, blue2.id, false],
      ]);
      expect(world.ratings()).toHaveLength(4);
      expect(fields(world.channel('duel-results').history[0]).Map).toBe('ctf_three');
      for (const player of match.players) expect(fields(player.dms()[0]).Map).toBe('ctf_three');
      expect(match.channel.deleted).toBe(true);
      expect(world.logs.error).toEqual([]);
    });

    it('the next match avoids nothing by itself: the pool of five is offered again in full', async () => {
      await banUntilDecided(world, match);
      await vote(match, match.players.slice(0, 3), 'Red Wins');
      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      const next = await findMatch(world, 'duel-2v2', FOUR);

      expect(next.doc().mapPool).toEqual(BAN_POOL);
    });

    describe('timeouts', () => {
      it('a team that does not ban in time gets a random map banned, and the turn passes', async () => {
        await world.advance(TURN_TIMEOUT_MS - MESSAGE_UPDATE_MS - 1);
        expect(bannedMaps(match)).toEqual([]);
        await world.advance(1);
        await world.advance(MESSAGE_UPDATE_MS);

        const [ban] = match.doc().mapSelection.bans;
        expect(ban).toMatchObject({ team: 1, by: null, auto: true, at: new Date(readyAt + TURN_TIMEOUT_MS) });
        expect(BAN_POOL).toContain(ban.map);
        expect(match.doc().state).toBe('map_selection');
        expect(fields(match.channel.history[0])['Map Ban']).toBe(
          '**Blue** bans a map. Otherwise a random map is banned for them ' +
            `${relativeTime(readyAt + 2 * TURN_TIMEOUT_MS)}.\n\n**Banned:**\n~~${ban.map}~~ by Red (timed out)`,
        );
        expect(buttonLabels(match)).not.toContain(`Ban ${ban.map}`);
        expect(buttonLabels(match)).toHaveLength(5);

        // Blue can ban as usual.
        const next = BAN_POOL.find((map) => map !== ban.map)!;
        expect((await banMap(match, match.blue[0], next)).content).toBe(`You banned **${next}** for Blue.`);
      });

      it('when nobody ever bans, the match starts after four timeouts with the map that is left', async () => {
        await world.advance(4 * TURN_TIMEOUT_MS - MESSAGE_UPDATE_MS - 1);
        expect(match.doc()).toMatchObject({ state: 'map_selection', map: null });
        expect(bannedMaps(match)).toHaveLength(3);
        await world.advance(1);
        await world.advance(MESSAGE_UPDATE_MS);

        const doc = match.doc();
        expect(doc).toMatchObject({ state: 'in_progress', startedAt: new Date(readyAt + 4 * TURN_TIMEOUT_MS) });
        expect(doc.mapSelection.bans.map((ban: any) => [ban.team, ban.by, ban.auto])).toEqual([
          [1, null, true],
          [2, null, true],
          [1, null, true],
          [2, null, true],
        ]);
        expect(BAN_POOL.filter((map) => !bannedMaps(match).includes(map))).toEqual([doc.map]);
        expect(posts(match).slice(-1)).toEqual(['🎮 **Match started!** Good luck and have fun!']);
        expect(buttonLabels(match)).toEqual(['Red Wins', 'Blue Wins', 'Cancel Match', '🔄 Refresh']);
        // Stalling the map selection is not penalised.
        for (const player of match.players) expect(isBlocked(world, player)).toBe(false);
        expect(world.logs.error).toEqual([]);
      });

      it('the two hours for the result only start when the match is in progress', async () => {
        await world.advance(4 * TURN_TIMEOUT_MS - MESSAGE_UPDATE_MS);
        expect(match.doc().state).toBe('in_progress');

        await world.advance(VOTE_TIMEOUT_MS - 1);
        expect(match.doc().state).toBe('in_progress');
        await world.advance(1);

        expect(match.doc()).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
      });
    });

    describe('restart in the middle of the map selection', () => {
      describe.each([
        ['a crash', { kill: true }],
        ['a graceful restart', {}],
      ])('%s', (_name, how) => {
        beforeEach(async () => {
          await banMap(match, match.red[0], 'ctf_one');
          await world.restartBot(how);
          await world.advance(MESSAGE_UPDATE_MS);
        });

        it('cancels the match and deletes its channels; the map stays undecided', () => {
          expect(match.doc()).toMatchObject({
            outcome: 'cancelled',
            map: null,
            discordChannelId: null,
            discordVoiceChannel1Id: null,
            discordVoiceChannel2Id: null,
          });
          expect(['cancelled', 'closed']).toContain(match.doc().state);
          expect(bannedMaps(match)).toEqual(['ctf_one']);
          expect(match.channel.deleted).toBe(true);
          expect(world.channelsUnder('Duel Arena').map((channel) => channel.name)).toEqual([
            'duel-results',
            'duel-lfg',
            'duel-leaderboard',
            'duel-1v1',
            'duel-2v2',
            ...TOURNAMENT_CHANNELS,
          ]);
          expect(world.results()).toEqual([]);
          expect(world.logs.error).toEqual([]);
        });

        it('frees the players without a penalty; they can queue again and get a new map selection', async () => {
          for (const player of match.players) {
            expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
            expect(isBlocked(world, player)).toBe(false);
          }

          const next = await startMapSelection(world, 'duel-2v2', FOUR);

          expect(next.id).not.toBe(match.id);
          expect(next.doc()).toMatchObject({ state: 'map_selection', mapPool: BAN_POOL });
          expect(bannedMaps(next)).toEqual([]);
        });

        it('nothing of the old selection goes on: no timer bans, and its buttons are dead', async () => {
          const reply = await staleClick(world, match.blue[0], queue.history[0], mapButtonId(match, 'ctf_two'));
          await world.advance(10 * TURN_TIMEOUT_MS);

          expect(isDead(reply)).toBe(true);
          expect(bannedMaps(match)).toEqual(['ctf_one']);
          expect(match.doc().map).toBeNull();
        });
      });
    });

    describe('an administrator steps in during the map selection', () => {
      const short = () => match.id.slice(0, 8);

      beforeEach(async () => {
        await banMap(match, match.red[0], 'ctf_one');
      });

      it('/match_cancel cancels and closes the match at once, without a penalty', async () => {
        const reply = await world.admin().slash('match_cancel', { in: queue, options: { match: short() } });

        expect(reply.content).toBe(
          `Match \`${short()}\` (Duel 2v2) has been cancelled and closed. Its players can queue again right away.`,
        );
        expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled', map: null });
        expect(match.channel.deleted).toBe(true);
        expect(world.results()).toEqual([]);
        for (const player of match.players) {
          expect(world.playerDoc(player)).toMatchObject({ currentMatch: null });
          expect(isBlocked(world, player)).toBe(false);
        }

        await world.advance(10 * TURN_TIMEOUT_MS);
        expect(bannedMaps(match)).toEqual(['ctf_one']);
        expect(world.logs.error).toEqual([]);
      });

      it('/match_force_result sets the result: rated like any match, with the map recorded as undecided', async () => {
        const reply = await world
          .admin()
          .slash('match_force_result', { in: queue, options: { match: short(), team: 'blue', reason: 'Red left' } });
        await world.advance(MESSAGE_UPDATE_MS);

        expect(reply.content).toBe(
          `Match \`${short()}\` (Duel 2v2): the result has been set, **Blue** wins. The players were told in the ` +
            'match channel.',
        );
        expect(match.doc()).toMatchObject({
          state: 'completed',
          outcome: 'completed',
          winningTeam: 2,
          resultSource: 'forced',
          map: null,
        });
        expect(match.channel.history[0].embed?.description).toBe('Map: *not decided*');
        expect(buttonLabels(match)).toEqual(['🔄 Auto-join Next Queue', '🔄 Refresh']);
        const [result] = world.results();
        expect(result).toMatchObject({ map: 'undecided', winningTeam: 2, resultSource: 'forced' });
        expect(result.mapSelection).toMatchObject({ mode: 'ban', pool: BAN_POOL });
        expect(result.mapSelection.bans.map((ban: any) => ban.map)).toEqual(['ctf_one']);
        expect(world.ratings()).toHaveLength(4);
        expect(fields(world.channel('duel-results').history[0]).Map).toBe('Not decided');

        // The selection is over: no more bans, by click or by timeout.
        const late = await staleClick(world, match.blue[0], match.channel.history[0], mapButtonId(match, 'ctf_two'));
        expect(late.content).toBe('The map selection of this match is over!');
        await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
        expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'completed', map: null });
        expect(bannedMaps(match)).toEqual(['ctf_one']);
        expect(world.logs.error).toEqual([]);
      });

      it('a graceful shutdown cancels the match like any other', async () => {
        await world.shutdownBot();

        expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled', map: null });
        expect(match.channel.deleted).toBe(true);
      });
    });
  });

  describe('the results webhook', () => {
    beforeEach(async () => {
      await world.dispose();
      world = await World.start({
        gamemodes: mapSelectionGamemodes(),
        resultsWebhookUrl: 'https://example.test/hook',
      });
    });

    it('gets a mapSelection summary with the pool and the bans', async () => {
      const match = await startMapSelection(world, 'duel-2v2', FOUR);
      const map = await banUntilDecided(world, match);
      await vote(match, match.players.slice(0, 3), 'Red Wins');

      expect(world.webhookPosts).toHaveLength(1);
      const [post] = world.webhookPosts;
      expect(Object.keys(post)).toEqual([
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
      expect(post).toMatchObject({ matchId: match.id, map, server: 'queue' });
      expect(post.mapSelection).toMatchObject({ mode: 'ban', pool: BAN_POOL, votes: [], firstBanTeam: 1 });
      expect(post.mapSelection.bans.map((ban: any) => Object.keys(ban))).toEqual(
        Array(4).fill(['map', 'team', 'by', 'at', 'auto']),
      );
    });
  });

  describe('pool and first ban', () => {
    it('a pool of more than poolSize maps is cut down, preferring maps the players did not just play', async () => {
      await world.dispose();
      const gamemodes = mapSelectionGamemodes({ duel: { mode: 'ban', poolSize: 3, firstBan: 'team1' } });
      gamemodes[0].queues[0].mapPool = ['dm_one', 'dm_two', 'dm_three', 'dm_four'];
      world = await World.start({ gamemodes });

      const first = await startMapSelection(world, 'duel-1v1', TWO);
      expect(first.doc().mapPool).toHaveLength(3);
      const played = await banUntilDecided(world, first);
      await vote(first, first.players, 'Red Wins');
      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      // The map that was just played is the one of four that is left out.
      for (let round = 0; round < 3; round++) {
        const next = await findMatch(world, 'duel-1v1', TWO);
        expect(next.doc().mapPool).toEqual(['dm_one', 'dm_two', 'dm_three', 'dm_four'].filter((map) => map !== played));
        await world.admin().slash('match_cancel', { in: world.channel('duel-1v1'), options: { match: next.id } });
      }
    });

    it('a pool of one map leaves nothing to ban: the match starts right after the ready-up', async () => {
      await world.dispose();
      const gamemodes = mapSelectionGamemodes();
      gamemodes[0].queues[1].mapPool = ['ctf_only'];
      world = await World.start({ gamemodes });

      const match = await startMatch(world, 'duel-2v2', FOUR);

      expect(match.doc()).toMatchObject({ state: 'in_progress', map: 'ctf_only' });
      expect(match.doc()).not.toHaveProperty('mapSelection');
      expect(posts(match)).toEqual(['🎮 **Match started!** Good luck and have fun!']);
    });

    it("firstBan 'lowerRated': the team of the player who lost the last match bans first", async () => {
      await world.dispose();
      world = await World.start({
        gamemodes: mapSelectionGamemodes({ duel: { mode: 'ban', firstBan: 'lowerRated' } }),
      });
      const first = await startMapSelection(world, 'duel-1v1', TWO);
      await banUntilDecided(world, first);
      const [winner] = first.red;
      const [loser] = first.blue;
      await vote(first, first.players, 'Red Wins');
      await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

      for (let round = 0; round < 4; round++) {
        const next = await startMapSelection(world, 'duel-1v1', TWO);
        const losersTeam = next.red.includes(loser) ? 1 : 2;

        expect(next.doc().mapSelection.firstBanTeam).toBe(losersTeam);
        expect((await banMap(next, winner, 'dm_one')).content).toBe(
          `It is ${losersTeam === 1 ? 'Red' : 'Blue'}'s turn to ban a map!`,
        );
        await world.admin().slash('match_cancel', { in: world.channel('duel-1v1'), options: { match: next.id } });
      }
    });

    it("firstBan 'random' lets either team start", async () => {
      await world.dispose();
      world = await World.start({ gamemodes: mapSelectionGamemodes({ team: { firstBan: 'random' } }) });
      const first = new Set<number>();

      for (let round = 0; round < 12; round++) {
        const match = await startMapSelection(world, 'duel-2v2', FOUR);
        first.add(match.doc().mapSelection.firstBanTeam);
        await world.admin().slash('match_cancel', { in: world.channel('duel-2v2'), options: { match: match.id } });
      }

      expect([...first].sort()).toEqual([1, 2]);
    });
  });
});

describe('a 1v1 whose players vote for the map', () => {
  let match: RunningMatch;
  let readyAt: number;
  let alice: ScriptedPlayer;
  let bob: ScriptedPlayer;

  beforeEach(async () => {
    world = await World.start({ gamemodes: mapSelectionGamemodes() });
    match = await findMatch(world, 'duel-1v1', TWO);
    [alice, bob] = match.players;
  });

  const ready = async () => {
    readyAt = Date.now();
    await readyUp(world, match);
  };

  it('tells the players before the ready-up that the map will be voted', () => {
    expect(match.doc()).toMatchObject({
      state: 'ready_up',
      map: null,
      mapPool: VOTE_POOL,
      mapSelection: { mode: 'vote', bans: [], votes: [] },
    });
    expect(fields(alice.dms()[0]).Map).toBe('Decided by a map vote');
    expect(match.channel.history[0].embed?.description).toBe(
      'Map: *decided by a vote once everyone is ready*\nMap pool: dm_one, dm_two, dm_three',
    );
  });

  it('opens the vote when both are ready: one button per map and the time left', async () => {
    await ready();
    const [message] = match.channel.history;

    expect(match.doc()).toMatchObject({ state: 'map_selection', map: null, startedAt: null });
    expect(fields(message)['Map Vote']).toBe(
      `Vote for the map you want to play. The vote closes ${relativeTime(readyAt + VOTE_WINDOW_MS)}.\n\n` +
        '0/2 voted\ndm_one: 0\ndm_two: 0\ndm_three: 0',
    );
    expect(buttonLabels(match)).toEqual([...VOTE_POOL, '🔄 Refresh']);
    expect(posts(match)).toEqual([
      '🗺️ **Everyone is ready - now the map!** Vote for the map you want to play with the buttons above. ' +
        'The vote closes after 45 seconds, or as soon as everyone has voted.',
    ]);
  });

  it('is played to a result: both vote, the vote closes early, the map is announced and recorded', async () => {
    await ready();

    const first = await voteMap(match, alice, 'dm_two');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(first.content).toBe('You voted for **dm_two**. You can change your vote until the vote closes.');
    expect(first.ephemeral).toBe(true);
    expect(match.doc()).toMatchObject({ state: 'map_selection', map: null });
    expect(fields(match.channel.history[0])['Map Vote']).toContain('1/2 voted\ndm_one: 0\ndm_two: 1\ndm_three: 0');

    const startedAt = Date.now();
    await voteMap(match, bob, 'dm_two');
    await world.advance(MESSAGE_UPDATE_MS);

    expect(match.doc()).toMatchObject({ state: 'in_progress', map: 'dm_two', startedAt: new Date(startedAt) });
    expect(posts(match).slice(1)).toEqual([
      '🗺️ **The map is dm_two!**\nMap votes: dm_two 2',
      '🎮 **Match started!** Good luck and have fun!',
    ]);
    expect(match.channel.history[0].embed?.description).toBe('Map: **dm_two**\nMap votes: dm_two 2');

    await vote(match, match.players, 'Red Wins');
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

    const [result] = world.results();
    expect(result).toMatchObject({ matchId: match.id, map: 'dm_two', winningTeam: 1 });
    expect(result.mapSelection).toMatchObject({
      mode: 'vote',
      pool: VOTE_POOL,
      bans: [],
      votes: [
        { player: alice.id, map: 'dm_two' },
        { player: bob.id, map: 'dm_two' },
      ],
    });
    expect(world.ratings()).toHaveLength(2);
    expect(fields(alice.dms()[0]).Map).toBe('dm_two');
    expect(world.logs.error).toEqual([]);
  });

  it('two different votes: either map can be drawn, each about half of the time, never the third', async () => {
    await world.dispose();
    const drawn: Record<string, number> = { dm_one: 0, dm_two: 0, dm_three: 0 };
    world = await World.start({ gamemodes: mapSelectionGamemodes() });

    for (let round = 0; round < 30; round++) {
      const next = await startMapSelection(world, 'duel-1v1', TWO);
      await voteMap(next, next.players[0], 'dm_one');
      await voteMap(next, next.players[1], 'dm_three');
      drawn[next.doc().map]++;
      await world.admin().slash('match_cancel', { in: world.channel('duel-1v1'), options: { match: next.id } });
    }

    expect(drawn.dm_two).toBe(0);
    expect(drawn.dm_one).toBeGreaterThanOrEqual(7);
    expect(drawn.dm_three).toBeGreaterThanOrEqual(7);
  });

  it("voteResolution 'plurality': the map with the most votes always wins", async () => {
    await world.dispose();
    world = await World.start({
      gamemodes: mapSelectionGamemodes({ team: { mode: 'vote', voteResolution: 'plurality' } }),
    });

    for (let round = 0; round < 6; round++) {
      const next = await startMapSelection(world, 'duel-2v2', FOUR);
      await voteMap(next, next.players[0], 'ctf_one');
      for (const player of next.players.slice(1)) await voteMap(next, player, 'ctf_four');

      expect(next.doc()).toMatchObject({ state: 'in_progress', map: 'ctf_four' });
      await world.admin().slash('match_cancel', { in: world.channel('duel-2v2'), options: { match: next.id } });
    }
  });

  describe('timeouts', () => {
    it('the vote closes after 45 seconds with the votes there are', async () => {
      await ready();
      await voteMap(match, bob, 'dm_three');

      await world.advance(VOTE_WINDOW_MS - MESSAGE_UPDATE_MS - 1);
      expect(match.doc()).toMatchObject({ state: 'map_selection', map: null });
      await world.advance(1);
      await world.advance(MESSAGE_UPDATE_MS);

      expect(match.doc()).toMatchObject({
        state: 'in_progress',
        map: 'dm_three',
        startedAt: new Date(readyAt + VOTE_WINDOW_MS),
      });
      expect(posts(match).slice(1)).toEqual([
        '🗺️ **The map is dm_three!**\nMap votes: dm_three 1',
        '🎮 **Match started!** Good luck and have fun!',
      ]);
      expect(buttonLabels(match)).toEqual(['Red Wins', 'Blue Wins', 'Cancel Match', '🔄 Refresh']);
    });

    it('without any vote a map of the pool is drawn at random', async () => {
      await ready();

      await world.advance(VOTE_WINDOW_MS);

      expect(match.doc().state).toBe('in_progress');
      expect(VOTE_POOL).toContain(match.doc().map);
      expect(match.doc().mapSelection.votes).toEqual([]);
      expect(posts(match).slice(1)).toEqual([
        `🗺️ **The map is ${match.doc().map}!**\nNobody voted for a map: it was drawn at random.`,
        '🎮 **Match started!** Good luck and have fun!',
      ]);
      for (const player of match.players) expect(isBlocked(world, player)).toBe(false);
      expect(world.logs.error).toEqual([]);
    });

    it('the two hours for the result start when the vote has closed', async () => {
      await ready();
      await world.advance(VOTE_WINDOW_MS - MESSAGE_UPDATE_MS);

      await world.advance(VOTE_TIMEOUT_MS - 1);
      expect(match.doc().state).toBe('in_progress');
      await world.advance(1);

      expect(match.doc()).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
    });
  });

  it('a crash during the vote cancels the match; the players are free and nothing is drawn later', async () => {
    await ready();
    await voteMap(match, alice, 'dm_one');

    await world.restartBot({ kill: true });
    await world.advance(VOTE_WINDOW_MS + MESSAGE_UPDATE_MS);

    expect(match.doc()).toMatchObject({ state: 'cancelled', outcome: 'cancelled', map: null });
    expect(match.doc().mapSelection.votes).toEqual([{ player: alice.id, map: 'dm_one' }]);
    expect(match.channel.deleted).toBe(true);
    for (const player of match.players) {
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
    }
    expect(world.logs.error).toEqual([]);
  });

  it('/match_cancel and /match_force_result work during the vote', async () => {
    await ready();
    await voteMap(match, alice, 'dm_one');
    const duel = world.channel('duel-1v1');

    await world.admin().slash('match_force_result', { in: duel, options: { match: match.id, team: 'red' } });

    expect(match.doc()).toMatchObject({ state: 'completed', winningTeam: 1, resultSource: 'forced', map: null });
    expect(world.results()[0]).toMatchObject({
      map: 'undecided',
      mapSelection: { mode: 'vote', votes: [{ player: alice.id, map: 'dm_one' }] },
    });
    await world.advance(CLOSE_DELAY_MS + VOTE_WINDOW_MS);
    expect(match.doc()).toMatchObject({ state: 'closed', map: null });

    const next = await startMapSelection(world, 'duel-1v1', TWO);
    await world.admin().slash('match_cancel', { in: duel, options: { match: next.id } });
    await world.advance(VOTE_WINDOW_MS);

    expect(next.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled', map: null });
    expect(world.results()).toHaveLength(1);
    expect(world.logs.error).toEqual([]);
  });
});

describe('queues with a random map (the default)', () => {
  beforeEach(async () => {
    world = await World.start({ resultsWebhookUrl: 'https://example.test/hook' });
  });

  it('pick the map when the match is created and go from the ready-up straight into the match', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const created = match.doc();

    expect(['ctf_one', 'ctf_two', 'ctf_three']).toContain(created.map);
    expect(created).not.toHaveProperty('mapPool');
    expect(created).not.toHaveProperty('mapSelection');
    expect(match.channel.history[0].embed?.description).toBe(`Map: **${created.map}**`);
    expect(fields(match.players[0].dms()[0]).Map).toBe(created.map);

    await readyUp(world, match);

    expect(match.doc()).toMatchObject({ state: 'in_progress', map: created.map });
    expect(posts(match)).toEqual(['🎮 **Match started!** Good luck and have fun!']);
    expect(match.channel.history[0].embed?.description).toBe(`Map: **${created.map}**`);
    expect(world.matches().map((doc) => doc.state)).toEqual(['in_progress']);
  });

  it('store and send a result without any trace of a map selection', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await vote(match, match.players.slice(0, 3), 'Red Wins');
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

    expect(world.results()[0]).not.toHaveProperty('mapSelection');
    expect(match.doc()).not.toHaveProperty('mapSelection');
    expect(match.doc()).not.toHaveProperty('mapPool');
    expect(Object.keys(world.webhookPosts[0])).toEqual([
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
    expect(fields(world.channel('duel-2v2').history[0])).not.toHaveProperty('Map Selection');
  });

  it('a forged map button does nothing in a match with a random map', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const map = match.doc().map;

    const reply = await staleClick(world, match.players[0], match.channel.history[0], `map_pick_${match.id}_0`);

    expect(reply.content).toBe('The map selection of this match is over!');
    expect(match.doc()).toMatchObject({ state: 'in_progress', map });
  });
});

describe('the production configuration', () => {
  beforeEach(async () => {
    world = await World.start({ gamemodes: 'default' });
  });

  it('shows map bans on every queue with more than one map (and the two-player test queue), random elsewhere', async () => {
    await world.advance(MESSAGE_UPDATE_MS);
    const queues = world
      .textChannels(/./)
      .filter((channel) => channel.history[0]?.embed?.title?.endsWith(' Queue'))
      .map((channel) => [channel.name, fields(channel.history[0])['Map Selection']]);

    expect(queues).toHaveLength(12);
    expect(
      queues
        .filter(([, selection]) => selection !== undefined)
        .map(([name, selection]) => `${name}: ${selection}`)
        .sort(),
    ).toEqual([
      'ctf-2v2: Map bans',
      'gctf-1v1: Map bans',
      'gctf-2v2: Map bans',
      'gctf-3v3: Map bans',
      'ictf-1v1: Map bans',
      'test-2-players: Map bans',
    ]);
  });

  it('a production queue with several maps bans down to one map; one with a single map starts at once', async () => {
    const [alice, bob] = world.players(...TWO);
    await joinQueue(world.channel('gctf-1v1'), [alice, bob]);
    const banned = matchOf(world, alice);
    await readyUp(world, banned);

    expect(banned.doc()).toMatchObject({ state: 'map_selection', map: null });
    expect(banned.doc().mapPool).toHaveLength(4);
    expect(buttonLabels(banned).filter((label) => label.startsWith('Ban '))).toHaveLength(4);
    await world.admin().slash('match_cancel', { in: world.channel('gctf-1v1'), options: { match: banned.id } });

    const [carol, dave] = world.players('carol', 'dave');
    await joinQueue(world.channel('dm-1v1'), [carol, dave]);
    const single = matchOf(world, carol);
    await readyUp(world, single);

    expect(single.doc()).toMatchObject({ state: 'in_progress', map: 'dm1' });
    expect(single.doc()).not.toHaveProperty('mapSelection');
  });

  it('the test queue has a single map, so its matches start without a ban until maps are added', async () => {
    const testQueue = world.channel('test-2-players');
    const [alice, bob] = world.players(...TWO);
    await joinQueue(testQueue, [alice, bob]);
    const single = matchOf(world, alice);
    await readyUp(world, single);

    expect(single.doc()).toMatchObject({ state: 'in_progress', map: 'ctf_test' });
    expect(single.doc()).not.toHaveProperty('mapSelection');

    await world.admin().slash('match_cancel', { in: testQueue, options: { match: single.id } });
    await world.admin().slash('queue_map_add', { in: testQueue, options: { map: 'ctf_second' } });
    await world.admin().slash('queue_map_add', { in: testQueue, options: { map: 'ctf_third' } });
    await joinQueue(testQueue, [alice, bob]);
    const banned = matchOf(world, alice);
    await readyUp(world, banned);

    expect(banned.doc()).toMatchObject({
      state: 'map_selection',
      map: null,
      mapPool: ['ctf_test', 'ctf_second', 'ctf_third'],
    });
    expect(buttonLabels(banned)).toEqual(['Ban ctf_test', 'Ban ctf_second', 'Ban ctf_third', '🔄 Refresh']);
  });
});
