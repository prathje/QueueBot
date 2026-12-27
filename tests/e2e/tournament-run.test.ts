/**
 * Running a tournament end to end on the emulator: check-in, the draft, the encounter runner, results, ratings,
 * forfeits, withdrawals, completion. The restart matrix is in tournament-run-restart.test.ts, the attacks in
 * tournament-run-adversarial.test.ts.
 */
import type { RegistrationEntry } from '../../src/tournament/image';
import { PermissionFlagsBits } from 'discord.js';
import type { TournamentState } from '../../src/tournament/types';
import { EmulatedTextChannel, ScriptedPlayer, World } from '../emulator';
import {
  banUntilDecided,
  isBlocked,
  joinQueue,
  mapSelectionGamemodes,
  matchOf,
  MESSAGE_UPDATE_MS,
  penaltyOf,
} from './helpers';
import { appoint, fillOpenPlace, placeQuestion } from './council_helpers';
import {
  activeTournament,
  checkIn,
  CLOSE_MS,
  coreState,
  councilChannel,
  councilNotes,
  createTournament,
  dmTexts,
  enrol,
  lastTournament,
  liveMatches,
  liveMatchOf,
  MINUTE,
  passStart,
  playMatch,
  playToEnd,
  queueBlockOf,
  readyMatch,
  runTournament,
  service,
  startNow,
  statusFields,
  statusMessage,
  TICK_MS,
  TOURNAMENT_READY_MS,
  voteWinner,
  weeklyChannel,
} from './tournament_helpers';

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const contents = (channel: EmulatedTextChannel): string[] => channel.history.map((message) => message.content);
const eventTypes = (world: World): string[] => lastTournament(world).events.map((event) => event.type);
const count = (world: World, type: string): number => eventTypes(world).filter((found) => found === type).length;
const teamOf = (state: TournamentState, player: ScriptedPlayer) =>
  state.teams.find((team) => team.players.includes(player.id));
const matchCategories = (world: World): string[] =>
  world
    .channels()
    .filter((channel) => channel.type === 4 && channel.name === 'Test Cup')
    .map((channel) => channel.id);
/** The ephemeral confirm step of the Withdraw button, then the confirmation. */
async function withdrawFromRun(world: World, player: ScriptedPlayer): Promise<string> {
  const asked = await player.click(statusMessage(world), 'Withdraw');
  if (!asked.message || asked.message.buttons.length === 0) return asked.content;
  const done = await player.click(asked.message, 'Yes, withdraw me');
  await world.settle();
  return done.content;
}

