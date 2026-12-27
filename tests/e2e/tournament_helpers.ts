/** What the end-to-end tests of the tournament layer share. The later stages build on these. */
import type { ServiceMeta } from '../../src/tournament/service/meta';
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
export const CHECKIN_AT = START_AT - 30 * MINUTE;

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
