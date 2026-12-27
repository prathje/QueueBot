/** What the end-to-end tests of the tournament layer share. The later stages build on these. */
import { closesAt, type ServiceMeta } from '../../src/tournament/service/meta';
import type { TournamentManager } from '../../src/tournament/service/manager';
import type { TournamentService } from '../../src/tournament/service/service';
import type { TournamentRecord } from '../../src/tournament/storage';
import type { TournamentEvent } from '../../src/tournament/types';
import type { GamemodeConfig } from '../../src/types';
import {
  CommandOptions,
  EmulatedMessage,
  EmulatedTextChannel,
  InteractionResult,
  ScriptedPlayer,
  TEST_GAMEMODES,
  World,
} from '../emulator';

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
/** The tournament tick: every 30 seconds. */
export const TICK_MS = 30 * 1000;
/** ... and every five minutes while no gamemode has an active tournament. */
export const IDLE_TICK_MS = 5 * 60 * 1000;
/** Players that somebody else's click moved are told once their new status has lasted this long. */
export const NOTICE_SETTLE_MS = 60 * 1000;

/** The worlds start on 2026-01-10 at 12:00 UTC, which is 13:00 in Berlin. */
export const NOW = Date.UTC(2026, 0, 10, 12, 0);
/** A week later at 19:30 Berlin time, as an administrator types it and as the instant it is. */
export const START_TEXT = '2026-01-17 19:30';
export const START_AT = Date.UTC(2026, 0, 17, 18, 30);
/** Check-in opens 15 minutes before the advertised start ... */
export const CHECKIN_AT = START_AT - 15 * MINUTE;
/** ... and closes 5 minutes after it: then the teams are drawn and the first matches start. */
export const GRACE_MS = 5 * MINUTE;
export const FIRST_MATCHES_AT = START_AT + GRACE_MS;

/** The test gamemode ("duel", with a ping role) and a second one without a ping role, hence without LFG channel. */
export const TWO_GAMEMODES: GamemodeConfig[] = [
  ...TEST_GAMEMODES,
  {
    id: 'solo',
    pingRole: null,
    displayName: 'Solo - One on One',
    queues: [
      {
        id: 'solo_1v1',
        displayName: 'Solo 1v1',
        mapPool: ['dm_one'],
        playerCount: 2,
        matchmakingAlgorithm: 'random teams',
      },
    ],
  },
];

export interface StoredTournament {
  record: TournamentRecord;
  meta: ServiceMeta;
  events: TournamentEvent[];
}

/** Every stored tournament, oldest first, straight from the "database" (not through the bot). */
export function storedTournaments(world: World): StoredTournament[] {
  return [...world.tournamentData.tournaments.values()]
    .map((stored) => {
      const record = JSON.parse(stored.record) as TournamentRecord;
      return {
        record,
        meta: record.meta as unknown as ServiceMeta,
        events: stored.events.map((event) => JSON.parse(event) as TournamentEvent),
      };
    })
    .sort((a, b) => a.record.createdAt - b.record.createdAt);
}

/** The one stored tournament of a gamemode that is active. */
export function activeTournament(world: World, gamemodeId = 'duel'): StoredTournament {
  const active = storedTournaments(world).filter(
    (stored) => stored.record.gamemodeId === gamemodeId && stored.record.status === 'active',
  );
  if (active.length !== 1) throw new Error(`Expected one active tournament of ${gamemodeId}, found ${active.length}`);
  return active[0];
}

export function manager(world: World): TournamentManager {
  const tournaments = world.bot?.getTournaments();
  if (!tournaments) throw new Error('The tournament layer is not running');
  return tournaments;
}

export function service(world: World, gamemodeId = 'duel'): TournamentService {
  const found = manager(world).getService(gamemodeId);
  if (!found) throw new Error(`No tournament service for ${gamemodeId}`);
  return found;
}

export const weeklyChannel = (world: World, gamemodeId = 'duel'): EmulatedTextChannel =>
  world.channel(`${gamemodeId}-weekly`);
export const councilChannel = (world: World, gamemodeId = 'duel'): EmulatedTextChannel =>
  world.channel(`${gamemodeId}-weekly-council`);

/**
 * What the bot told the council while the tournament was played: without the console and the posts about decisions that
 * have no note of their own (that the start was moved, say).
 */
export const councilNotes = (world: World, gamemodeId = 'duel'): string[] =>
  councilChannel(world, gamemodeId)
    .history.filter((message) => !message.embed && !message.content.includes('moved the start'))
    .map((message) => message.content);

/** `/tournament_create` by the administrator in the weekly channel of the gamemode. */
export async function createTournament(
  world: World,
  options: CommandOptions = {},
  gamemodeId = 'duel',
): Promise<InteractionResult> {
  const reply = await world
    .admin()
    .slash('tournament_create', { in: weeklyChannel(world, gamemodeId), options: { start: START_TEXT, ...options } });
  await world.settle();
  return reply;
}

