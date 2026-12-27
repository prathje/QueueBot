/**
 * Simulated players: they fill up a tournament that somebody wants to try out alone (see tournament/service/sims.ts).
 * Pure. Everything that shows or looks up a player asks here whether there is an account behind the id.
 */

/** Discord's ids are digits only: this can never be the id of an account. */
const TEST_PLAYER_ID = /^sim-([1-9]\d{0,3})$/;

export const TEST_PLAYER_MARK = '🤖';

export const testPlayerId = (number: number): string => `sim-${number}`;

export const isTestPlayer = (playerId: string): boolean => TEST_PLAYER_ID.test(playerId);

/** "🤖 Sim 3"; null: a real player. */
export function testPlayerName(playerId: string): string | null {
  const number = TEST_PLAYER_ID.exec(playerId)?.[1];
  return number === undefined ? null : `${TEST_PLAYER_MARK} Sim ${number}`;
}

/** How a player is named in a message: a mention, or the name of a simulated player, whom nobody can mention. */
export const mention = (playerId: string): string => testPlayerName(playerId) ?? `<@${playerId}>`;

export const withoutTestPlayers = (playerIds: readonly string[]): string[] =>
  playerIds.filter((playerId) => !isTestPlayer(playerId));
