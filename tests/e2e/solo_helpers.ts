/** One real player and simulated ones: what the end-to-end tests of the trial tournaments share. */
import type { GamemodeConfig } from '../../src/types';
import { CommandOptions, EmulatedTextChannel, InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint } from './council_helpers';
import { banUntilDecided, MESSAGE_UPDATE_MS } from './helpers';
import {
  checkIn,
  createTournament,
  enrol,
  lastTournament,
  passStart,
  service,
  startNow,
  TICK_MS,
  TournamentMatch,
  weeklyChannel,
} from './tournament_helpers';

/** Like the gCTF of the production list: a 1v1 and a 2v2 queue whose teams ban maps. */
export const soloGamemodes = (
  extra: Record<string, unknown> = {},
  tournament: GamemodeConfig['tournament'] = {},
): GamemodeConfig[] => [
  {
    id: 'duel',
    pingRole: 'duel-lfg',
    displayName: 'Duel Arena',
    tournament: { enabled: true, settings: { base: { extra } }, ...tournament },
    queues: [2, 4].map((playerCount) => ({
      id: `duel_${playerCount / 2}v${playerCount / 2}`,
      displayName: `Duel ${playerCount / 2}v${playerCount / 2}`,
      mapPool: ['ctf_one', 'ctf_two', 'ctf_three', 'ctf_four'],
      playerCount,
      matchmakingAlgorithm: 'random teams' as const,
      mapSelection: { mode: 'ban' as const },
    })),
  },
];

export const testFill = (world: World, options: CommandOptions, who = world.admin()): Promise<InteractionResult> =>
  who.slash('tournament_test_fill', { in: weeklyChannel(world), options });

export const testSim = async (world: World, action: string, sim?: number): Promise<InteractionResult> => {
  const reply = await world.admin().slash('tournament_test_sim', {
    in: weeklyChannel(world),
    options: { action, ...(sim === undefined ? {} : { sim }) },
  });
  await world.advance(MESSAGE_UPDATE_MS);
  return reply;
};

export interface Solo {
  world: World;
  me: ScriptedPlayer;
  judge: ScriptedPlayer;
  gamemodeId?: string;
}

/** From an empty server to the first matches, the way the README says it. */
export async function startSolo(input: {
  teamSize: 1 | 2;
  sims: number;
  fill?: CommandOptions;
  extra?: Record<string, unknown>;
  tournament?: GamemodeConfig['tournament'];
  beforeStart?: (world: World, me: ScriptedPlayer) => Promise<void>;
}): Promise<Solo> {
  const world = await World.start({
    gamemodes: soloGamemodes(input.extra, input.tournament),
    testPlayers: true,
    resultsWebhookUrl: 'https://results.example/hook',
  });
  const me = world.player('me');
  await createTournament(world, { name: 'Trial Cup', team_size: input.teamSize, rated: false });
  await enrol(world, [me]);
  await testFill(world, { count: input.sims, ...input.fill });
  const judge = appoint(world, 'judge');
  await input.beforeStart?.(world, me);
  await startNow(world);
  await checkIn(world, [me]);
  await passStart(world);
  return { world, me, judge };
}

/** The undecided match of the real player, null while there is none. */
export function myMatch({ world, me, gamemodeId }: Solo): TournamentMatch | null {
  for (const entry of service(world, gamemodeId).getRunner().liveMatches()) {
    const doc = () => world.matches({ matchId: entry.matchId })[0];
    if (entry.ended || !doc()?.players.includes(me.id)) continue;
    const { discordChannelId, teams } = doc();
    const team = (ids: string[]) => ids.map((id) => world.playerById(id));
    return {
      id: entry.matchId,
      encounterId: entry.encounterId,
      gameNumber: entry.gameNumber,
      channel: world.channels().find(({ id }) => id === discordChannelId) as EmulatedTextChannel,
      players: [me],
      red: team(teams.team1),
      blue: team(teams.team2),
      doc,
    };
  }
  return null;
}

/** Waits for the next match of the real player. */
export async function nextMatch(solo: Solo): Promise<TournamentMatch> {
  for (let tick = 0; tick < 60; tick++) {
    const match = myMatch(solo);
    if (match) return match;
    await solo.world.advance(TICK_MS);
  }
  throw new Error('The player gets no match');
}

export const mySide = (match: TournamentMatch): 'red' | 'blue' => (match.red.length > 0 ? 'red' : 'blue');

/** Ready, and the bans of the player when it is their turn; the sims do the rest at once. */
export async function getGoing({ world, me }: Solo, match: TournamentMatch): Promise<void> {
  if (match.doc().state === 'ready_up') {
    await me.clickIn(match.channel, 'Ready Up!');
    await world.advance(MESSAGE_UPDATE_MS);
  }
  if (match.doc().state === 'map_selection') await banUntilDecided(world, match);
}

export async function voteFor({ world, me }: Solo, match: TournamentMatch, iWin: boolean): Promise<void> {
  const side = iWin === (mySide(match) === 'red') ? 'Red Wins' : 'Blue Wins';
  await me.clickIn(match.channel, side);
  await world.advance(MESSAGE_UPDATE_MS);
}

/** Plays on until the tournament is over. */
export async function finishSolo(solo: Solo, wins: (game: number) => boolean = () => true): Promise<number> {
  let games = 0;
  for (let idle = 0; idle < 80; idle++) {
    if (lastTournament(solo.world, solo.gamemodeId).record.status !== 'active') return games;
    const match = myMatch(solo);
    if (match) {
      await getGoing(solo, match);
      await voteFor(solo, match, wins(games++));
    }
    await solo.world.advance(TICK_MS);
  }
  throw new Error('The tournament does not end');
}

/** No simulated player got anywhere where only accounts belong. */
export function expectNoTrace(world: World): void {
  const text = JSON.stringify(world.channels().map((channel) => ('history' in channel ? shown(channel) : '')));
  expect(text).not.toMatch(/<@!?sim/);
  expect(text).not.toMatch(/sim-\d+(?![\w-])/); // the bare id, also as a name (custom ids are not in here)
  expect(text).not.toContain('<@>');
  for (const channel of world.channels()) {
    expect([...channel.permissionOverwrites.cache.keys()].filter((id) => !/^\d+$/.test(id))).toEqual([]);
  }
  for (const name of ['Player', 'Match', 'MatchResult', 'Rating'] as const) {
    expect(JSON.stringify(world.db.docs(name))).not.toContain('sim-');
  }
  expect(world.webhookPosts).toEqual([]);
  expect(world.ratings()).toEqual([]);
}

const shown = (channel: { history: Array<{ content: string; embeds?: unknown }> }): unknown =>
  channel.history.map(({ content, embeds }) => [content, JSON.parse(JSON.stringify(embeds ?? []))]);
