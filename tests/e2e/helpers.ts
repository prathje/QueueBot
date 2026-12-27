/** What the end-to-end tests know about this bot (as opposed to tests/emulator, which only knows Discord). */
import {
  EmulatedButtonInteraction,
  EmulatedMessage,
  EmulatedTextChannel,
  InteractionResult,
  ScriptedPlayer,
  World,
} from '../emulator';
import type { GamemodeConfig } from '../../src/types';

/** Messages are edited through a MessageUpdater, at most once per 750 ms: wait this long to see an update. */
export const MESSAGE_UPDATE_MS = 1000;
export const READY_TIMEOUT_MS = 3 * 60 * 1000;
export const VOTE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const CLOSE_DELAY_MS = 10 * 1000;

/** The permanent tournament channels of the test gamemode, in the order the bot creates them (after the queues). */
export const TOURNAMENT_CHANNELS = ['duel-weekly', 'duel-weekly-council', 'Weekly Lounge', 'Weekly Council'];
/**
 * How many channels the category of the test gamemode has when no match is running: results, lfg, leaderboard, the
 * two queues and the four tournament channels.
 */
export const IDLE_CHANNELS = 5 + TOURNAMENT_CHANNELS.length;

type Doc = Record<string, any>;

export interface RunningMatch {
  /** The Match document as stored when the match was created. */
  id: string;
  channel: EmulatedTextChannel;
  players: ScriptedPlayer[];
  red: ScriptedPlayer[];
  blue: ScriptedPlayer[];
  /** The current Match document. */
  doc(): Doc;
}

/** Everyone clicks "Join Queue" in the queue channel, in the given order. */
export async function joinQueue(queue: EmulatedTextChannel, players: ScriptedPlayer[]): Promise<void> {
  for (const player of players) await player.clickIn(queue, 'Join Queue');
}

/** The match that is being played by this player (found through the database). */
export function matchOf(world: World, player: ScriptedPlayer): RunningMatch {
  const active = world.matches().filter((match) => match.players.includes(player.id) && match.discordChannelId);
  if (active.length !== 1)
    throw new Error(`Expected one match with channels for ${player.name}, found ${active.length}`);
  const id: string = active[0].matchId;
  const doc = () => world.matches({ matchId: id })[0];
  return {
    id,
    channel: world.channel(`match-${id.slice(0, 8)}`),
    players: active[0].players.map((playerId: string) => world.playerById(playerId)),
    red: active[0].teams.team1.map((playerId: string) => world.playerById(playerId)),
    blue: active[0].teams.team2.map((playerId: string) => world.playerById(playerId)),
    doc,
  };
}

/** Fills a queue with the given players and returns the match the bot created for them. */
export async function findMatch(world: World, queueName: string, names: string[]): Promise<RunningMatch> {
  const players = world.players(...names);
  await joinQueue(world.channel(queueName), players);
  return matchOf(world, players[0]);
}

export async function readyUp(world: World, match: RunningMatch): Promise<void> {
  for (const player of match.players) await player.clickIn(match.channel, 'Ready Up!');
  await world.advance(MESSAGE_UPDATE_MS);
}

/** Fills a queue, readies everyone up and waits until the vote buttons are there. */
export async function startMatch(world: World, queueName: string, names: string[]): Promise<RunningMatch> {
  const match = await findMatch(world, queueName, names);
  await readyUp(world, match);
  return match;
}

/** The given players vote; the button is matched by label ("Red Wins", "Blue Wins", "Cancel Match"). */
export async function vote(match: RunningMatch, voters: ScriptedPlayer[], button: string): Promise<void> {
  for (const voter of voters) await voter.clickIn(match.channel, button);
}

/** The embed fields of a message as an object, e.g. { 'Players in Queue': '1/4', Algorithm: 'fair teams' }. */
export function fields(message: {
  embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
}): Record<string, string> {
  return Object.fromEntries(message.embeds.flatMap((embed) => embed.fields.map((field) => [field.name, field.value])));
}

/**
 * A click on a button that the message no longer has, as sent by a client that has not caught up with the last edit
 * of the message yet.
 */
export async function staleClick(
  world: World,
  player: ScriptedPlayer,
  message: EmulatedMessage,
  customId: string,
): Promise<InteractionResult> {
  return world.interact(new EmulatedButtonInteraction(world.discord, player.user, message, customId));
}

// --- queue penalties ---------------------------------------------------------------------------------------------

export const MINUTE_MS = 60 * 1000;
/** The queue ban for the first, second, third and fourth missed ready-up in a row; the last one for all further. */
export const READY_MISS_BAN_MS = [1 * MINUTE_MS, 5 * MINUTE_MS, 30 * MINUTE_MS, 60 * MINUTE_MS];
/** The count of missed ready-ups starts again after this long without one. */
export const READY_MISS_RESET_MS = 24 * 60 * MINUTE_MS;

/** How long the players of a match that was cancelled by vote or by the vote timeout cannot queue again. */
export const CANCEL_COOLDOWN_MS = 1 * MINUTE_MS;

/** How Discord is asked to show "in 5 minutes" for a point in time (ms). */
export function relativeTime(at: number): string {
  return `<t:${Math.ceil(at / 1000)}:R>`;
}

/** What a player who is banned (until `until`, in ms) for a missed ready-up is told when clicking "Join Queue". */
export function readyMissRefusal(until: number): string {
  return (
    'You did not ready up in time for your last match, so you are temporarily banned from the queues. ' +
    `You can join again ${relativeTime(until)}.`
  );
}

