/** The lock of the tournament service (src/tournament/service/lock.ts): exclusive, and re-entry fails loudly. */
import { LockReentryError, ServiceLock } from '../../src/tournament/service/lock';
import { createDeferred, flushPromises, silenceConsole } from '../helpers/discord_fakes';

describe('ServiceLock', () => {
  let lock: ServiceLock;

  beforeEach(() => {
    silenceConsole();
    lock = new ServiceLock('test');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs one holder at a time, in the order they asked, and passes on what each returns', async () => {
    const log: string[] = [];
    const work = (name: string) =>
      lock.runExclusive(async () => {
        log.push(`${name} in`);
        await flushPromises();
        log.push(`${name} out`);
        return name;
      });

    await expect(Promise.all([work('a'), work('b'), work('c')])).resolves.toEqual(['a', 'b', 'c']);

    expect(log).toEqual(['a in', 'a out', 'b in', 'b out', 'c in', 'c out']);
  });

  it('knows whether the caller runs inside it', async () => {
    const gate = createDeferred();
    expect(lock.heldByCaller()).toBe(false);

    const holder = lock.runExclusive(async () => {
      expect(lock.heldByCaller()).toBe(true);
      await gate.promise;
      expect(lock.heldByCaller()).toBe(true);
    });
    await flushPromises();
    // The lock is taken, but not by this code.
    expect(lock.heldByCaller()).toBe(false);

    gate.resolve();
    await holder;
    expect(lock.heldByCaller()).toBe(false);
  });

  it('rejects instead of hanging when it is asked for from inside, and logs the mistake', async () => {
    const inner = jest.fn(async () => undefined);

    await expect(lock.runExclusive(() => lock.runExclusive(inner))).rejects.toBeInstanceOf(LockReentryError);

    expect(inner).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.any(LockReentryError));
  });

  it('recognises re-entry behind awaits and in a timer started inside', async () => {
    const deep = async () => {
      await flushPromises();
      await lock.runExclusive(async () => undefined);
    };
    await expect(lock.runExclusive(deep)).rejects.toThrow(
      "the lock 'test' was asked for by code that already holds it",
    );

    const viaTimer = () =>
      new Promise<void>((resolve, reject) => {
        setTimeout(() => lock.runExclusive(async () => undefined).then(resolve, reject), 0);
      });
    await expect(lock.runExclusive(viaTimer)).rejects.toBeInstanceOf(LockReentryError);
  });

  it('lets detached work that was started inside take the lock later', async () => {
    const log: string[] = [];
    let later!: Promise<void>;

    await lock.runExclusive(async () => {
      later = lock.detached(async () => {
        expect(lock.heldByCaller()).toBe(false);
        await lock.runExclusive(async () => {
          log.push('detached');
        });
      });
      expect(lock.heldByCaller()).toBe(true);
      await flushPromises();
      log.push('holder done');
    });
    await later;

    expect(log).toEqual(['holder done', 'detached']);
  });

  it('lets a timer that was started detached take the lock after the section is over', async () => {
    const fired = createDeferred<string>();

    await lock.runExclusive(async () => {
      lock.detached(() => {
        setTimeout(() => lock.runExclusive(async () => 'timer').then(fired.resolve, fired.reject), 0);
      });
    });

    await expect(fired.promise).resolves.toBe('timer');
  });

  it('is free again after its holder failed, whether by rejecting, throwing or re-entry', async () => {
    const error = new Error('broken');
    const failures = [
      lock.runExclusive(async () => Promise.reject(error)),
      lock.runExclusive(() => {
        throw error;
      }),
    ];
    const waiting = lock.runExclusive(async () => 'next');

    await expect(failures[0]).rejects.toBe(error);
    await expect(failures[1]).rejects.toBe(error);
    await expect(waiting).resolves.toBe('next');

    await expect(lock.runExclusive(() => lock.runExclusive(async () => undefined))).rejects.toThrow(LockReentryError);
    await expect(lock.runExclusive(async () => 'again')).resolves.toBe('again');
  });

  it('does not mistake another lock for itself', async () => {
    const other = new ServiceLock('other');

    await expect(lock.runExclusive(() => other.runExclusive(async () => 'both'))).resolves.toBe('both');
  });
});
