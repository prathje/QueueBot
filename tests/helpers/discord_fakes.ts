/**
 * Minimal discord.js fakes for service tests. No network, no real discord.js classes.
 *
 * Every method that talks to Discord is a jest.fn with a working default implementation, so a test can assert on
 * calls and make a single call fail:
 *
 *   const guild = createFakeGuild();
 *   const client = createFakeClient();
 *   ... run code that creates channels ...
 *   const channel = guild.createdChannels[0];
 *   failOnce(channel.send);            // next send rejects, later ones work again
 *   failAlways(channel.delete);        // every delete rejects
 *
 * Objects are typed loosely on purpose; pass them to production code with `as any`.
 */
import { EventEmitter } from 'events';

export interface FakeMessage {
  id: string;
  /** The payload the message was created with. */
  payload: any;
  /** Every payload passed to edit(), oldest first. */
  edits: any[];
  deleted: boolean;
  edit: jest.Mock;
  delete: jest.Mock;
}

export interface FakeUser {
  id: string;
  username: string;
  /** DMs sent to this user, oldest first. */
  sentMessages: FakeMessage[];
  send: jest.Mock;
}

export interface FakeChannel {
  id: string;
  name: string;
  type: unknown;
  /** The options passed to guild.channels.create (undefined for channels added with addChannel). */
  options: any;
  deleted: boolean;
  /** Messages sent to this channel, oldest first. */
  sentMessages: FakeMessage[];
  /** messages.fetch() resolves to sentMessages (an array, which is enough for `.find`). */
  messages: { fetch: jest.Mock };
  send: jest.Mock;
  delete: jest.Mock;
}

export interface FakeGuild {
  id: string;
  roles: { everyone: { id: string } };
  channels: { create: jest.Mock; fetch: jest.Mock; cache: { find(predicate: (channel: any) => boolean): any } };
  /** Channels created through channels.create, in creation order (also contains deleted ones). */
  createdChannels: FakeChannel[];
  /** Registers a pre-existing channel so that channels.fetch(id) finds it. */
  addChannel(id: string): FakeChannel;
  /** Looks a channel up without going through the fetch mock. Deleted channels are not returned. */
  getChannel(id: string): FakeChannel | undefined;
}

export interface FakeClient extends EventEmitter {
  user: { id: string };
  users: { fetch: jest.Mock };
  /** The user object users.fetch(id) resolves to (created on first use). */
  getUser(id: string): FakeUser;
}

export interface FakeButtonInteraction {
  customId: string;
  user: { id: string; username: string };
  isButton: jest.Mock;
  deferReply: jest.Mock;
  editReply: jest.Mock;
  reply: jest.Mock;
}

let nextId = 1;
const newId = (prefix: string) => `${prefix}-${nextId++}`;

export function createFakeMessage(payload: any = {}): FakeMessage {
  const message: FakeMessage = {
    id: newId('message'),
    payload,
    edits: [],
    deleted: false,
    edit: jest.fn(),
    delete: jest.fn(),
  };
  message.edit.mockImplementation(async (edit: any) => {
    message.edits.push(edit);
    return message;
  });
  message.delete.mockImplementation(async () => {
    message.deleted = true;
    return message;
  });
  return message;
}

export function createFakeUser(id: string, username: string = `name-of-${id}`): FakeUser {
  const user: FakeUser = { id, username, sentMessages: [], send: jest.fn() };
  user.send.mockImplementation(async (payload: any) => {
    const message = createFakeMessage(payload);
    user.sentMessages.push(message);
    return message;
  });
  return user;
}

export function createFakeChannel(id: string = newId('channel'), options?: any): FakeChannel {
  const channel: FakeChannel = {
    id,
    name: options?.name ?? id,
    type: options?.type,
    options,
    deleted: false,
    sentMessages: [],
    messages: { fetch: jest.fn(async () => channel.sentMessages) },
    send: jest.fn(),
    delete: jest.fn(),
  };
  channel.send.mockImplementation(async (payload: any) => {
    const message = createFakeMessage(payload);
    channel.sentMessages.push(message);
    return message;
  });
  channel.delete.mockImplementation(async () => {
    channel.deleted = true;
    return channel;
  });
  return channel;
}

/** A category is only ever passed along as `parent`, so an id is all it needs. */
export function createFakeCategory(id: string = newId('category')): { id: string; name: string } {
  return { id, name: id };
}

/**
 * Guild whose channels.fetch behaves like Discord: it resolves channels that exist and rejects for unknown or
 * already deleted ones (with error code 10003, Unknown Channel).
 */
