import { MessageUpdater } from '../src/utils/message_updater';
import {
  advanceTime,
  createFakeMessage,
  failOnce,
  FakeMessage,
  flushPromises,
  silenceConsole,
  useFakeTimersKeepingImmediate,
} from './helpers/discord_fakes';

const DEFAULT_DELAY = 750;

describe('MessageUpdater', () => {
  let message: FakeMessage;

  const create = (delay?: number) => new MessageUpdater(message as any, delay);

  beforeEach(() => {
    useFakeTimersKeepingImmediate();
    silenceConsole();
    message = createFakeMessage();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('update', () => {
    test('does not edit synchronously', () => {
      const updater = create();

      updater.update({ content: 'a' });

      expect(message.edit).not.toHaveBeenCalled();
    });

    test('the first edit waits for the delay counted from construction (750 ms by default)', async () => {
      const updater = create();

      updater.update({ content: 'a' });
      await advanceTime(DEFAULT_DELAY - 1);
      expect(message.edits).toEqual([]);

      await advanceTime(1);
      expect(message.edits).toEqual([{ content: 'a' }]);
    });

    test('an update long after construction is sent on the next timer tick', async () => {
      const updater = create();
      await advanceTime(5000);

      updater.update({ content: 'a' });
      expect(message.edit).not.toHaveBeenCalled();

      await advanceTime(0);
      expect(message.edits).toEqual([{ content: 'a' }]);
    });

    test('honours a custom delay', async () => {
      const updater = create(200);

      updater.update({ content: 'a' });
      await advanceTime(199);
      expect(message.edits).toEqual([]);

      await advanceTime(1);
      expect(message.edits).toEqual([{ content: 'a' }]);
    });

    test('coalesces updates within the delay into one edit with the latest payload', async () => {
      const updater = create();

      updater.update({ content: 'a' });
      updater.update({ content: 'b' });
      await advanceTime(300);
      updater.update({ content: 'c' });
      await advanceTime(5000);

      expect(message.edits).toEqual([{ content: 'c' }]);
    });

    test('a steady stream of updates cannot postpone the edit: it throttles, it does not debounce', async () => {
      const updater = create();

      for (let i = 0; i < 7; i++) {
        updater.update({ content: `update ${i}` });
        await advanceTime(100);
      }
      // 700 ms after construction: nothing yet, but the edit is due at 750 ms despite the constant updates.
      expect(message.edits).toEqual([]);

      await advanceTime(50);
      expect(message.edits).toEqual([{ content: 'update 6' }]);
    });

    test('keeps at least the delay between two edits', async () => {
      const updater = create();
      updater.update({ content: 'a' });
      await advanceTime(DEFAULT_DELAY);
      expect(message.edits).toHaveLength(1);

      await advanceTime(100);
      updater.update({ content: 'b' });
      await advanceTime(DEFAULT_DELAY - 100 - 1);
      expect(message.edits).toHaveLength(1);

      await advanceTime(1);
      expect(message.edits).toEqual([{ content: 'a' }, { content: 'b' }]);
    });

    test('sends every burst once: one edit per delay window, always the latest state', async () => {
      const updater = create(100);

      for (let i = 1; i <= 10; i++) {
        updater.update({ content: `state ${i}` });
        await advanceTime(30);
      }
      await advanceTime(1000);

      const contents = message.edits.map((edit) => edit.content);
      expect(contents.length).toBeGreaterThan(1);
      expect(contents.length).toBeLessThan(10);
      expect(contents[contents.length - 1]).toBe('state 10');
      // never goes back to an older state
      const numbers = contents.map((content: string) => Number(content.split(' ')[1]));
      expect([...numbers].sort((a, b) => a - b)).toEqual(numbers);
    });

    test('does not edit again without a new update', async () => {
      const updater = create();
      updater.update({ content: 'a' });

      await advanceTime(10 * DEFAULT_DELAY);

      expect(message.edit).toHaveBeenCalledTimes(1);
    });

    test('passes the payload object through unchanged', async () => {
      const updater = create();
      const payload = { content: 'a', embeds: [], components: [] };

      updater.update(payload);
      await advanceTime(DEFAULT_DELAY);

      expect(message.edit).toHaveBeenCalledWith(payload);
    });
  });

  describe('forceUpdate', () => {
    test('sends the pending update immediately', async () => {
      const updater = create();
      updater.update({ content: 'a' });

      await updater.forceUpdate();

      expect(message.edits).toEqual([{ content: 'a' }]);
    });

    test('cancels the scheduled edit, so the update is not sent twice', async () => {
      const updater = create();
      updater.update({ content: 'a' });
      await updater.forceUpdate();

      await advanceTime(10 * DEFAULT_DELAY);

      expect(message.edit).toHaveBeenCalledTimes(1);
    });

    test('does nothing when no update is pending', async () => {
      const updater = create();

      await updater.forceUpdate();
      updater.update({ content: 'a' });
      await advanceTime(DEFAULT_DELAY);
      await updater.forceUpdate();

      expect(message.edits).toEqual([{ content: 'a' }]);
    });

    test('resolves only after the edit has finished', async () => {
      const updater = create();
      let finishEdit!: () => void;
      message.edit.mockImplementationOnce(() => new Promise<void>((resolve) => (finishEdit = resolve)));
      updater.update({ content: 'a' });
      let resolved = false;

      const forced = updater.forceUpdate().then(() => {
        resolved = true;
      });
      await flushPromises();
      expect(resolved).toBe(false);

      finishEdit();
      await forced;
      expect(resolved).toBe(true);
    });

    test('counts as an edit for the delay of the following update', async () => {
      const updater = create();
      await advanceTime(5000);
      updater.update({ content: 'a' });
      await updater.forceUpdate();

      updater.update({ content: 'b' });
      await advanceTime(DEFAULT_DELAY - 1);
      expect(message.edits).toHaveLength(1);

      await advanceTime(1);
      expect(message.edits).toEqual([{ content: 'a' }, { content: 'b' }]);
    });
  });

  describe('destroy', () => {
    test('drops a pending update', async () => {
      const updater = create();
      updater.update({ content: 'a' });

      updater.destroy();
      await advanceTime(10 * DEFAULT_DELAY);

      expect(message.edit).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    test('leaves nothing for forceUpdate to send', async () => {
      const updater = create();
      updater.update({ content: 'a' });

      updater.destroy();
      await updater.forceUpdate();

      expect(message.edit).not.toHaveBeenCalled();
    });

    test('is harmless without a pending update and when called twice', () => {
      const updater = create();

      expect(() => {
        updater.destroy();
        updater.destroy();
      }).not.toThrow();
    });
  });

  describe('when the edit fails', () => {
    test('a scheduled edit that rejects is swallowed', async () => {
      const updater = create();
      failOnce(message.edit);
      updater.update({ content: 'a' });

      // flushPromises (inside advanceTime) would surface an unhandled rejection as a test failure.
      await advanceTime(DEFAULT_DELAY);

      expect(message.edit).toHaveBeenCalledTimes(1);
    });

    test('forceUpdate resolves even though the edit rejects', async () => {
      const updater = create();
      failOnce(message.edit);
      updater.update({ content: 'a' });

      await expect(updater.forceUpdate()).resolves.toBeUndefined();
    });

    test('the failed payload is tried again, with longer and longer waits, until it gets through', async () => {
      const updater = create();
      failOnce(message.edit);
      failOnce(message.edit);
      updater.update({ content: 'a' });

      await advanceTime(DEFAULT_DELAY);
      expect(message.edit).toHaveBeenCalledTimes(1);
      await advanceTime(1000);
      expect(message.edit).toHaveBeenCalledTimes(2);
      await advanceTime(1999);
      expect(message.edit).toHaveBeenCalledTimes(2);
      await advanceTime(1);
      expect(message.edits).toEqual([{ content: 'a' }]);
      expect(jest.getTimerCount()).toBe(0);
    });

    test('gives up after a while, and the next update tries again', async () => {
      const updater = create();
      message.edit.mockRejectedValue(new Error('Discord is down'));
      updater.update({ content: 'a' });
      for (let i = 0; i < 20; i++) await advanceTime(60_000);
      expect(message.edit).toHaveBeenCalledTimes(10);
      expect(jest.getTimerCount()).toBe(0);

      updater.update({ content: 'b' });
      await advanceTime(DEFAULT_DELAY);
      expect(message.edit).toHaveBeenCalledTimes(11);
    });

    test('a failed payload never replaces a newer one', async () => {
      const updater = create();
      let refuse!: (error: Error) => void;
      message.edit.mockImplementationOnce(() => new Promise<void>((_, reject) => (refuse = reject)));
      updater.update({ content: 'old' });
      await advanceTime(DEFAULT_DELAY);
      updater.update({ content: 'new' });
      await advanceTime(5 * DEFAULT_DELAY);
      // One edit at a time: the new one waits for the answer to the old one.
      expect(message.edit).toHaveBeenCalledTimes(1);

      refuse(new Error('Discord is down'));
      await advanceTime(1000);
      expect(message.edits).toEqual([{ content: 'new' }]);
    });

    test('destroy ends the tries', async () => {
      const updater = create();
      failOnce(message.edit);
      updater.update({ content: 'a' });
      await advanceTime(DEFAULT_DELAY);
      updater.destroy();
      await advanceTime(60_000);
      expect(message.edit).toHaveBeenCalledTimes(1);
    });

    test('a message that is gone is posted again, once, and that one is edited from then on', async () => {
      const again = createFakeMessage();
      const repost = jest.fn(async () => again as any);
      const updater = new MessageUpdater(message as any, DEFAULT_DELAY, repost);
      message.edit.mockRejectedValue(Object.assign(new Error('Unknown Message'), { code: 10008 }));

      updater.update({ content: 'a' });
      await advanceTime(DEFAULT_DELAY);
      expect(repost.mock.calls).toEqual([[{ content: 'a' }]]);

      updater.update({ content: 'b' });
      await advanceTime(DEFAULT_DELAY);
      expect(again.edits).toEqual([{ content: 'b' }]);
      expect(repost).toHaveBeenCalledTimes(1);
    });

    test('later updates still go out', async () => {
      const updater = create();
      failOnce(message.edit);
      updater.update({ content: 'a' });
      await advanceTime(DEFAULT_DELAY);

      updater.update({ content: 'b' });
      await advanceTime(DEFAULT_DELAY);

      expect(message.edits).toEqual([{ content: 'b' }]);
    });

    test('an edit that throws synchronously is swallowed as well', async () => {
      const updater = create();
      message.edit.mockImplementationOnce(() => {
        throw new Error('sync failure');
      });
      updater.update({ content: 'a' });

      await advanceTime(DEFAULT_DELAY);
      updater.update({ content: 'b' });
      await advanceTime(DEFAULT_DELAY);

      expect(message.edits).toEqual([{ content: 'b' }]);
    });
  });
});