describe('a rated 2v2 tournament with 8 players', () => {
  let world: World;
  let players: ScriptedPlayer[];

  beforeEach(async () => {
    world = await World.start({ resultsWebhookUrl: 'https://example.invalid/hook' });
    players = world.players(...names(8));
  });

  afterEach(() => world.dispose());

  it('drafts four teams at the start, announces them and pairs the first round', async () => {
    await runTournament(world, players);

    const stored = activeTournament(world);
    const state = coreState(stored);
    expect(stored.meta.phase).toBe('running');
    expect(stored.record.phase).toBe('running');
    expect(eventTypes(world)).toEqual(['teamsFinalised', 'layoutFrozen', 'roundPaired']);
    expect(state.teams).toHaveLength(4);
    expect(state.teams.flatMap((team) => team.players).sort()).toEqual(players.map((player) => player.id).sort());
    expect(state.standby).toEqual([]);
    // Named after their players.
    for (const team of state.teams) {
      expect(team.name).toBe(team.players.map((id) => world.playerById(id).name).join(' & '));
    }

    const weekly = contents(weeklyChannel(world));
    const started = weekly.findIndex((content) => content.startsWith('▶️ **Test Cup has started** with 4 teams:'));
    const round = weekly.findIndex((content) => content.startsWith('▶️ **Round 1 of 3** of Test Cup:'));
    expect(started).toBeGreaterThan(-1);
    expect(round).toBeGreaterThan(-1);
    // The teams were announced before the round.
    expect(started).toBeLessThan(round);
    for (const player of players) {
      expect(dmTexts(player).some((text) => text.startsWith('▶️ **Test Cup** has started. You play in'))).toBe(true);
    }
  });

  it('creates one match per encounter in its own category, named after the tournament, Red is team A', async () => {
    await runTournament(world, players);

    const state = coreState(activeTournament(world));
    const matches = liveMatches(world);
    expect(matches).toHaveLength(2);
    const [categoryId] = matchCategories(world);
    expect(activeTournament(world).meta.channels.matchCategoryId).toBe(categoryId);
    expect(matches.map((match) => match.channel.name)).toEqual(['duel-test-cup-r1-m1', 'duel-test-cup-r1-m2']);
    for (const match of matches) {
      const encounter = state.encounters[match.encounterId];
      const teamA = state.teams.find((team) => team.id === encounter.teamA)!;
      const teamB = state.teams.find((team) => team.id === encounter.teamB)!;
      expect(match.channel.parentId).toBe(categoryId);
      expect(match.red.map((player) => player.id)).toEqual(teamA.players);
      expect(match.blue.map((player) => player.id)).toEqual(teamB.players);
      expect(match.doc()).toMatchObject({
        tournamentId: activeTournament(world).record.id,
        encounterId: encounter.id,
        gameNumber: 1,
        queueId: `tournament:${activeTournament(world).record.id}`,
      });
      const voices = world
        .voiceChannels(/./, world.category('Test Cup'))
        .filter((voice) => [match.doc().discordVoiceChannel1Id, match.doc().discordVoiceChannel2Id].includes(voice.id));
      expect(voices.map((voice) => voice.name).sort()).toEqual(
        [
          `Test Cup R1 M${match.encounterId.slice(-1)} ${teamA.name}`,
          `Test Cup R1 M${match.encounterId.slice(-1)} ${teamB.name}`,
        ].sort(),
      );
      // The team names are on the match message; nobody can cancel a tournament game.
      const labels = match.channel.history.flatMap((message) => message.buttons.map((button) => button.label));
      expect(labels).toContain('Ready Up!');
      expect(labels).not.toContain('Cancel Match');
      expect(JSON.stringify(match.channel.history.map((message) => message.embeds))).toContain(teamA.name);
      for (const player of match.players) {
        expect(player.canSee(match.channel)).toBe(true);
        expect(dmTexts(player).some((text) => text.includes(`<#${match.channel.id}>`))).toBe(true);
        expect(world.playerDoc(player)?.currentMatch).toBe(match.id);
      }
    }
    // The round is announced with links to the match channels.
    const round = contents(weeklyChannel(world)).find((content) => content.startsWith('▶️ **Round 1 of 3**'))!;
    for (const match of matches) expect(round).toContain(`<#${match.channel.id}>`);
  });

  it('lets the council (and only it) into every match channel, and follows the council as it changes', async () => {
    const judge = world.player('judge');
    const outsider = world.player('outsider');
    world.discord.setOverwriteManually(councilChannel(world), judge.user, { allow: PermissionFlagsBits.ViewChannel });
    await runTournament(world, players);

    for (const match of liveMatches(world)) {
      expect(judge.canSee(match.channel)).toBe(true);
      expect(outsider.canSee(match.channel)).toBe(false);
      expect(world.admin().canSee(match.channel)).toBe(true);
      for (const id of [match.doc().discordVoiceChannel1Id, match.doc().discordVoiceChannel2Id]) {
        const voice = world.voiceChannels().find((candidate) => candidate.id === id)!;
        expect(voice.connectableBy(judge.user)).toBe(true);
        expect(voice.connectableBy(outsider.user)).toBe(false);
      }
    }

    // A new council member gets in with the next tick; one who left loses the access.
    world.discord.setOverwriteManually(councilChannel(world), outsider.user, {
      allow: PermissionFlagsBits.ViewChannel,
    });
    world.discord.removeOverwriteManually(councilChannel(world), judge.user);
    await world.advance(TICK_MS);
    for (const match of liveMatches(world)) {
      expect(outsider.canSee(match.channel)).toBe(true);
      expect(judge.canSee(match.channel)).toBe(false);
      for (const player of match.players) expect(player.canSee(match.channel)).toBe(true);
    }
  });

  it('the council gets into matches that are made later, and in by a role; whoever is taken out of it loses all of that', async () => {
    const [byRole, ousted, late] = [world.player('byRole'), world.player('ousted'), world.player('late')];
    const role = world.discord.guild.addRole('referees', 0n);
    for (const member of [byRole, ousted]) member.member!.roles.cache.set(role.id, role);
    const { ViewChannel } = PermissionFlagsBits;
    world.discord.setOverwriteManually(councilChannel(world), role, { allow: ViewChannel });
    await runTournament(world, players, { options: { rated: false } });
    // In the middle of a game somebody joins the council, and somebody is taken out although their role stays in.
    for (const match of liveMatches(world)) await readyMatch(world, match);
    expect(ousted.canSee(liveMatches(world)[0].channel)).toBe(true);
    world.discord.setOverwriteManually(councilChannel(world), late.user, { allow: ViewChannel });
    world.discord.setOverwriteManually(councilChannel(world), ousted.user, { deny: ViewChannel });
    await world.advance(TICK_MS);
    const check = (): void => {
      for (const match of liveMatches(world)) {
        expect([byRole, late, ousted].map((member) => member.canSee(match.channel))).toEqual([true, true, false]);
        for (const id of [match.doc().discordVoiceChannel1Id, match.doc().discordVoiceChannel2Id]) {
          const voice = world.voiceChannels().find((candidate) => candidate.id === id)!;
          expect([byRole, late, ousted].map((member) => voice.connectableBy(member.user))).toEqual([true, true, false]);
        }
      }
    };
    expect(liveMatches(world)).toHaveLength(2);
    check();
    const old = liveMatches(world).map((match) => match.id);
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + 5 * MINUTE + TICK_MS);
    expect(liveMatches(world)).toHaveLength(2);
    expect(liveMatches(world).filter((match) => old.includes(match.id))).toEqual([]);
    check();
  });

  it('keeps the players out of the queues while it runs: they are taken out at the start and cannot join', async () => {
    const queue = world.channel('duel-1v1');
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    // p1 waits in a queue when the tournament starts.
    await joinQueue(queue, [players[0]]);
    expect(world.playerDoc(players[0])?.currentQueues).toEqual(['duel_1v1']);
    await passStart(world);

    expect(world.playerDoc(players[0])?.currentQueues).toEqual([]);
    for (const player of players) expect(queueBlockOf(world, player)).toMatchObject({ tournamentName: 'Test Cup' });
    // In a match they are refused as ever; between their matches the tournament itself keeps them out.
    expect((await players[0].clickIn(queue, 'Join Queue')).content).toBe('You are already in a match!');
    await playMatch(world, liveMatchOf(world, players[0]), 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    expect(world.playerDoc(players[0])?.currentMatch ?? null).toBeNull();
    const reply = await players[0].clickIn(queue, 'Join Queue');
    expect(reply.content).toContain('Test Cup');
    expect(reply.content).toMatch(/tournament/i);
    expect(world.playerDoc(players[0])?.currentQueues).toEqual([]);
    // Somebody who does not play is not affected.
    const other = world.player('other');
    await other.clickIn(queue, 'Join Queue');
    expect(world.playerDoc(other)?.currentQueues).toEqual(['duel_1v1']);
  });

  it('plays three rounds and a best-of-three final to the end: standings, ratings, posts, clean-up', async () => {
    await runTournament(world, players);
    const tournamentId = activeTournament(world).record.id;
    const [categoryId] = matchCategories(world);

    const played = await playToEnd(world);

    const done = lastTournament(world);
    const state = coreState(done);
    expect(done.record.status).toBe('completed');
    expect(done.meta.phase).toBe('completed');
    // 3 rounds of 2 encounters and a final that Red (team A) wins 2:0.
    expect(played).toBe(8);
    expect(count(world, 'roundPaired')).toBe(3);
    expect(count(world, 'finalPaired')).toBe(1);
    expect(count(world, 'gameReported')).toBe(8);
    expect(state.final?.encounterId).toBeDefined();
    const final = state.encounters[state.final!.encounterId];
    expect(final.games.map((game) => game.result?.winner)).toEqual(['A', 'A']);

    // Every game is a stored result of the gamemode, with the tournament context, and went to the webhook.
    const results = world.results({ tournamentId });
    expect(results).toHaveLength(8);
    for (const result of results) {
      expect(result.gamemodeId).toBe('duel');
      expect(result.rated).toBeUndefined();
      expect(result.encounterId).toMatch(new RegExp(`^${tournamentId}:`));
    }
    expect(world.webhookPosts).toHaveLength(8);
    expect(world.webhookPosts.every((post) => post.server === 'tournament')).toBe(true);
    // Ratings changed like after queue matches: one row per player and game.
    expect(world.ratings()).toHaveLength(8 * 4);
    const champion = state.teams.find((team) => team.id === final.teamA)!;
    const leaderboard = JSON.stringify(world.channel('duel-leaderboard').history.map((message) => message.embeds));
    for (const id of champion.players) expect(leaderboard).toContain(id);

    // The ranking is posted in the weekly channel, the results channel and the LFG channel, without a ping.
    for (const channel of ['duel-weekly', 'duel-results', 'duel-lfg']) {
      const post = world
        .channel(channel)
        .history.find((message) => message.content.startsWith('🏁 **Test Cup is over.**'));
      expect(post).toBeDefined();
      expect(post!.content).toContain(`🥇 **${champion.name}**`);
    }
    for (const player of players) {
      expect(dmTexts(player).some((text) => text.startsWith('🏁 **Test Cup** is over'))).toBe(true);
    }
    // The status message shows the final state and has no buttons left.
    const status = weeklyChannel(world).history.find((message) => message.id === done.meta.statusMessageId)!;
    expect(status.embed?.description).toContain('🏁 Completed');
    expect(status.buttons).toEqual([]);
    expect(status.embed?.fields.map((field) => field.name)).toContain('Final ranking');

    // The match category and everything in it is gone, the players are free again.
    expect(world.channels().some((channel) => channel.id === categoryId)).toBe(false);
    expect(matchCategories(world)).toEqual([]);
    expect(done.meta.channels.matchCategoryId).toBeNull();
    expect(service(world).getRunner().liveMatches()).toEqual([]);
    for (const player of players) {
      expect(queueBlockOf(world, player)).toBeNull();
      expect(world.playerDoc(player)?.currentMatch ?? null).toBeNull();
    }
    await players[0].clickIn(world.channel('duel-1v1'), 'Join Queue');
    expect(world.playerDoc(players[0])?.currentQueues).toEqual(['duel_1v1']);
  });

  it('shows the standings, the rounds and what each player has to do while it runs', async () => {
    await runTournament(world, players);
    const [first] = liveMatches(world);
    await playMatch(world, first, 'red');
    await world.advance(MESSAGE_UPDATE_MS);

    const status = statusMessage(world);
    expect(status.embed?.description).toContain('▶️ Running');
    expect(status.embed?.description).toContain('**Now:** round 1 of 3.');
    // The standings and the rounds are in the picture.
    expect(status.fileNames).toEqual(['tournament.png']);
    expect(status.embed?.description).not.toContain('```');
    expect(status.embed?.description).toContain('**Expected end:**');
    expect(status.buttons.map((button) => button.label)).toEqual(['My match', 'Withdraw', '🔄 Refresh']);

    const waiting = await first.red[0].click(status, 'My match');
    expect(waiting.ephemeral).toBe(true);
    expect(waiting.content).toMatch(/done for this round|Wait for the next pairing/);
    const second = liveMatches(world)[0];
    const playing = await second.blue[0].click(status, 'My match');
    expect(playing.content).toContain(`<#${second.channel.id}>`);
    expect(playing.content).toContain('as Blue');
    const stranger = await world.player('stranger').click(status, 'My match');
    expect(stranger.content).toBe('You are not playing in this tournament.');
  });

  it('honours the break between the rounds: the next round is paired at once but its matches wait', async () => {
    await runTournament(world, players);
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);

    expect(count(world, 'roundPaired')).toBe(2);
    expect(liveMatches(world)).toEqual([]);
    const action = await players[0].click(statusMessage(world), 'My match');
    expect(action.content).toMatch(/^Break\. Your next match/);
    expect(statusMessage(world).embed?.description).toContain('**Now:** break.');

    await world.advance(5 * MINUTE + TICK_MS);
    expect(liveMatches(world).map((match) => match.channel.name)).toEqual([
      'duel-test-cup-r2-m1',
      'duel-test-cup-r2-m2',
    ]);
  });
});

