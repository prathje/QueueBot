/**
 * The clicks of a gamemode on their way through the bot: in which order they came, when they were made, and which of
 * them are not dealt with yet.
 *
 * A click is judged by when it was MADE, not by when the bot gets to it: with a slow storage and many players at once
 * that can be seconds later. So a deadline (the start, the end of a poll) does two things. Whoever clicked before it is
 * let in although it has passed meanwhile (`ButtonContext.clickedAt`), and what happens at the deadline waits until
 * those clicks are through (`waiting`, `settled`).
 */

/** A click waits at most this long for the acknowledgement of the clicks that arrived before it. */
export const CLICK_TURN_MS = 2500;
/** What is due does not wait longer than this for clicks that were made before: something hangs then. */
export const CLICK_WAIT_MS = 30 * 1000;

export interface ClickPlace {
  /** Resolves when all clicks that came before have had their turn. */
  turn: Promise<unknown>;
  /** The click has asked for the lock, or is given up: the next one's turn. */
  leave: () => void;
  /** The click is dealt with: what it changes is stored, or it is given up. */
  done: () => void;
}

export class Clicks {
  /** Resolves when every click that has arrived so far has had its turn. */
  private arrivals: Promise<unknown> = Promise.resolve();
  private readonly open = new Map<symbol, { clickedAt: number; settled: Promise<void> }>();

  /**
   * A click has arrived: takes its place in the order. Called before anything is awaited, because acknowledging a click
   * takes a request, and those overtake each other. An acknowledgement that hangs holds the others up for CLICK_TURN_MS
   * at most.
   */
  arrive(clickedAt: number): ClickPlace {
    const turn = this.arrivals;
    let leave!: () => void;
    const left = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CLICK_TURN_MS);
      leave = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.arrivals = Promise.all([turn, left]);

    const key = Symbol('click');
    let settle!: () => void;
    this.open.set(key, { clickedAt, settled: new Promise<void>((resolve) => (settle = resolve)) });
    const done = (): void => {
      leave();
      this.open.delete(key);
      settle();
    };
    return { turn, leave, done };
  }

  /** Whether a click that was made before `deadline` is not dealt with yet, and may still be waited for at `now`. */
  waiting(deadline: number, now: number): boolean {
    if (now >= deadline + CLICK_WAIT_MS) return false;
    return [...this.open.values()].some(({ clickedAt }) => clickedAt < deadline);
  }

  /** Resolves when no click from before `deadline` is left, or it would be waited for no longer. Not under the lock. */
  async settled(deadline: number, now: () => number): Promise<void> {
    while (this.waiting(deadline, now())) {
      const before = [...this.open.values()].filter(({ clickedAt }) => clickedAt < deadline);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(1, deadline + CLICK_WAIT_MS - now()));
      });
      await Promise.race([Promise.all(before.map(({ settled }) => settled)), late]);
      clearTimeout(timer);
    }
  }
}
