/** What the end-to-end tests of the weekly cycle share. */
import type { CycleData, Poll } from '../../src/tournament/service/cycle_data';
import type { GamemodeConfig, WeeklyConfig } from '../../src/types';
import { EmulatedMessage, InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World, WorldOptions } from '../emulator';
import { councilChannel, HOUR, MINUTE, weeklyChannel } from './tournament_helpers';

/** The worlds start on Saturday 2026-01-10, 13:00 in Berlin: the first poll closes on the Monday after. */
export const POLL_CLOSE = Date.UTC(2026, 0, 12, 19, 0);
export const WEEK = 7 * 24 * HOUR;
/** Friday 16 January, 20:00 in Berlin: the second time of the first poll. */
export const FRIDAY_20 = Date.UTC(2026, 0, 16, 19, 0);

/** The test gamemode with a weekly tournament of 1v1 teams (four players are enough), or as given. */
export const weeklyGamemodes = (
  weekly: Partial<WeeklyConfig> = {},
  tournament: GamemodeConfig['tournament'] = { teamSize: 1 },
): GamemodeConfig[] =>
  TEST_GAMEMODES.map((gamemode) =>
    gamemode.id === 'duel'
      ? {
          ...gamemode,
          tournament: { enabled: true, shortName: 'Duel', ...tournament, weekly: { enabled: true, ...weekly } },
        }
      : gamemode,
  );

export function cycle(world: World, gamemodeId = 'duel'): CycleData | null {
  const stored = world.tournamentData.gamemodes.get(gamemodeId);
  return stored ? (JSON.parse(stored.data) as CycleData) : null;
}

export function pollOf(world: World, gamemodeId = 'duel'): Poll {
  const poll = cycle(world, gamemodeId)?.poll;
  if (!poll) throw new Error(`${gamemodeId} has no poll`);
  return poll;
}

export function pollMessage(world: World, gamemodeId = 'duel'): EmulatedMessage {
  const { messageId } = pollOf(world, gamemodeId);
  const found = weeklyChannel(world, gamemodeId).history.find((message) => message.id === messageId);
  if (!found) throw new Error('The poll message is not in the weekly channel');
  return found;
}

export function pollConsole(world: World): EmulatedMessage {
  const { consoleId } = pollOf(world);
  const found = councilChannel(world).history.find((message) => message.id === consoleId);
  if (!found) throw new Error('The poll console is not in the council channel');
  return found;
}

export const pick = (world: World, player: ScriptedPlayer, ...slots: number[]): Promise<InteractionResult> =>
  player.select(pollMessage(world), slots.map(String));

export async function pickAll(world: World, players: ScriptedPlayer[], ...slots: number[]): Promise<void> {
  for (const player of players) await pick(world, player, ...slots);
}

export const advanceTo = async (world: World, at: number): Promise<void> => {
  const ahead = at - Date.now();
  if (ahead > 0) await world.advance(ahead);
};

/** Over the end of the current poll and a tick or two. */
export const passClose = (world: World): Promise<void> => advanceTo(world, pollOf(world).decidesAt + 2 * MINUTE);

export const weeklyTexts = (world: World): string[] => weeklyChannel(world).history.map((message) => message.content);

/** An administrator closes the poll early: the command, and the button that confirms it. */
export async function closePoll(world: World, admin: ScriptedPlayer = world.admin()): Promise<InteractionResult> {
  const panel = await admin.slash('tournament_close_poll', { in: councilChannel(world) });
  if (!panel.message) throw new Error(`Nothing to confirm: ${panel.text}`);
  return admin.click(panel.message, 'Close the poll now');
}

/** A world in which one vote is enough for a seat in the council: the tests that are not about the number of votes. */
export function startWithOneVote({ gamemodes = TEST_GAMEMODES, ...options }: WorldOptions = {}): Promise<World> {
  if (gamemodes === 'default') throw new Error('not for the production gamemodes');
  return World.start({
    ...options,
    gamemodes: gamemodes.map((gamemode) => {
      const { tournament } = gamemode;
      const base = tournament?.settings?.base;
      const extra = { councilMinVotes: 1, ...base?.extra };
      return {
        ...gamemode,
        tournament: { ...tournament, settings: { ...tournament?.settings, base: { ...base, extra } } },
      };
    }),
  });
}