describe('other formats', () => {
  let world: World;

  afterEach(() => world.dispose());

  it('runs a 1v1 with 9 players: an odd number means byes, nobody plays twice at a time', async () => {
    world = await World.start();
    const players = world.players(...names(9));
    await runTournament(world, players, { options: { team_size: 1, rated: false } });

    const state = coreState(activeTournament(world));
    expect(state.teams).toHaveLength(9);
    expect(liveMatches(world)).toHaveLength(4);
    expect(liveMatches(world).every((match) => match.players.length === 2)).toBe(true);
    const bye = Object.values(state.encounters).find((encounter) => encounter.teamB === null)!;
    expect(bye).toBeDefined();
    const idle = world.playerById(state.teams.find((team) => team.id === bye.teamA)!.players[0]);
    expect((await idle.click(statusMessage(world), 'My match')).content).toContain('has a bye in round 1');
    expect(contents(weeklyChannel(world)).find((content) => content.startsWith('▶️ **Round 1'))).toContain(
      'has a bye.',
    );

    await playToEnd(world);
    const done = lastTournament(world);
    const final = coreState(done);
    expect(done.record.status).toBe('completed');
    expect(final.layout?.plan.format).toBe('swiss');
    expect(final.rounds).toHaveLength(final.layout!.plan.rounds);
    // Everybody had at most one bye.
    for (const team of final.teams) {
      const byes = Object.values(final.encounters).filter(
        (encounter) => encounter.teamA === team.id && encounter.teamB === null,
      );
      expect(byes.length).toBeLessThanOrEqual(1);
    }
    expect(world.results({ tournamentId: done.record.id }).every((result) => result.rated === false)).toBe(true);
  });

  it('runs a 2v2 with 16 players: eight teams, Swiss rounds and a final, with random results', async () => {
    world = await World.start({ seed: 7 });
    const players = world.players(...names(16));
    await runTournament(world, players, { options: { team_size: 2, rated: false } });

    let seed = 12345;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const played = await playToEnd(world, () => (random() < 0.5 ? 'red' : 'blue'));

    const done = lastTournament(world);
    const state = coreState(done);
    expect(done.record.status).toBe('completed');
    expect(state.teams).toHaveLength(8);
    expect(state.layout?.plan.format).toBe('swiss');
    expect(state.rounds).toHaveLength(4);
    // Four rounds of four encounters and a final of two or three games.
    expect(played).toBeGreaterThanOrEqual(18);
    expect(played).toBeLessThanOrEqual(19);
    expect(count(world, 'gameReported')).toBe(played);
    // Nobody met the same opponent twice in the rounds.
    const pairs = state.rounds.flatMap((round) =>
      round.encounterIds.map((id) => [state.encounters[id].teamA, state.encounters[id].teamB].sort().join('|')),
    );
    expect(new Set(pairs).size).toBe(pairs.length);
    const final = state.encounters[state.final!.encounterId];
    const ranking = contents(weeklyChannel(world)).find((content) => content.startsWith('🏁'))!;
    const games = final.games.filter((game) => game.result);
    const winsA = games.filter((game) => game.result?.winner === 'A').length;
    const winner = state.teams.find((team) => team.id === (winsA === 2 ? final.teamA : final.teamB))!;
    expect(ranking).toContain(`🥇 **${winner.name}**`);
    expect(matchCategories(world)).toEqual([]);
  });

  it('bans the map inside a tournament game when the queue of that size bans', async () => {
    world = await World.start({ gamemodes: mapSelectionGamemodes() });
    const players = world.players(...names(8));
    await runTournament(world, players, { options: { team_size: 2, rated: false } });

    const [match] = liveMatches(world);
    for (const player of match.players) await player.clickIn(match.channel, 'Ready Up!');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(match.doc().state).toBe('map_selection');
    expect(match.doc().mapPool).toHaveLength(5);
    // Red (team A) bans first, as the queue is set up; somebody of the other team cannot ban out of turn.
    const pool: string[] = match.doc().mapPool;
    const early = await match.blue[0].clickIn(match.channel, `Ban ${pool[0]}`);
    expect(match.doc().mapSelection.bans).toEqual([]);
    expect(early.ephemeral).toBe(true);

    await banUntilDecided(world, match);
    expect(match.doc().state).toBe('in_progress');
    expect(pool).toContain(match.doc().map);
    expect(match.doc().mapSelection.bans).toHaveLength(4);
    await voteWinner(world, match, 'blue');
    expect(world.results({ matchId: match.id })[0]).toMatchObject({ winningTeam: 2, map: match.doc().map });
    expect(coreState(activeTournament(world)).encounters[match.encounterId].games[0].result?.winner).toBe('B');
  });
});