/** What a player on the cooldown after a cancelled match (until `until`, in ms) is told when clicking "Join Queue". */
export function cancelCooldownRefusal(until: number): string {
  return (
    'Your last match was cancelled, so there is a short cooldown before you can queue again. ' +
    `You can join again ${relativeTime(until)}.`
  );
}

/** The stored queue penalty state of a player, with the times in ms (null: none). */
export function penaltyOf(
  world: World,
  player: ScriptedPlayer,
): { misses: number; blockedUntil: number | null; reason: string | null; lastMissAt: number | null } {
  const doc = world.playerDoc(player);
  const time = (value: unknown) => (value == null ? null : new Date(value as string).getTime());
  return {
    misses: doc?.readyMisses ?? 0,
    blockedUntil: time(doc?.queueBlockedUntil),
    reason: doc?.queueBlockReason ?? null,
    lastMissAt: time(doc?.lastReadyMissAt),
  };
}

/** Whether the player is kept out of the queues right now, going by the database. */
export function isBlocked(world: World, player: ScriptedPlayer): boolean {
  const until = penaltyOf(world, player).blockedUntil;
  return until !== null && until > Date.now();
}

/**
 * The given players of a match that has just been created ready up, the others do not, and the ready timeout
 * passes: the match is cancelled, its channels are still there (for CLOSE_DELAY_MS). Returns when it timed out (ms).
 */
export async function letReadyUpTimeOut(
  world: World,
  match: RunningMatch,
  ready: ScriptedPlayer[] = [],
): Promise<number> {
  const timedOutAt = Date.now() + READY_TIMEOUT_MS;
  for (const player of ready) await player.clickIn(match.channel, 'Ready Up!');
  await world.advance(READY_TIMEOUT_MS);
  return timedOutAt;
}

// --- map selection -----------------------------------------------------------------------------------------------

/** How long a team has for one map ban, and how long a map vote is open (the defaults). */
export const TURN_TIMEOUT_MS = 30 * 1000;
export const VOTE_WINDOW_MS = 45 * 1000;

/** The pools of the queues of mapSelectionGamemodes(). */
export const BAN_POOL = ['ctf_one', 'ctf_two', 'ctf_three', 'ctf_four', 'ctf_five'];
export const VOTE_POOL = ['dm_one', 'dm_two', 'dm_three'];

type MapSelectionOverrides = NonNullable<GamemodeConfig['queues'][number]['mapSelection']>;

/**
 * The test gamemode with map selection: the 1v1 queue votes its map (three maps), the 2v2 queue bans it (five maps,
 * Red bans first). `overrides` change the map selection of the 1v1 and the 2v2 queue.
 */
export function mapSelectionGamemodes(
  overrides: { duel?: MapSelectionOverrides; team?: MapSelectionOverrides } = {},
): GamemodeConfig[] {
  return [
    {
      id: 'duel',
      pingRole: 'duel-lfg',
      displayName: 'Duel Arena',
      queues: [
        {
          id: 'duel_1v1',
          displayName: 'Duel 1v1',
          mapPool: [...VOTE_POOL],
          playerCount: 2,
          matchmakingAlgorithm: 'random teams',
          mapSelection: { mode: 'vote', ...overrides.duel },
        },
        {
          id: 'duel_2v2',
          displayName: 'Duel 2v2',
          mapPool: [...BAN_POOL],
          playerCount: 4,
          matchmakingAlgorithm: 'fair teams',
          mapSelection: { mode: 'ban', firstBan: 'team1', ...overrides.team },
        },
      ],
    },
  ];
}

/** Fills a queue and readies everyone up: with a ban or vote queue the match is then selecting its map. */
export const startMapSelection = startMatch;

/** The custom id of the button of a map of this match (its position in the pool of the match). */
export function mapButtonId(match: RunningMatch, map: string): string {
  return `map_pick_${match.id}_${(match.doc().mapPool as string[]).indexOf(map)}`;
}

/** The player clicks the ban button of a map. */
export async function banMap(match: RunningMatch, player: ScriptedPlayer, map: string): Promise<InteractionResult> {
  return player.clickIn(match.channel, `Ban ${map}`);
}

/** The player clicks the vote button of a map. */
export async function voteMap(match: RunningMatch, player: ScriptedPlayer, map: string): Promise<InteractionResult> {
  return player.clickIn(match.channel, map);
}

/** The labels of the buttons on the match message. */
export function buttonLabels(match: RunningMatch): string[] {
  return match.channel.history[0].buttons.map((button) => button.label);
}

/** The maps that were banned so far, in order. */
export function bannedMaps(match: RunningMatch): string[] {
  return (match.doc().mapSelection?.bans ?? []).map((ban: { map: string }) => ban.map);
}

/** Red and Blue ban in turn (first player of each team, first map still there) until the match starts. */
export async function banUntilDecided(world: World, match: RunningMatch): Promise<string> {
  for (let turn = 0; match.doc().state === 'map_selection'; turn++) {
    const { mapPool, mapSelection } = match.doc();
    const banned = new Set(mapSelection.bans.map((ban: { map: string }) => ban.map));
    const team = (mapSelection.firstBanTeam === 1) === (mapSelection.bans.length % 2 === 0) ? match.red : match.blue;
    await banMap(
      match,
      team[0],
      mapPool.find((map: string) => !banned.has(map)),
    );
    if (turn > 25) throw new Error('The map selection does not end');
  }
  await world.advance(MESSAGE_UPDATE_MS);
  return match.doc().map;
}

/** A button nothing listens for any more (or never did): it does nothing, and whoever pressed it is told in private. */
export function isDead(reply: InteractionResult): boolean {
  return reply.content.startsWith('This does not work right now.') && reply.ephemeral === true;
}