/** The status message of the active tournament: the message whose id is stored. */
export function statusMessage(world: World, gamemodeId = 'duel'): EmulatedMessage {
  const { meta } = activeTournament(world, gamemodeId);
  const message = weeklyChannel(world, gamemodeId).history.find((candidate) => candidate.id === meta.statusMessageId);
  if (!message) throw new Error(`The stored status message ${meta.statusMessageId} is not in the weekly channel`);
  return message;
}

/** Everyone clicks Enrol on the status message, in the given order. */
export async function enrol(
  world: World,
  players: ScriptedPlayer[],
  gamemodeId = 'duel',
): Promise<InteractionResult[]> {
  const replies: InteractionResult[] = [];
  for (const player of players) replies.push(await player.click(statusMessage(world, gamemodeId), 'Enrol'));
  return replies;
}

export async function withdraw(world: World, player: ScriptedPlayer, gamemodeId = 'duel'): Promise<InteractionResult> {
  return player.click(statusMessage(world, gamemodeId), 'Withdraw');
}

/** Who is in and who waits, by player name and in sign-up order, going by the stored statuses. */
export function roster(world: World, gamemodeId = 'duel'): { in: string[]; waiting: string[] } {
  const { meta } = activeTournament(world, gamemodeId);
  const names = (status: string): string[] =>
    Object.values(meta.enrolments)
      .filter((enrolment) => enrolment.status === status)
      .sort((a, b) => a.seq - b.seq)
      .map((enrolment) => world.playerById(enrolment.playerId).name);
  return { in: names('enrolled'), waiting: names('waitlisted') };
}

/** The fields of the status embed by name. */
export function statusFields(message: EmulatedMessage): Record<string, string> {
  return Object.fromEntries(
    (message.embed?.fields ?? []).map((field) => [field.name.replace(/ \(.*\)$/, ''), field.value]),
  );
}

/** The names of the status embed's fields, with their counts. */
export function statusFieldNames(message: EmulatedMessage): string[] {
  return (message.embed?.fields ?? []).map((field) => field.name);
}

/** The mentions in a text, as player names. */
export function mentioned(world: World, text: string): string[] {
  return [...text.matchAll(/<@(\d+)>/g)].map((match) => world.playerById(match[1]).name);
}

export const dmTexts = (player: ScriptedPlayer): string[] => player.dms().map((dm) => dm.content);

// --- running a tournament (stage 2) ------------------------------------------------------------------------------

import { replay } from '../../src/tournament/reducer';
import type { TournamentState } from '../../src/tournament/types';
import { banUntilDecided, MESSAGE_UPDATE_MS, RunningMatch } from './helpers';

/** `/tournament_start_now` moves the start to this many minutes from now by default. */
export const START_NOW_MINUTES = 5;
/** The ready-up of a tournament game: five minutes. */
export const TOURNAMENT_READY_MS = 5 * MINUTE;
/** A match is closed (channels deleted, players free) this long after its result. */
export const CLOSE_MS = 10 * 1000;
/** So long its channels stay for the players to enter the score, unless one of them has to play again. */
export const RESULT_STAYS_MS = 2 * MINUTE;

/** The core's state of a stored tournament, replayed from its event log. */
export function coreState(stored: StoredTournament): TournamentState {
  return replay(stored.record.config, stored.events);
}

/** The newest stored tournament of a gamemode, whatever its status. */
export function lastTournament(world: World, gamemodeId = 'duel'): StoredTournament {
  const all = storedTournaments(world).filter((stored) => stored.record.gamemodeId === gamemodeId);
  if (all.length === 0) throw new Error(`No tournament of ${gamemodeId} is stored`);
  return all[all.length - 1];
}

export async function checkIn(world: World, players: ScriptedPlayer[], gamemodeId = 'duel'): Promise<void> {
  for (const player of players) await player.click(statusMessage(world, gamemodeId), 'Check in');
}

/** `/tournament_start_now` by the administrator: check-in opens at once, the start is in `minutes`. */
export async function startNow(world: World, minutes?: number, gamemodeId = 'duel'): Promise<InteractionResult> {
  const reply = await world.admin().slash('tournament_start_now', {
    in: weeklyChannel(world, gamemodeId),
    options: minutes === undefined ? {} : { minutes },
  });
  // The status message gets its check-in buttons with the next (debounced) edit.
  await world.advance(MESSAGE_UPDATE_MS);
  return reply;
}

/** When check-in closes and the teams are drawn, as it stands now. */
export const drawsAt = (world: World, gamemodeId = 'duel'): number =>
  closesAt(activeTournament(world, gamemodeId).meta);

/** Moves the clock over the start time, the time to check in after it, and one tick: check-in closes, the tournament runs (or is cancelled). */
export async function passStart(world: World, minutes = START_NOW_MINUTES): Promise<void> {
  await world.advance(minutes * MINUTE + GRACE_MS + TICK_MS + MESSAGE_UPDATE_MS);
}

export interface StartOptions {
  options?: CommandOptions;
  /** Who presses Check in; default: everybody who enrolled. */
  checkedIn?: ScriptedPlayer[];
  gamemodeId?: string;
}

