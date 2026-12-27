/**
 * Utility functions
 */

/**
 * Shuffles an array in place and returns it.
 * Uses Fisher-Yates shuffle algorithm for uniform distribution.
 * @param array The array to shuffle (modified in place)
 * @returns The shuffled array
 */
export function shuffle<T>(array: T[]): T[] {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

/**
 * Creates a shuffled copy of an array without modifying the original.
 * @param array The array to shuffle
 * @returns A new shuffled array
 */
export function shuffled<T>(array: T[]): T[] {
  return shuffle([...array]);
}

/**
 * Selects a random element from an array.
 * @param array The array to select from
 * @returns A random element from the array
 */
export function randomElement<T>(array: T[]): T {
  if (array.length === 0) {
    throw new Error('Cannot select random element from empty array');
  }
  const randomIndex = Math.floor(Math.random() * array.length);
  return array[randomIndex];
}

/**
 * Generates all possible combinations of elements from an array.
 * @param array The array to generate combinations from
 * @param size The size of each combination
 * @returns An array of all possible combinations
 */
export function generateCombinations<T>(array: T[], size: number): T[][] {
  if (size === 0) return [[]];
  if (array.length === 0) return [];

  const [first, ...rest] = array;
  const withFirst = generateCombinations(rest, size - 1).map((combo) => [first, ...combo]);
  const withoutFirst = generateCombinations(rest, size);

  return [...withFirst, ...withoutFirst];
}

/**
 * What an admin typed as a match id, in the form ids are compared in: without surrounding blanks or backticks, in
 * lower case, and without the `match-` (or `#match-`) of a channel name that was copied whole.
 */
export function normaliseMatchIdInput(input: string): string {
  return input
    .trim()
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/^#?match-/, '');
}

/** How far the time a click carries may lie behind the bot's own clock when the click arrives. */
export const MAX_CLICK_DELAY_MS = 3000;

/**
 * When a click was made, by Discord's clock (`interaction.createdTimestamp`), for whoever judges it by a deadline. Asked
 * for when the click arrives. Discord gives the bot three seconds to answer, so nothing real is older; a clock that is
 * off by more must not open a door that is closed, and nothing was clicked in the future.
 */
export function clickTime(createdTimestamp: number | undefined, now: number): number {
  if (createdTimestamp === undefined || !Number.isFinite(createdTimestamp)) return now;
  return Math.min(now, Math.max(createdTimestamp, now - MAX_CLICK_DELAY_MS));
}
