import { Mutex } from '../src/utils/mutex';

/** A promise plus its resolver, to hold a critical section open from the test. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Let every pending microtask chain run until it blocks on something the test controls. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await Promise.resolve();
  }
}

describe('Mutex', () => {
  describe('runExclusive', () => {
    test('runs the callback and resolves with its result', async () => {
      const mutex = new Mutex();

      await expect(mutex.runExclusive(async () => 42)).resolves.toBe(42);
    });

    test('starts an uncontended callback without waiting for anything else', async () => {
      const mutex = new Mutex();
      const callback = jest.fn(async () => undefined);

      const done = mutex.runExclusive(callback);
      await settle();

      expect(callback).toHaveBeenCalledTimes(1);
      await done;
    });

    test('never runs two callbacks at the same time', async () => {
      const mutex = new Mutex();
      let active = 0;
      let maxActive = 0;

      const task = async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        // several async hops inside the critical section
        for (let i = 0; i < 5; i++) await Promise.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        active--;
      };

      await Promise.all(Array.from({ length: 10 }, () => mutex.runExclusive(task)));

      expect(maxActive).toBe(1);
      expect(active).toBe(0);
    });

    test('a waiting callback does not start before the running one has finished', async () => {
      const mutex = new Mutex();
      const first = gate();
      const events: string[] = [];

      const one = mutex.runExclusive(async () => {
        events.push('first start');
        await first.promise;
        events.push('first end');
      });
      const two = mutex.runExclusive(async () => {
        events.push('second start');
      });

      await settle();
      expect(events).toEqual(['first start']);

      first.open();
      await Promise.all([one, two]);
      expect(events).toEqual(['first start', 'first end', 'second start']);
    });

    test('runs waiting callbacks in the order they asked for the lock', async () => {
      const mutex = new Mutex();
      const first = gate();
      const order: number[] = [];

      const tasks = [
        mutex.runExclusive(async () => {
          await first.promise;
          order.push(0);
        }),
        ...[1, 2, 3, 4, 5].map((n) =>
          mutex.runExclusive(async () => {
            await Promise.resolve();
            order.push(n);
          }),
        ),
      ];

      await settle();
      first.open();
      await Promise.all(tasks);

      expect(order).toEqual([0, 1, 2, 3, 4, 5]);
    });

    test('releases the lock when the callback rejects and passes the error on', async () => {
      const mutex = new Mutex();
      const error = new Error('boom');

      await expect(
        mutex.runExclusive(async () => {
          throw error;
        }),
      ).rejects.toBe(error);

      await expect(mutex.runExclusive(async () => 'next')).resolves.toBe('next');
    });

    test('releases the lock when the callback throws synchronously', async () => {
      const mutex = new Mutex();

      await expect(
        mutex.runExclusive((() => {
          throw new Error('sync boom');
        }) as () => Promise<void>),
      ).rejects.toThrow('sync boom');

      await expect(mutex.runExclusive(async () => 'next')).resolves.toBe('next');
    });

    test('a failing callback does not affect the callbacks waiting behind it', async () => {
      const mutex = new Mutex();
      const first = gate();
      const order: string[] = [];

      const failing = mutex.runExclusive(async () => {
        await first.promise;
        order.push('failing');
        throw new Error('boom');
      });
      const second = mutex.runExclusive(async () => {
        order.push('second');
        return 2;
      });
      const third = mutex.runExclusive(async () => {
        order.push('third');
        return 3;
      });

      first.open();

      await expect(failing).rejects.toThrow('boom');
      await expect(second).resolves.toBe(2);
      await expect(third).resolves.toBe(3);
      expect(order).toEqual(['failing', 'second', 'third']);
    });

    test('stays exclusive when a new caller arrives at the moment the lock is released', async () => {
      const mutex = new Mutex();
      const first = gate();
      let active = 0;
      let maxActive = 0;
      const task = async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        await Promise.resolve();
        active--;
      };

      const late: Promise<void>[] = [];
      const one = mutex.runExclusive(async () => {
        await first.promise;
      });
      const waiting = [mutex.runExclusive(task), mutex.runExclusive(task)];
      // Queue a newcomer right behind the release, while the two waiters are being woken up.
      const released = one.then(() => {
        late.push(mutex.runExclusive(task));
      });

      first.open();
      await released;
      await Promise.all([...waiting, ...late]);

      expect(late).toHaveLength(1);
      expect(maxActive).toBe(1);
    });

    test('two mutexes do not block each other', async () => {
      const a = new Mutex();
      const b = new Mutex();
      const hold = gate();
      const events: string[] = [];

      const held = a.runExclusive(async () => {
        await hold.promise;
        events.push('a');
      });
      await b.runExclusive(async () => {
        events.push('b');
      });

      expect(events).toEqual(['b']);
      hold.open();
      await held;
      expect(events).toEqual(['b', 'a']);
    });
  });

  describe('acquire / release', () => {
    test('acquire resolves immediately on a free mutex', async () => {
      const mutex = new Mutex();

      await expect(mutex.acquire()).resolves.toBeUndefined();
    });

    test('a second acquire waits until release', async () => {
      const mutex = new Mutex();
      await mutex.acquire();
      let acquired = false;

      const second = mutex.acquire().then(() => {
        acquired = true;
      });
      await settle();
      expect(acquired).toBe(false);

      mutex.release();
      await second;
      expect(acquired).toBe(true);
    });

    test('each release lets exactly one waiter through', async () => {
      const mutex = new Mutex();
      await mutex.acquire();
      const through: number[] = [];
      [1, 2, 3].forEach((n) => void mutex.acquire().then(() => through.push(n)));

      await settle();
      expect(through).toEqual([]);

      mutex.release();
      await settle();
      expect(through).toEqual([1]);

      mutex.release();
      await settle();
      expect(through).toEqual([1, 2]);

      mutex.release();
      await settle();
      expect(through).toEqual([1, 2, 3]);
    });

    test('releasing a free mutex is harmless', async () => {
      const mutex = new Mutex();

      expect(() => mutex.release()).not.toThrow();
      mutex.release();

      await expect(mutex.runExclusive(async () => 'ok')).resolves.toBe('ok');
    });
  });
});