/**
 * A tournament from nothing to its first matches: created, the players enrol in the given order, the start is
 * moved to five minutes from now, they check in, and the clock passes the start.
 */
export async function runTournament(world: World, players: ScriptedPlayer[], start: StartOptions = {}): Promise<void> {
  const gamemodeId = start.gamemodeId ?? 'duel';
  await createTournament(world, { name: 'Test Cup', ...start.options }, gamemodeId);
  await enrol(world, players, gamemodeId);
  await startNow(world, undefined, gamemodeId);
  await checkIn(world, start.checkedIn ?? players, gamemodeId);
  await passStart(world);
}

/** The tournament that keeps this player out of the queues right now, null when none does. */
export function queueBlockOf(world: World, player: ScriptedPlayer, gamemodeId = 'duel') {
  return world.bot?.getTournamentBridge(gamemodeId)?.queueBlockOf(player.id) ?? null;
}

export interface TournamentMatch extends RunningMatch {
  encounterId: string;
  gameNumber: number;
}

/** The live matches of the tournament of a gamemode that are still undecided, in the order of their encounters. */
export function liveMatches(world: World, gamemodeId = 'duel'): TournamentMatch[] {
  const live = service(world, gamemodeId)
    .getRunner()
    .liveMatches()
    .filter((entry) => !entry.ended);
  return live
    .map((entry) => {
      const doc = () => world.matches({ matchId: entry.matchId })[0];
      const stored = doc();
      if (!stored) throw new Error(`The live match ${entry.matchId} is not stored`);
      const channel = world.channels().find((candidate) => candidate.id === stored.discordChannelId) as
        | EmulatedTextChannel
        | undefined;
      if (!channel) throw new Error(`The channel of the live match ${entry.matchId} does not exist`);
      return {
        id: entry.matchId,
        encounterId: entry.encounterId,
        gameNumber: entry.gameNumber,
        channel,
        players: stored.players.map((id: string) => world.playerById(id)),
        red: stored.teams.team1.map((id: string) => world.playerById(id)),
        blue: stored.teams.team2.map((id: string) => world.playerById(id)),
        doc,
      };
    })
    .sort((a, b) => a.encounterId.localeCompare(b.encounterId, 'en', { numeric: true }));
}

/** The live match this player is in. */
export function liveMatchOf(world: World, player: ScriptedPlayer, gamemodeId = 'duel'): TournamentMatch {
  const found = liveMatches(world, gamemodeId).filter((match) => match.players.includes(player));
  if (found.length !== 1) throw new Error(`Expected one live match of ${player.name}, found ${found.length}`);
  return found[0];
}

/** Everybody (who has not yet) readies up; a map that is banned is banned in turn until it is decided. */
export async function readyMatch(world: World, match: RunningMatch): Promise<void> {
  if (match.doc().state === 'ready_up') {
    const ready: string[] = match.doc().readyPlayers ?? [];
    for (const player of match.players) {
      if (!ready.includes(player.id)) await player.clickIn(match.channel, 'Ready Up!');
    }
    await world.advance(MESSAGE_UPDATE_MS);
  }
  if (match.doc().state === 'map_selection') await banUntilDecided(world, match);
}

/** The whole match votes for the winner (everybody: the result is certain whatever the majority rule). */
export async function voteWinner(world: World, match: RunningMatch, winner: 'red' | 'blue'): Promise<void> {
  const label = winner === 'red' ? 'Red Wins' : 'Blue Wins';
  for (const player of match.players) {
    if (match.doc().state !== 'in_progress') break;
    await player.clickIn(match.channel, label);
  }
  await world.settle();
}

/** One game from ready-up to result. */
export async function playMatch(world: World, match: RunningMatch, winner: 'red' | 'blue'): Promise<void> {
  await readyMatch(world, match);
  await voteWinner(world, match, winner);
}

/**
 * Plays the tournament to its end: every live match is played (the winner is chosen by `pick`, default Red), then
 * the clock moves on (matches close, breaks pass) until matches appear again or the tournament is over.
 */
export async function playToEnd(
  world: World,
  pick: (match: TournamentMatch) => 'red' | 'blue' = () => 'red',
  gamemodeId = 'duel',
): Promise<number> {
  let played = 0;
  for (let idle = 0; idle < 40; ) {
    const stored = lastTournament(world, gamemodeId);
    if (stored.record.status !== 'active') return played;
    const matches = liveMatches(world, gamemodeId);
    if (matches.length === 0) {
      idle++;
      await world.advance(TICK_MS);
      continue;
    }
    idle = 0;
    for (const match of matches) {
      await playMatch(world, match, pick(match));
      played++;
    }
    if (played > 500) {
      const stuck = matches.map((match) => `${match.encounterId}: ${match.doc().state}`).join(', ');
      throw new Error(`The matches do not end: ${stuck}`);
    }
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
  }
  throw new Error('The tournament does not end');
}