describe('an unrated tournament', () => {
  let world: World;

  beforeEach(async () => {
    world = await World.start({ resultsWebhookUrl: 'https://example.invalid/hook' });
  });

  afterEach(() => world.dispose());

  it('leaves the ratings and the leaderboard untouched, also after the ratings are computed again', async () => {
    // A queue match first, so that there are ratings to keep.
    const [a, b] = world.players('p1', 'p2');
    await joinQueue(world.channel('duel-1v1'), [a, b]);
    const queueMatch = matchOf(world, a);
    await playMatch(world, queueMatch, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    const before = JSON.stringify(world.ratings());
    const board = (): string =>
      JSON.stringify(world.channel('duel-leaderboard').history.map((message) => message.embed?.fields));
    const leaderboardBefore = board();
    expect(world.ratings()).toHaveLength(2);

    const players = world.players(...names(8));
    await runTournament(world, players, { options: { rated: false } });
    await playToEnd(world);

    const done = lastTournament(world);
    expect(done.record.status).toBe('completed');
    const results = world.results({ tournamentId: done.record.id });
    expect(results).toHaveLength(8);
    expect(results.every((result) => result.rated === false)).toBe(true);
    expect(JSON.stringify(world.ratings())).toBe(before);
    expect(board()).toBe(leaderboardBefore);
    // The webhook says so; the queue result is exactly as it always was.
    expect(world.webhookPosts).toHaveLength(9);
    expect(world.webhookPosts[0]).not.toHaveProperty('rated');
    expect(world.results({ matchId: queueMatch.id })[0]).not.toHaveProperty('rated');
    expect(world.webhookPosts.slice(1).every((post) => post.rated === false && post.server === 'tournament')).toBe(
      true,
    );

    const gamemode = world.bot!.getGamemodes()[0];
    await gamemode.getRatingService().recomputeRatings();
    const strip = (rows: Array<Record<string, unknown>>) =>
      rows
        .map(({ _id, createdAt, updatedAt, ...rest }) => rest)
        .sort((x, y) => String(x.player).localeCompare(String(y.player)));
    expect(strip(JSON.parse(JSON.stringify(world.ratings())))).toEqual(strip(JSON.parse(before)));
  });
});

describe('check-in', () => {
  let world: World;

  beforeEach(async () => {
    world = await World.start();
  });

  afterEach(() => world.dispose());

  it('is a button for enrolled and waitlisted players, and can be undone', async () => {
    const players = world.players(...names(4));
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    await startNow(world);

    const [alice] = players;
    expect((await alice.click(statusMessage(world), 'Check in')).content).toMatch(
      /^✅ You are checked in for \*\*Test Cup\*\*/,
    );
    expect((await alice.click(statusMessage(world), 'Check in')).content).toBe(
      'You are already checked in for **Test Cup**.',
    );
    await world.advance(MESSAGE_UPDATE_MS);
    expect(statusMessage(world).embed?.description).toContain('**Checked in:** 1 of 4');
    // Who it was is in the picture.
    await world.advance(3000);
    expect(world.images.registrations.at(-1)?.enrolled.map((entry) => (entry as RegistrationEntry).checkedIn)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect((await alice.click(statusMessage(world), 'Undo check-in')).content).toMatch(
      /^Your check-in for \*\*Test Cup\*\* is undone/,
    );
    expect((await alice.click(statusMessage(world), 'Undo check-in')).content).toBe('You are not checked in.');
    expect(activeTournament(world).meta.enrolments[alice.id].checkedInAt).toBeUndefined();
    // Somebody who is not signed up has nothing to check in.
    expect((await world.player('stranger').click(statusMessage(world), 'Check in')).content).toBe(
      'You are not signed up for this tournament. Press Enrol first, then Check in.',
    );
  });

  it('drops who did not check in, fills the places from the waitlist in list order, and puts the rest on standby', async () => {
    // Teams of two: p1..p8 are on the list, late1..late3 sign up during check-in.
    const players = world.players(...names(8));
    const late = world.players('late1', 'late2', 'late3');
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, players);
    await startNow(world);
    await enrol(world, late);
    // p2 and p5 do not show up; the late ones do.
    const present = [...players.filter((player) => !['p2', 'p5'].includes(player.name)), ...late];
    await checkIn(world, present);
    await passStart(world);

    const stored = activeTournament(world);
    const state = coreState(stored);
    expect(stored.meta.phase).toBe('running');
    // Nine checked in: four teams of the first eight in list order, the ninth is on standby.
    const drafted = state.teams
      .flatMap((team) => team.players)
      .map((id) => world.playerById(id).name)
      .sort();
    expect(drafted).toEqual(['late1', 'late2', 'p1', 'p3', 'p4', 'p6', 'p7', 'p8']);
    expect(state.standby.map((id) => world.playerById(id).name)).toEqual(['late3']);
    expect(state.noShows.map((noShow) => [noShow.kind, world.playerById(noShow.playerId!).name])).toEqual([
      ['missedCheckIn', 'p2'],
      ['missedCheckIn', 'p5'],
    ]);
    // Recorded only: no queue penalty, and they are free to queue.
    for (const name of ['p2', 'p5']) {
      const player = world.player(name);
      expect(dmTexts(player)).toContain('**Test Cup** has started without you: you did not check in.');
      expect(isBlocked(world, player)).toBe(false);
      expect(penaltyOf(world, player).misses).toBe(0);
      expect(queueBlockOf(world, player)).toBeNull();
    }
    expect(dmTexts(late[2]).some((text) => text.includes('You are on **standby** (place 1)'))).toBe(true);
    expect(queueBlockOf(world, late[2])).not.toBeNull();
    const announcement = contents(weeklyChannel(world)).find((content) => content.includes('has started'))!;
    expect(announcement).toContain(`Standby: <@${late[2].id}>`);
    expect(announcement).toContain(`Not checked in (out): <@${world.player('p2').id}> <@${world.player('p5').id}>`);
  });

  it('cancels the tournament when fewer than four teams checked in, and says so everywhere', async () => {
    const players = world.players(...names(8));
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players.slice(0, 7));
    await passStart(world);

    const stored = lastTournament(world);
    expect(stored.record.status).toBe('cancelled');
    expect(stored.meta.cancellation).toMatchObject({
      by: 'system',
      reason: 'Only 3 teams checked in; at least 4 teams of 2 are needed.',
    });
    expect(eventTypes(world)).toEqual(['tournamentCancelled']);
    for (const channel of ['duel-weekly', 'duel-lfg']) {
      expect(contents(world.channel(channel)).some((content) => content.includes('Only 3 teams checked in'))).toBe(
        true,
      );
    }
    for (const player of players) {
      expect(dmTexts(player).some((text) => text.includes('Only 3 teams checked in'))).toBe(true);
      expect(queueBlockOf(world, player)).toBeNull();
    }
    expect(matchCategories(world)).toEqual([]);
  });

  it('is opened at once by /tournament_start_now, which only an administrator can use, and only before the start', async () => {
    const players = world.players(...names(4));
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    const before = Date.now();

    const refused = await players[0].slash('tournament_start_now', { in: weeklyChannel(world), force: true });
    expect(refused.content).toBe('You need to be an administrator to use this command.');
    expect(activeTournament(world).meta.phase).toBe('registration');

    const reply = await startNow(world, 3);
    expect(reply.ephemeral).toBe(true);
    expect(reply.content).toContain('**Test Cup** now starts');
    const { meta } = activeTournament(world);
    expect(meta.phase).toBe('checkin');
    expect(meta.startAt).toBe(before + 3 * MINUTE);
    expect(meta.checkinOpensAt).toBeLessThanOrEqual(before);
    expect(contents(weeklyChannel(world)).some((content) => content.startsWith('⏩ **Test Cup** now starts'))).toBe(
      true,
    );

    await checkIn(world, players);
    await passStart(world, 3);
    expect(activeTournament(world).meta.phase).toBe('running');
    expect((await startNow(world)).content).toBe('**Test Cup** has started already (phase: running).');
  });
});

