/** Moving the players between the lounge and the voice channels of their matches, end to end, attacks included. */
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import type { GamemodeConfig } from '../../src/types';
import { EmulatedVoiceChannel, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, auditPosts, confirmMenu, decide, openMenu } from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  CLOSE_MS,
  liveMatches,
  liveMatchOf,
  MINUTE,
  playMatch,
  playToEnd,
  RESULT_STAYS_MS,
  lastTournament,
  runTournament,
  TICK_MS,
  TournamentMatch,
} from './tournament_helpers';

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const BEST_OF_3: GamemodeConfig[] = [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { bestOf: 3 } } } }];

let world: World;
let players: ScriptedPlayer[];

const voiceNamed = (name: string): EmulatedVoiceChannel => world.voiceChannel(name);
const lounge = (): EmulatedVoiceChannel => voiceNamed('Weekly Lounge');
const whereIs = (player: ScriptedPlayer): string | null =>
  world.discord.guild.voiceStates.cache.get(player.id)?.channelId ?? null;
const teamVoice = (match: TournamentMatch, player: ScriptedPlayer): string =>
  match.red.includes(player) ? match.doc().discordVoiceChannel1Id : match.doc().discordVoiceChannel2Id;
const moves = (by: 'bot' | 'deletion', player?: ScriptedPlayer) =>
  world.discord.guild.voiceMoves.filter((move) => move.by === by && (!player || move.userId === player.id));
const channelById = (id: string): EmulatedVoiceChannel =>
  world.discord.guild.channels.cache.get(id) as unknown as EmulatedVoiceChannel;

/** The first round is on; `inLounge` sat in the lounge when it began. */
async function begin(inLounge: number[], gamemodes?: GamemodeConfig[], before?: () => void): Promise<void> {
  world = await World.start(gamemodes ? { gamemodes } : {});
  players = world.players(...names(8));
  before?.();
  for (const index of inLounge) await players[index].joinVoice(lounge());
  await runTournament(world, players, { options: { rated: false } });
}

afterEach(() => world.dispose());

describe('players are moved', () => {
  it('from the lounge to their team, and back before the channels are deleted; nobody else is touched', async () => {
    world = await World.start();
    players = world.players(...names(8));
    // A channel that has nothing to do with the tournament.
    await world.discord.guild.channels.create({ name: 'Chill', type: ChannelType.GuildVoice });
    const other = voiceNamed('Chill');
    const spectator = world.player('spectator');
    const judge = appoint(world, 'judge');
    for (const player of [players[0], players[1], players[2], spectator, judge]) await player.joinVoice(lounge());
    await players[3].joinVoice(other);
    await runTournament(world, players, { options: { rated: false } });

    for (const player of players.slice(0, 3)) {
      expect(whereIs(player)).toBe(teamVoice(liveMatchOf(world, player), player));
    }
    expect(whereIs(players[3])).toBe(other.id);
    expect(whereIs(players[4])).toBeNull();
    expect([spectator, judge].map(whereIs)).toEqual([lounge().id, lounge().id]);

    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(RESULT_STAYS_MS);
    for (const player of players.slice(0, 3)) expect(whereIs(player)).toBe(lounge().id);
    expect(whereIs(players[3])).toBe(other.id);
    expect(moves('deletion')).toEqual([]);
    expect(moves('bot')).toHaveLength(6);
  });

  it('when they join the lounge late, at once', async () => {
    await begin([]);
    await players[0].joinVoice(lounge());
    expect(whereIs(players[0])).toBe(teamVoice(liveMatchOf(world, players[0]), players[0]));
  });

  it('not between the games of a best of three: they stay in the same channel', async () => {
    await begin([0], BEST_OF_3);
    const first = liveMatchOf(world, players[0]);
    const channel = whereIs(players[0]);
    await playMatch(world, first, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    const second = liveMatchOf(world, players[0]);
    expect(second).toMatchObject({ encounterId: first.encounterId, gameNumber: 2 });
    expect(whereIs(players[0])).toBe(channel);
    expect(teamVoice(second, players[0])).toBe(channel);
    expect(moves('bot')).toHaveLength(1);
    await playMatch(world, second, 'red');
    await world.advance(RESULT_STAYS_MS);
    expect(whereIs(players[0])).toBe(lounge().id);
    expect(moves('deletion')).toEqual([]);
  });

  it('back to the lounge when the bot shuts down, and to the new match after it started again', async () => {
    await begin([0]);
    await world.restartBot();
    await world.advance(TICK_MS);
    expect(moves('deletion')).toEqual([]);
    expect(whereIs(players[0])).toBe(teamVoice(liveMatchOf(world, players[0]), players[0]));
  });

  it('after a crash, once they are back in the lounge (the channels the bot left behind are deleted at its start)', async () => {
    await begin([0]);
    await world.restartBot({ kill: true });
    await world.advance(TICK_MS);
    expect(whereIs(players[0])).toBeNull();
    await players[0].joinVoice(lounge());
    expect(whereIs(players[0])).toBe(teamVoice(liveMatchOf(world, players[0]), players[0]));
  });

  it('back to the lounge when the council cancels right after the result, while the match still shows it', async () => {
    await begin([0, 1, 2, 3, 4, 5, 6, 7]);
    const judge = appoint(world, 'judge');
    const panel = await openMenu(world, judge, 'Cancel the tournament');
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await confirmMenu(world, judge, panel, { reason: 'over' });
    await world.advance(CLOSE_MS);
    for (const player of players) expect(whereIs(player)).toBe(lounge().id);
    expect(moves('deletion')).toEqual([]);
  });

  it('back to the lounge when the council cancels', async () => {
    await begin([0, 1, 2, 3]);
    const judge = appoint(world, 'judge');
    await decide(world, judge, 'Cancel the tournament', [], { reason: 'over' });
    for (const player of players.slice(0, 4)) expect(whereIs(player)).toBe(lounge().id);
    expect(moves('deletion')).toEqual([]);
  });

  it('back when the council decides that their match is forfeited', async () => {
    await begin([0]);
    const judge = appoint(world, 'judge');
    await decide(world, judge, 'Matches & results', [liveMatchOf(world, players[0]).encounterId, 'forfeit:A']);
    expect(whereIs(players[0])).toBe(lounge().id);
  });
});

describe('players are not moved', () => {
  it('when the setting is off; the council can turn it on', async () => {
    await begin([], [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { autoMoveVoice: false } } } }]);
    await players[0].joinVoice(lounge());
    await world.advance(3 * TICK_MS);
    expect(whereIs(players[0])).toBe(lounge().id);
    await decide(world, appoint(world, 'judge'), 'Settings', ['base', 'autoMoveVoice', 'on']);
    await world.advance(TICK_MS);
    expect(whereIs(players[0])).toBe(teamVoice(liveMatchOf(world, players[0]), players[0]));
  });

  it('when the bot lacks the permission: the council hears it once, and the tournament is played to its end', async () => {
    await begin([0, 1, 2, 3], undefined, () => {
      world.discord.permissionsFor = withoutBotPermission(PermissionFlagsBits.MoveMembers);
    });
    await world.advance(5 * TICK_MS);
    expect(whereIs(players[0])).toBe(lounge().id);
    expect(auditPosts(world).filter((post) => post.content.includes('could not be moved'))).toHaveLength(1);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    expect(auditPosts(world).filter((post) => post.content.includes('could not be moved'))).toHaveLength(1);
  });
});

