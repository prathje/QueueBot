/** Driving the council console in the end-to-end tests: opening its menus, confirming, undoing. */
import { PermissionFlagsBits } from 'discord.js';
import type { TournamentState } from '../../src/tournament/types';
import { EmulatedMessage, InteractionResult, ScriptedPlayer, World } from '../emulator';
import { MESSAGE_UPDATE_MS } from './helpers';
import { coreState, councilChannel, lastTournament, StoredTournament } from './tournament_helpers';

/** Gives somebody the council channel, as an administrator does in Discord. */
export function appoint(world: World, name: string, gamemodeId = 'duel'): ScriptedPlayer {
  const member = world.player(name);
  world.discord.setOverwriteManually(councilChannel(world, gamemodeId), member.user, {
    allow: PermissionFlagsBits.ViewChannel,
  });
  return member;
}

export const dismiss = (world: World, member: ScriptedPlayer, gamemodeId = 'duel'): void =>
  world.discord.removeOverwriteManually(councilChannel(world, gamemodeId), member.user);

/** The console message whose id is stored. */
export function consoleOf(world: World, gamemodeId = 'duel'): EmulatedMessage {
  const id = lastTournament(world, gamemodeId).meta.council?.consoleMessageId;
  const found = councilChannel(world, gamemodeId).history.find((message) => message.id === id);
  if (!found) throw new Error(`There is no console ${id} in the council channel`);
  return found;
}

/** Everything in the council channel but consoles. */
export const auditPosts = (world: World, gamemodeId = 'duel'): EmulatedMessage[] =>
  councilChannel(world, gamemodeId).history.filter((message) => !message.embed);

export const lastPost = (world: World): EmulatedMessage => auditPosts(world)[auditPosts(world).length - 1];

/** The post whose text matches; the newest one. */
export function postWith(world: World, text: string | RegExp): EmulatedMessage {
  const found = auditPosts(world).filter((message) =>
    typeof text === 'string' ? message.content.includes(text) : text.test(message.content),
  );
  if (found.length === 0) {
    throw new Error(
      `No post with ${text}. Posts:\n${auditPosts(world)
        .map((message) => message.content)
        .join('\n')}`,
    );
  }
  return found[found.length - 1];
}

/** Opens a menu of the console and picks, one after the other. A pick that starts with "=" is typed into the form. */
export async function openMenu(
  world: World,
  member: ScriptedPlayer,
  button: string,
  ...picks: string[]
): Promise<InteractionResult> {
  let panel = await member.click(consoleOf(world), button);
  for (const pick of picks) {
    if (!panel.message) throw new Error(`No menu to pick ${pick} from: ${panel.text}`);
    if (pick.startsWith('=')) {
      panel = await member.submit(await member.click(panel.message, /^Enter/), { value: pick.slice(1) });
    } else panel = await member.select(panel.message, pick);
  }
  return panel;
}

/** Confirms the open menu; with a reason or a public note through the form. */
export async function confirmMenu(
  world: World,
  member: ScriptedPlayer,
  panel: InteractionResult,
  form?: { reason?: string; note?: string },
): Promise<InteractionResult> {
  if (!panel.message) throw new Error(`Nothing to confirm: ${panel.text}`);
  const done = form
    ? await member.submit(await member.click(panel.message, /^Confirm( with a reason)?…$/), form)
    : await member.click(panel.message, 'Confirm');
  await world.advance(MESSAGE_UPDATE_MS);
  return done;
}

/** A whole decision: menu, picks, confirm. Fails when it was not carried out. */
export async function decide(
  world: World,
  member: ScriptedPlayer,
  button: string,
  picks: string[] = [],
  form?: { reason?: string; note?: string },
): Promise<InteractionResult> {
  const panel = await openMenu(world, member, button, ...picks);
  const done = await confirmMenu(world, member, panel, form);
  if (!done.content.startsWith('✅')) throw new Error(`Not carried out: ${done.content}`);
  return done;
}

/** Presses Undo under a post and confirms. */
export async function undo(
  world: World,
  member: ScriptedPlayer,
  post: EmulatedMessage,
  form?: { reason?: string; note?: string },
): Promise<InteractionResult> {
  const panel = await member.click(post, 'Undo');
  const done = await confirmMenu(world, member, panel, form);
  if (!done.content.startsWith('✅')) throw new Error(`Not undone: ${done.content}`);
  return done;
}

export const stateOf = (world: World): TournamentState => coreState(lastTournament(world));

/** The state without what only grows (the log itself): two tournaments with the same are in the same place. */
export function comparable(state: TournamentState): unknown {
  const { events: _events, reverted: _reverted, skipped: _skipped, ...rest } = state;
  return JSON.parse(JSON.stringify(rest));
}

/** Every rating as it is stored, one line each. */
export const ratingRows = (world: World): string[] =>
  world
    .ratings()
    .map((row) => `${row.player} ${row.matchId} ${row.before.mu} ${row.after.mu} ${row.after.sigma}`)
    .sort();

/** The results of its matches that the log of a tournament accepts, "<match>:<winning team>". */
export const loggedResults = (stored: StoredTournament): string[] =>
  Object.values(coreState(stored).encounters)
    .flatMap((encounter) => encounter.games)
    .filter((game) => game.matchId && game.result)
    .map((game) => `${game.matchId}:${game.result!.winner === 'A' ? 1 : 2}`)
    .sort();

/**
 * The stored results that count are exactly those of the log, and the ratings are those of a computation from scratch.
 * Without the first a recomputation from wrong results would agree with ratings that are just as wrong.
 */
export async function expectRatingsFollowLog(world: World, stored = lastTournament(world)): Promise<void> {
  await world.settle();
  const results = world.results({ tournamentId: stored.record.id }).filter((row) => row.acceptance === 'accepted');
  expect(results.map((row) => `${row.matchId}:${row.winningTeam}`).sort()).toEqual(loggedResults(stored));
  const rated = new Set(results.filter((row) => row.rated !== false).map((row) => row.matchId));
  const now = ratingRows(world);
  for (const { matchId } of results) {
    expect(`${matchId} ${now.some((row) => row.includes(` ${matchId} `))}`).toBe(`${matchId} ${rated.has(matchId)}`);
  }
  await world.drive((world.bot as any).gamemodes.get('duel').recomputeRatings());
  expect(ratingRows(world)).toEqual(now);
}

/** The newest question to the council who gets the open place of a team. */
export const placeQuestion = (world: World): EmulatedMessage => postWith(world, 'is short of a player (left:');

/** Gives the open place to a standby player with the button under the question; the first of them unless named. */
export async function fillOpenPlace(world: World, member: ScriptedPlayer, name?: string): Promise<InteractionResult> {
  const label = name === undefined ? /^Replace with/ : `Replace with ${name}`;
  const done = await confirmMenu(world, member, await member.click(placeQuestion(world), label));
  if (!done.content.startsWith('✅')) throw new Error(`Not filled: ${done.content}`);
  return done;
}
