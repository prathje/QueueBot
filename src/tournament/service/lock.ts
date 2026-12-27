/**
 * The lock of a TournamentService: one holder at a time, and NOT reentrant. Asking for it from code that already
 * holds it would wait for itself forever (and with it the gamemode's tick, the shared tick loop and the shutdown),
 * so that mistake is detected and thrown instead: the lock knows, through the async context, whether the caller
 * runs inside it.
 *
 * Because the context is inherited by everything that is started inside the lock (a timer, a match with its own
 * timers, a DM that is not awaited), work that outlives the locked section must be started with `detached()`:
 * otherwise it would still look like "inside the lock" later, when it legitimately asks for the lock again.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export class LockReentryError extends Error {
  constructor(name: string) {
    super(
      `the lock '${name}' was asked for by code that already holds it; this would hang forever. ` +
        'Use the inner (lock-free) version of the method inside the lock.',
    );
    this.name = 'LockReentryError';
  }
}

export class ServiceLock {
  /**
   * Resolves when everybody who has asked so far is done. A chain and not utils/mutex, which is not fair: there a
   * newcomer can get in before those who wait, and here the order of the clicks decides who gets a place.
   */
  private last: Promise<void> = Promise.resolve();
  private readonly holder = new AsyncLocalStorage<true>();

  constructor(private readonly name: string) {}

  /** Whether the calling code runs inside the lock. */
  heldByCaller(): boolean {
    return this.holder.getStore() === true;
  }

  /** Runs `callback` alone. Rejects with LockReentryError (and logs it) when the caller already holds the lock. */
  async runExclusive<T>(callback: () => Promise<T>): Promise<T> {
    if (this.heldByCaller()) {
      const error = new LockReentryError(this.name);
      console.error(error);
      throw error;
    }
    const before = this.last;
    let release!: () => void;
    this.last = new Promise<void>((resolve) => {
      release = resolve;
    });
    await before;
    try {
      return await this.holder.run(true, callback);
    } finally {
      release();
    }
  }

  /** Starts work that is not part of the locked section (it may ask for the lock later). */
  detached<T>(start: () => T): T {
    return this.holder.exit(start);
  }
}