/** Everything as it is, but the bot does not have this permission anywhere. */
function withoutBotPermission(missing: bigint): (typeof world.discord)['permissionsFor'] {
  const original = world.discord.permissionsFor.bind(world.discord);
  return (userId, channel) => {
    const granted = original(userId, channel);
    return userId === world.discord.botUser.id ? granted.remove(missing | PermissionFlagsBits.Administrator) : granted;
  };
}

describe('attacks', () => {
  it('who is not in the match is not dragged along, and cannot join either team', async () => {
    await begin([]);
    const mallory = world.player('mallory');
    await mallory.joinVoice(lounge());
    await world.advance(2 * TICK_MS);
    expect(whereIs(mallory)).toBe(lounge().id);
    const [match, other] = liveMatches(world);
    for (const id of [match.doc().discordVoiceChannel1Id, match.doc().discordVoiceChannel2Id]) {
      await expect(mallory.joinVoice(channelById(id))).rejects.toThrow();
    }
    // Nor the opponents, nor players of another match.
    const [red] = match.red;
    await expect(red.joinVoice(channelById(match.doc().discordVoiceChannel2Id))).rejects.toThrow();
    await expect(red.joinVoice(channelById(other.doc().discordVoiceChannel1Id))).rejects.toThrow();
  });

  it('joining and leaving the lounge over and over moves a player three times per match, then never again', async () => {
    await begin([]);
    for (let index = 0; index < 20; index++) await players[0].joinVoice(lounge());
    await world.advance(5 * TICK_MS);
    expect(moves('bot', players[0])).toHaveLength(3);
    expect(whereIs(players[0])).toBe(lounge().id);
  });

  it('who is banned from the lounge is not carried back into it', async () => {
    await begin([]);
    const match = liveMatchOf(world, players[0]);
    world.discord.setOverwriteManually(lounge(), players[0].user, { deny: PermissionFlagsBits.Connect });
    await players[0].joinVoice(channelById(teamVoice(match, players[0])));
    await playMatch(world, match, 'red');
    await world.advance(RESULT_STAYS_MS);
    expect(whereIs(players[0])).toBeNull();
    expect(moves('bot', players[0])).toEqual([]);
  });

  it('a ban from the lounge survives a restart of the bot', async () => {
    await begin([]);
    world.discord.setOverwriteManually(lounge(), players[0].user, { deny: PermissionFlagsBits.Connect });
    await world.restartBot();
    expect(lounge().connectableBy(players[0].user)).toBe(false);
    expect(lounge().connectableBy(players[1].user)).toBe(true);
  });

  it('staying in a team channel does not keep it, nor the category', async () => {
    await begin([], [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { autoMoveVoice: false } } } }]);
    const match = liveMatchOf(world, players[0]);
    const channel = teamVoice(match, players[0]);
    await players[0].joinVoice(channelById(channel));
    await playMatch(world, match, 'red');
    await world.advance(RESULT_STAYS_MS);
    expect(channelById(channel)).toBeUndefined();
    await playToEnd(world);
    await world.advance(MINUTE);
    expect(world.discord.guild.voiceStates.cache.get(players[0].id)?.channelId ?? null).toBeNull();
    expect(lastTournament(world).record.status).toBe('completed');
    expect(world.discord.guild.channels.cache.has(match.channel.parentId!)).toBe(false);
  });
});