export function createFakeGuild(id: string = 'guild-1'): FakeGuild {
  const channels = new Map<string, FakeChannel>();

  const guild: FakeGuild = {
    id,
    roles: { everyone: { id: `${id}-everyone` } },
    channels: {
      create: jest.fn(),
      fetch: jest.fn(),
      cache: { find: (predicate) => [...channels.values()].find((channel) => !channel.deleted && predicate(channel)) },
    },
    createdChannels: [],
    addChannel(channelId: string) {
      const channel = createFakeChannel(channelId);
      channels.set(channelId, channel);
      return channel;
    },
    getChannel(channelId: string) {
      const channel = channels.get(channelId);
      return channel && !channel.deleted ? channel : undefined;
    },
  };

  guild.channels.create.mockImplementation(async (options: any) => {
    const channel = createFakeChannel(newId('channel'), options);
    channels.set(channel.id, channel);
    guild.createdChannels.push(channel);
    return channel;
  });
  guild.channels.fetch.mockImplementation(async (channelId: string) => {
    const channel = guild.getChannel(channelId);
    if (!channel) throw unknownChannelError(channelId);
    return channel;
  });

  return guild;
}

/**
 * An error shaped like the DiscordAPIError discord.js rejects with: `code` is Discord's JSON error code, `status`
 * the HTTP status. E.g. `discordApiError(10003, 404)` (Unknown Channel) or `discordApiError(0, 503)`.
 */
export function discordApiError(code: number, status: number, message: string = `Discord error ${code}`): Error {
  return Object.assign(new Error(message), { name: `DiscordAPIError[${code}]`, code, status });
}

/** What Discord answers for a channel that does not exist (error code 10003). */
export function unknownChannelError(channelId: string = 'unknown'): Error {
  return discordApiError(10003, 404, `Unknown Channel ${channelId}`);
}

/** An EventEmitter standing in for the discord.js Client: `client.emit('interactionCreate', interaction)`. */
export function createFakeClient(botUserId: string = 'bot-user'): FakeClient {
  const users = new Map<string, FakeUser>();
  const client = new EventEmitter() as FakeClient;

  client.user = { id: botUserId };
  client.getUser = (userId: string) => {
    let user = users.get(userId);
    if (!user) {
      user = createFakeUser(userId);
      users.set(userId, user);
    }
    return user;
  };
  client.users = { fetch: jest.fn(async (userId: string) => client.getUser(userId)) };

  return client;
}

export function createFakeButtonInteraction(customId: string, userId: string): FakeButtonInteraction {
  return {
    customId,
    user: { id: userId, username: `name-of-${userId}` },
    isButton: jest.fn(() => true),
    deferReply: jest.fn(async () => undefined),
    editReply: jest.fn(async () => undefined),
    reply: jest.fn(async () => undefined),
  };
}

/** Makes the next call of a fake's method reject; later calls use the normal implementation again. */
export function failOnce(method: jest.Mock, error: Error = new Error('fake Discord failure')): Error {
  method.mockImplementationOnce(async () => {
    throw error;
  });
  return error;
}

/** Makes every further call of a fake's method reject. */
export function failAlways(method: jest.Mock, error: Error = new Error('fake Discord failure')): Error {
  method.mockImplementation(async () => {
    throw error;
  });
  return error;
}

/**
 * Lets all pending promise callbacks run by waiting for one real turn of the event loop.
 *
 * Needs the real setImmediate, so enable fake timers with `useFakeTimersKeepingImmediate()`. Because this is a real
 * turn of the event loop, a promise rejection nobody handled is reported by jest while the test is still running
 * and fails that test: "no unhandled rejection" needs no assertion of its own.
 */
export async function flushPromises(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** A promise that the test settles itself, to hold a fake call open: `send.mockImplementationOnce(() => gate.promise)`. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Fake timers for setTimeout/setInterval/Date, with setImmediate and nextTick left real for flushPromises. */
export function useFakeTimersKeepingImmediate(): void {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
}

/** Advances fake time and lets everything the fired timers started settle. */
export async function advanceTime(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
  await flushPromises();
}

/**
 * Collects the errors of async setTimeout callbacks that reject, i.e. rejections that nobody could ever handle.
 * Call it after enabling fake timers and BEFORE the code under test schedules its timers, then assert
 * `expect(rejections).toEqual([])`. Undone by jest.restoreAllMocks() (call that before jest.useRealTimers()).
 *
 * Only needed where the rejection has to show up as an ordinary assertion failure, e.g. in `it.failing` tests:
 * jest reports a truly unhandled rejection outside of the test body, and `it.failing` does not invert that.
 */
export function captureTimerRejections(): unknown[] {
  const rejections: unknown[] = [];
  const schedule = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation(((callback: (...args: any[]) => any, ms?: number) =>
    schedule(() => {
      const result = callback();
      if (result && typeof result.then === 'function') {
        result.then(undefined, (error: unknown) => rejections.push(error));
      }
    }, ms)) as any);
  return rejections;
}

/** Keeps the (very chatty) services quiet. Restored by jest.restoreAllMocks(). */
export function silenceConsole(): void {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
}