describe('a player who is still in a queue match at the start', () => {
  let world: World;

  afterEach(() => world.dispose());

  it('is admitted; the encounter waits until they are free, and then gets its match', async () => {
    world = await World.start();
    const players = world.players(...names(4));
    const other = world.player('other');
    await createTournament(world, { name: 'Test Cup', team_size: 1, rated: false });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    await joinQueue(world.channel('duel-1v1'), [players[0], other]);
    const queueMatch = matchOf(world, players[0]);
    await readyMatch(world, queueMatch);
    await passStart(world);

    // One encounter runs, the one of p1 waits.
    expect(coreState(activeTournament(world)).teams).toHaveLength(4);
    expect(liveMatches(world)).toHaveLength(1);
    expect(liveMatches(world)[0].players).not.toContain(players[0]);
    expect((await players[0].click(statusMessage(world), 'My match')).content).toContain('being set up');

    await voteWinner(world, queueMatch, 'red');
    // The queue match closes; the next tick finds the player free.
    await world.advance(CLOSE_MS + TICK_MS);
    expect(liveMatches(world)).toHaveLength(2);
    expect(liveMatchOf(world, players[0]).players).toContain(players[0]);
    expect(coreState(activeTournament(world)).noShows).toEqual([]);
  });

  it('forfeits when they are still busy after the time of a ready-up', async () => {
    world = await World.start();
    const players = world.players(...names(4));
    const other = world.player('other');
    await createTournament(world, { name: 'Test Cup', team_size: 1, rated: false });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    await joinQueue(world.channel('duel-1v1'), [players[0], other]);
    const queueMatch = matchOf(world, players[0]);
    await readyMatch(world, queueMatch);
    await passStart(world);
    // The other encounter is played meanwhile.
    for (const player of liveMatches(world)[0].players)
      await player.clickIn(liveMatches(world)[0].channel, 'Ready Up!');
    await world.advance(TOURNAMENT_READY_MS + TICK_MS);

    const state = coreState(activeTournament(world));
    const team = teamOf(state, players[0])!;
    const encounter = Object.values(state.encounters).find((found) => [found.teamA, found.teamB].includes(team.id))!;
    expect(encounter.forfeit).toMatchObject({ by: encounter.teamA === team.id ? 'A' : 'B' });
    expect(state.noShows).toMatchObject([{ kind: 'missedReadyUp', playerId: players[0].id }]);
    expect(councilNotes(world).some((content) => content.includes('still in another match'))).toBe(true);
    // The queue match is untouched.
    expect(queueMatch.doc().state).toBe('in_progress');
  });
});

