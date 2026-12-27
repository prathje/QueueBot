/** Waiting that ends: nothing of the tournament layer may hang because somebody else does. */

export class TimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} took longer than ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

/** The outcome of `work`, or a TimeoutError after `ms`. The work itself is not stopped. Leaves no timer behind. */
export async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(what, ms)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `work` for every item, at most `limit` at a time, and stops starting new ones after `ms`. Never throws. */
export async function forEachBounded<T>(
  items: readonly T[],
  options: { limit: number; ms: number; what: string },
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let stopped = false;
  const worker = async (): Promise<void> => {
    while (!stopped && next < items.length) {
      const item = items[next++];
      try {
        await work(item);
      } catch (error) {
        console.error(`Error in ${options.what}:`, error);
      }
    }
  };
  try {
    await withTimeout(
      Promise.all(Array.from({ length: Math.min(options.limit, items.length) }, worker)),
      options.ms,
      options.what,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
  } finally {
    stopped = true;
  }
}