describe('timeouts in a tournament game', () => {
  let world: World;
  let players: ScriptedPlayer[];

  beforeEach(async () => {
    world = await World.start();
    players = world.players(...names(8));
    await runTournament(world, players, { options: { rated: false } });
  });

  afterEach(() => world.dispose());

  it('forfeits the encounter for the team with a player who did not ready up: a walkover, no queue penalty', async () => {
    const [match, other] = liveMatches(world);
    const lazy = match.blue[0];
    await readyMatch(world, other);
    for (const player of match.players.filter((candidate) => candidate !== lazy)) {
      await player.clickIn(match.channel, 'Ready Up!');
    }
    // Still open after the queue's three minutes; over after five.
    await world.advance(3 * MINUTE + TICK_MS);
    expect(match.doc().state).toBe('ready_up');
    await world.advance(2 * MINUTE);

    const state = coreState(activeTournament(world));
    const encounter = state.encounters[match.encounterId];
    expect(encounter.forfeit).toMatchObject({ by: 'B' });
    expect(state.noShows).toMatchObject([{ kind: 'missedReadyUp', playerId: lazy.id, encounterId: match.encounterId }]);
    expect(world.results({ matchId: match.id })).toEqual([]);
    expect(penaltyOf(world, lazy).misses).toBe(0);
    expect(isBlocked(world, lazy)).toBe(false);
    const council = councilNotes(world);
    expect(council).toHaveLength(2);
    expect(council[1]).toContain('has missed 1 of at most 2 ready-ups');
    expect(council[0]).toContain('Ready-up timed out');
    expect(council[0]).toContain(`<@${lazy.id}>`);
    expect(council[0]).toContain('forfeits');
    // Cancelled matches are not posted to the results channel.
    expect(world.channel('duel-results').history).toEqual([]);
    // The other encounter is untouched and the tournament goes on once it is played.
    expect(other.doc().state).toBe('in_progress');
    await voteWinner(world, other, 'red');
    await world.advance(CLOSE_MS);
    expect(count(world, 'roundPaired')).toBe(2);
  });

  it('is a double forfeit when both teams have a player who did not ready up', async () => {
    const [match, other] = liveMatches(world);
    await readyMatch(world, other);
    await match.red[0].clickIn(match.channel, 'Ready Up!');
    await match.blue[0].clickIn(match.channel, 'Ready Up!');
    await world.advance(TOURNAMENT_READY_MS + 1000);

    const state = coreState(activeTournament(world));
    expect(state.encounters[match.encounterId].forfeit).toMatchObject({ by: 'both' });
    expect(state.noShows.map((noShow) => noShow.playerId).sort()).toEqual([match.red[1].id, match.blue[1].id].sort());
    expect(councilNotes(world)[0]).toContain('Both teams forfeit');
  });

  it('with onReadyTimeout "council" the match waits, the council is told, and an administrator decides', async () => {
    await world.dispose();
    world = await World.start({
      gamemodes: [
        {
          id: 'duel',
          pingRole: 'duel-lfg',
          displayName: 'Duel Arena',
          queues: [
            {
              id: 'duel_2v2',
              displayName: 'Duel 2v2',
              mapPool: ['ctf_one'],
              playerCount: 4,
              matchmakingAlgorithm: 'fair teams',
            },
          ],
          tournament: { settings: { base: { extra: { onReadyTimeout: 'council' } } } },
        },
      ],
    });
    players = world.players(...names(8));
    await runTournament(world, players, { options: { rated: false } });
    const [match, other] = liveMatches(world);
    await readyMatch(world, other);
    const lazy = match.red[1];
    for (const player of match.players.filter((candidate) => candidate !== lazy)) {
      await player.clickIn(match.channel, 'Ready Up!');
    }
    await world.advance(TOURNAMENT_READY_MS + TICK_MS);

    expect(match.doc().state).toBe('ready_up');
    let state = coreState(activeTournament(world));
    expect(state.encounters[match.encounterId].forfeit).toBeFalsy();
    expect(state.noShows).toMatchObject([{ kind: 'missedReadyUp', playerId: lazy.id }]);
    const council = councilNotes(world);
    expect(council).toHaveLength(1);
    expect(council[0]).toContain(`<#${match.channel.id}>`);
    expect(council[0]).toContain('/match_force_result');
    // Not told again by later ticks.
    await world.advance(5 * TICK_MS);
    expect(councilNotes(world)).toHaveLength(1);

    const reply = await world.admin().slash('match_force_result', {
      in: weeklyChannel(world),
      options: { match: match.id.slice(0, 8), team: 'blue', reason: 'no show' },
    });
    await world.settle();
    expect(reply.content).toContain('the result has been set');
    state = coreState(activeTournament(world));
    expect(state.encounters[match.encounterId].games[0].result).toMatchObject({ winner: 'B' });
    expect(lastTournament(world).events.find((event) => event.type === 'gameReported')).toMatchObject({
      actor: world.admin().id,
      role: 'council',
      winner: 'B',
    });
  });

  it('keeps a game without a result open after the map time and the grace, reminds the council, and takes a forced result', async () => {
    const [match, other] = liveMatches(world);
    await playMatch(world, other, 'red');
    await readyMatch(world, match);
    // Each team claims the win: no majority.
    for (const player of match.red) await player.clickIn(match.channel, 'Red Wins');
    for (const player of match.blue) await player.clickIn(match.channel, 'Blue Wins');
    await world.advance(14 * MINUTE);
    // Only the result of the other match so far.
    expect(councilNotes(world)).toEqual([expect.stringContaining('wins against')]);
    await world.advance(1 * MINUTE + TICK_MS);

    expect(match.doc().state).toBe('in_progress');
    let council = councilNotes(world);
    expect(council).toHaveLength(2);
    expect(council[1]).toContain('has no result although its time is up');
    expect(council[1]).toContain(`<#${match.channel.id}>`);
    await world.advance(5 * 60 * MINUTE);
    // Never cancelled by the clock; the council is reminded six times and then left alone.
    expect(match.doc().state).toBe('in_progress');
    expect(councilNotes(world)).toHaveLength(8);

    const reply = await world.admin().slash('match_force_result', {
      in: weeklyChannel(world),
      options: { match: match.id.slice(0, 8), team: 'red' },
    });
    await world.settle();
    expect(reply.content).toContain('(tournament)');
    const state = coreState(activeTournament(world));
    expect(state.encounters[match.encounterId].games[0]).toMatchObject({ matchId: match.id, result: { winner: 'A' } });
    expect(world.results({ matchId: match.id })[0]).toMatchObject({
      resultSource: 'forced',
      winningTeam: 1,
      rated: false,
    });
    council = councilNotes(world);
    expect(council).toHaveLength(9);
    expect(council[8]).toContain('was set by the council');
    expect(council[8]).toContain('Votes: Red 2, Blue 2');
  });

  it('starts the game again with a new match when an administrator cancels the match', async () => {
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const reply = await world.admin().slash('match_cancel', {
      in: weeklyChannel(world),
      options: { match: match.id.slice(0, 8) },
    });
    await world.advance(MESSAGE_UPDATE_MS);

    expect(reply.content).toContain('has been cancelled');
    const again = liveMatchOf(world, match.players[0]);
    expect(again.id).not.toBe(match.id);
    expect(again).toMatchObject({ encounterId: match.encounterId, gameNumber: 1 });
    expect(count(world, 'gameReported')).toBe(0);
    expect(coreState(activeTournament(world)).encounters[match.encounterId].forfeit).toBeFalsy();
  });
});

describe('withdrawing while the tournament runs', () => {
  let world: World;

  beforeEach(async () => {
    world = await World.start();
  });

  afterEach(() => world.dispose());

  it('asks first, and does nothing without the confirmation', async () => {
    const players = world.players(...names(8));
    await runTournament(world, players, { options: { rated: false } });

    const asked = await players[0].click(statusMessage(world), 'Withdraw');
    expect(asked.ephemeral).toBe(true);
    expect(asked.content).toContain('Do you really want to **withdraw from Test Cup**?');
    expect(asked.message?.buttons.map((button) => button.label)).toEqual(['Yes, withdraw me']);
    expect(eventTypes(world)).toEqual(['teamsFinalised', 'layoutFrozen', 'roundPaired']);
    const stranger = await world.player('stranger').click(statusMessage(world), 'Withdraw');
    expect(stranger.content).toBe('You are not playing in this tournament.');
  });

  it('without a standby player leaves the team short: its match waits for the council, then it is forfeited, twice', async () => {
    const players = world.players(...names(8));
    await runTournament(world, players, { options: { rated: false } });
    const quitter = players[0];
    const match = liveMatchOf(world, quitter);
    const before = coreState(activeTournament(world));
    const team = teamOf(before, quitter)!;
    const mate = world.playerById(team.players.find((id) => id !== quitter.id)!);

    expect(await withdrawFromRun(world, quitter)).toBe(
      'You have withdrawn from **Test Cup**. The council decides who takes your place. You can join queues again.',
    );
    await world.advance(MESSAGE_UPDATE_MS);

    let state = coreState(activeTournament(world));
    const now = () => coreState(lastTournament(world)).teams.find((found) => found.id === team.id)!;
    expect(now().withdrawn).toBe(false);
    expect(state.encounters[match.encounterId].forfeit).toBeNull();
    expect(state.noShows).toMatchObject([{ kind: 'midEventDrop', playerId: quitter.id }]);
    // Their match had not begun: it ended without a result and waits.
    expect(match.doc().outcome).toBe('cancelled');
    expect(world.results({ matchId: match.id })).toEqual([]);
    expect(liveMatches(world).map((live) => live.id)).not.toContain(match.id);
    expect(queueBlockOf(world, quitter)).toBeNull();
    expect(queueBlockOf(world, mate)).not.toBeNull();
    expect(dmTexts(mate).some((text) => text.includes('A player has left your team'))).toBe(true);
    expect((await mate.click(statusMessage(world), 'My match')).content).toContain('is short of a player');
    expect(statusFields(statusMessage(world))['Short of a player']).toContain(team.name);
    const question = councilNotes(world).find((note) => note.includes('is short of a player (left:'))!;
    expect(question).toContain(`**${team.name}**`);
    expect(question).toContain('Nobody is on standby');
    expect(question).toContain('waits 5 min');
    expect((await quitter.click(statusMessage(world), 'Withdraw')).content).toBe(
      'You are not playing in this tournament.',
    );

    await playMatch(world, liveMatches(world)[0], 'red');
    await world.advance(3 * MINUTE);
    expect(coreState(activeTournament(world)).encounters[match.encounterId].forfeit).toBeNull();
    while (!coreState(activeTournament(world)).encounters[match.encounterId].forfeit) await world.advance(TICK_MS);
    state = coreState(activeTournament(world));
    expect(state.encounters[match.encounterId].forfeit).toMatchObject({ by: match.red.includes(mate) ? 'A' : 'B' });
    expect(now().withdrawn).toBe(false);

    // The next one does not wait again: it is forfeited when it is due, and the team is out.
    await world.advance(5 * MINUTE);
    expect(now().withdrawn).toBe(true);
    expect(queueBlockOf(world, mate)).toBeNull();
    expect(councilNotes(world).join('\n')).toContain('is out: it missed 2 ready-ups');

    // The remaining three teams play to the end.
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('with standby players it asks the council, which picks one: a match that has not begun starts again with them', async () => {
    // Teams of three: fourteen players are four teams and two on standby.
    const players = world.players(...names(14));
    await runTournament(world, players, { options: { team_size: 3, rated: false } });
    const before = coreState(activeTournament(world));
    expect(before.standby.map((id) => world.playerById(id).name)).toEqual(['p13', 'p14']);
    const quitter = world.playerById(before.teams[0].players[0]);
    const mates = before.teams[0].players.slice(1).map((id) => world.playerById(id));
    const substitute = world.player('p13');
    const match = liveMatchOf(world, quitter);

    expect(await withdrawFromRun(world, quitter)).toMatch(/The council decides who takes your place/);
    await world.advance(2 * MINUTE);
    // Nobody takes the place unasked.
    expect(coreState(activeTournament(world)).standby).toEqual(before.standby);
    expect(liveMatches(world).map((live) => live.encounterId)).not.toContain(match.encounterId);
    const judge = appoint(world, 'judge');
    expect(placeQuestion(world).buttons.map((button) => button.label)).toEqual([
      'Replace with p13',
      'Replace with p14',
    ]);
    await fillOpenPlace(world, judge, 'p13');

    const state = coreState(activeTournament(world));
    const team = state.teams.find((found) => found.id === before.teams[0].id)!;
    expect(team.withdrawn).toBeFalsy();
    expect([...team.players].sort()).toEqual([...mates.map((mate) => mate.id), substitute.id].sort());
    expect(state.standby.map((id) => world.playerById(id).name)).toEqual(['p14']);
    expect(state.encounters[match.encounterId].forfeit).toBeFalsy();
    expect(state.noShows).toMatchObject([{ kind: 'midEventDrop', playerId: quitter.id }]);
    // A fresh match for the same game, with the substitute.
    const again = liveMatchOf(world, substitute);
    expect(again.id).not.toBe(match.id);
    expect(again).toMatchObject({ encounterId: match.encounterId, gameNumber: 1 });
    for (const mate of mates) expect(again.players).toContain(mate);
    expect(again.players).not.toContain(quitter);
    expect(queueBlockOf(world, quitter)).toBeNull();
    expect(queueBlockOf(world, substitute)).not.toBeNull();
    expect(dmTexts(substitute).some((text) => text.startsWith('🔁 The council has put you into'))).toBe(true);
    expect(lastTournament(world).events.filter((event) => event.type === 'placeFilled')).toMatchObject([
      { actor: judge.id, role: 'council', playerId: substitute.id },
    ]);

    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('lets a standby player leave the list', async () => {
    const players = world.players(...names(9));
    await runTournament(world, players, { options: { rated: false } });
    const standby = world.player('p9');
    expect((await standby.click(statusMessage(world), 'My match')).content).toContain('You are on standby (place 1)');

    expect(await withdrawFromRun(world, standby)).toBe('You are off the standby list of **Test Cup**.');
    expect(coreState(activeTournament(world)).standby).toEqual([]);
    expect(queueBlockOf(world, standby)).toBeNull();
    expect(liveMatches(world)).toHaveLength(2);
  });
});

describe('cancelling a tournament that is being played', () => {
  let world: World;

  afterEach(() => world.dispose());

  it('ends every live match without a result, removes the category and frees everybody', async () => {
    world = await World.start();
    const players = world.players(...names(8));
    await runTournament(world, players);
    const matches = liveMatches(world);
    await playMatch(world, matches[0], 'red');
    await readyMatch(world, matches[1]);

    const reply = await world.admin().slash('tournament_cancel', {
      in: weeklyChannel(world),
      options: { reason: 'the server is down' },
    });
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);

    expect(reply.content).toContain('has been cancelled');
    const stored = lastTournament(world);
    expect(stored.record.status).toBe('cancelled');
    expect(eventTypes(world).slice(-1)).toEqual(['tournamentCancelled']);
    expect(matches[1].doc().outcome).toBe('cancelled');
    // The game that was played stays a result; nothing else was added.
    expect(world.results({ tournamentId: stored.record.id })).toHaveLength(1);
    expect(matchCategories(world)).toEqual([]);
    expect(service(world).getRunner().liveMatches()).toEqual([]);
    for (const player of players) {
      expect(queueBlockOf(world, player)).toBeNull();
      expect(world.playerDoc(player)?.currentMatch ?? null).toBeNull();
      expect(dmTexts(player).some((text) => text.includes('the server is down'))).toBe(true);
    }
    const status = weeklyChannel(world).history.find((message) => message.id === stored.meta.statusMessageId)!;
    expect(status.buttons).toEqual([]);
    expect(status.embed?.description).toContain('the server is down');
    // Later ticks leave it alone.
    await world.advance(3 * TICK_MS);
    expect(lastTournament(world).events).toHaveLength(stored.events.length);
  });
});
