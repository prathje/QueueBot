/**
 * An in-memory Discord with one guild, behaving like discord.js as far as the bot uses it.
 *
 * `EmulatedDiscord` is the "server side": the guild with its channels, roles and members, the users with their DMs.
 * It outlives the bot. `discord.connect()` is a gateway session: a fresh client object with empty caches, which is
 * what a restarted bot gets. Channels, messages etc. are the server-side objects themselves, so a reference a test
 * holds stays valid across bot restarts.
 *
 * Every object handed to the bot is wrapped with `strict()` against the real discord.js class: touching a member the
 * emulation does not implement throws "not emulated: TextChannel.bulkDelete". Besides the discord.js surface, the
 * objects carry a few helpers for tests (marked "test-facing"): `channel.history`, `message.button('Join')`, ...
 *
 * What is modelled because getting it wrong is a real bug:
 *  - REST calls fail on things that are gone (Unknown Channel / Message / Member, with the real error codes), and
 *    fail altogether once the client was destroyed.
 *  - Payloads are the real builders' output (toJSON) and are checked against Discord's limits; an empty message, a
 *    2001 character content or a duplicate custom id is rejected like Discord rejects it.
 *  - Permission overwrites are stored and evaluated (`discord.canView(userId, channel)`). As in discord.js, an
 *    overwrite for a bare user id only resolves if that user is in the client's cache - which is empty after a
 *    restart until the user interacts or is fetched.
 *  - Interactions: replying twice throws, editReply/followUp before a reply or defer throws, the first response must
 *    come within 3 seconds and the token expires after 15 minutes (of fake time).
 *  - A category holds at most 50 channels and a guild at most 500.
 *  - Uploading files with an edit replaces the attachments of the message, except those listed in `attachments`; an
 *    edit without either keeps them. Like discord.js, the edit appends the new files to the `attachments` array it
 *    was given, so a payload object must not be used twice.
 *  - Select menus and modals: Discord's limits are checked, a modal can only be the first response to a click or a
 *    command (and not to another modal), and what the user picked or typed is checked against what was shown.
 *  - Voice: who is in which voice channel (`discord.joinVoice` / `leaveVoice`), `voiceState.setChannel()`, the
 *    voiceStateUpdate events of the gateway, and that deleting a voice channel disconnects who is in it. Moving needs
 *    the bot to have Move Members and Connect in the target channel (the only place where the permissions of the bot
 *    are checked); like in Discord it does NOT need the moved user to have access to the target channel.
 *  - The audit log, for channel overwrites changed by hand with `{ by }`.
 *  - The client's caches can be out of date: a message that was deleted, or a member who left, while the gateway
 *    connection had a gap is still returned by a fetch without `force` (`{ missed: true }` when removing them).
 *
 * Known gaps: no rate limits, no latency (a call resolves within the same tick), no gateway events other than ready,
 * interactionCreate and voiceStateUpdate, no bot-permission checks apart from moving members and reading the audit log,
 * no role hierarchy, no threads, reactions, pins, select menus other than those with string options, autocomplete, mute
 * and deaf states, webhooks or message content from users.
 */
import { EventEmitter } from 'events';
import * as djs from 'discord.js';
import { NotEmulatedError, strict } from './strict';

const {
  ApplicationCommandOptionType,
  AuditLogEvent,
  ButtonStyle,
  ChannelType,
  Collection,
  ComponentType,
  DiscordAPIError,
  DiscordjsErrorCodes,
  Embed,
  InteractionType,
  MessageFlags,
  MessageFlagsBitField,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
} = djs;

// The constructors of discord.js' own error classes are private in its typings, but they are what it throws.
const DiscordjsError = djs.DiscordjsError as unknown as new (
  code: djs.DiscordjsErrorCodes,
  ...args: unknown[]
) => Error;
const DiscordjsTypeError = djs.DiscordjsTypeError as unknown as new (
  code: djs.DiscordjsErrorCodes,
  ...args: unknown[]
) => Error;

type Json = Record<string, any>;

/** An error as discord.js throws it for a refused request, e.g. discordError(10008, 'Unknown Message'). */
export const discordError = (code: number, message: string, status = 404): Error =>
  apiError(code, message, status, 'PATCH', 'test');

/** Returned by pause(): holds calls back until released. */
export interface Gate {
  /** Resolves once a call is waiting at the gate. */
  reached: Promise<void>;
  /** Lets the waiting call (and all later ones) continue. */
  release(): void;
}
export type Matcher = string | RegExp;

/** Discord's limits that the emulation enforces. */
export const LIMITS = {
  channelsPerCategory: 50,
  channelsPerGuild: 500,
  contentLength: 2000,
  embedsPerMessage: 10,
  embedTotalLength: 6000,
  rowsPerMessage: 5,
  componentsPerRow: 5,
  /** An interaction has to be acknowledged within this time. */
  interactionAckMs: 3000,
  /** After this, editReply / followUp fail. */
  interactionTokenMs: 15 * 60 * 1000,
};

function apiError(code: number, message: string, status: number, method: string, what: string): Error {
  return new DiscordAPIError({ code, message }, code, status, method, `https://discord.emulated/api/${what}`, {});
}

/** test-facing: `seen` is told everything the bot shows, `rejected` lists what Discord refused for its size. */
export const OBSERVER: { seen: ((message: any, kind: string) => void) | null; rejected: string[] } = {
  seen: null,
  rejected: [],
};

function invalidFormBody(what: string, detail: string): Error {
  OBSERVER.rejected.push(`${what}: ${detail}`);
  return apiError(50035, `Invalid Form Body\n${detail}`, 400, 'POST', what);
}

abstract class Emulated {
  constructor(real: object | null, label: string, fields: string[] = []) {
    return strict(this, real, label, fields);
  }
}

// --- payloads --------------------------------------------------------------------------------------------------

export interface EmulatedFile {
  name: string;
  data: Buffer;
}

/** test-facing: one request of the bot that carried files. */
export interface EmulatedUpload {
  /** Fake time of the request. */
  at: number;
  how: 'send' | 'edit';
  message: EmulatedMessage;
  names: string[];
  /** Bytes per file. */
  sizes: number[];
}

interface Payload {
  content?: string;
  embeds?: Json[];
  components?: Json[];
  files?: EmulatedFile[];
  /** Ids of the existing attachments that stay; undefined: the option was not given. */
  keptAttachments?: string[];
  ephemeral: boolean;
}

const PAYLOAD_KEYS = new Set([
  'content',
  'embeds',
  'components',
  'files',
  'attachments',
  'flags',
  'ephemeral',
  'allowedMentions',
]);

function toJson(value: any): Json {
  return structuredClone(typeof value?.toJSON === 'function' ? value.toJSON() : value);
}

function embedLength(embed: Json): number {
  const fields: Json[] = embed.fields ?? [];
  return (
    (embed.title?.length ?? 0) +
    (embed.description?.length ?? 0) +
    (embed.footer?.text?.length ?? 0) +
    (embed.author?.name?.length ?? 0) +
    fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0)
  );
}

function validateEmbed(embed: Json, what: string): void {
  if ((embed.title?.length ?? 0) > 256) throw invalidFormBody(what, 'embeds[].title: Must be 256 or fewer in length.');
  if ((embed.description?.length ?? 0) > 4096) {
    throw invalidFormBody(what, 'embeds[].description: Must be 4096 or fewer in length.');
  }
  if ((embed.footer?.text?.length ?? 0) > 2048) {
    throw invalidFormBody(what, 'embeds[].footer.text: Must be 2048 or fewer in length.');
  }
  const fields: Json[] = embed.fields ?? [];
  if (fields.length > 25) throw invalidFormBody(what, 'embeds[].fields: Must be 25 or fewer in length.');
  for (const field of fields) {
    // The real builders only check the upper bounds; Discord itself refuses an empty name or value.
    if (typeof field.name !== 'string' || field.name.length < 1) {
      throw invalidFormBody(what, 'embeds[].fields[].name: This field is required');
    }
    if (typeof field.value !== 'string' || field.value.length < 1) {
      throw invalidFormBody(what, 'embeds[].fields[].value: This field is required');
    }
    if (field.name.length > 256) throw invalidFormBody(what, 'embeds[].fields[].name: Must be 256 or fewer in length.');
    if (field.value.length > 1024) {
      throw invalidFormBody(what, 'embeds[].fields[].value: Must be 1024 or fewer in length.');
    }
  }
}

function assertLength(what: string, field: string, value: unknown, min: number, max: number): void {
  const length = typeof value === 'string' ? value.length : 0;
  if (length < min || length > max)
    throw invalidFormBody(what, `${field}: Must be between ${min} and ${max} in length.`);
}

function validateSelect(select: Json, what: string): void {
  assertLength(what, 'components[].components[].custom_id', select.custom_id, 1, 100);
  assertLength(what, 'components[].components[].placeholder', select.placeholder, 0, 150);
  const options: Json[] = select.options ?? [];
  if (options.length < 1 || options.length > 25) {
    throw invalidFormBody(what, 'components[].components[].options: Must be between 1 and 25 in length.');
  }
  const min = select.min_values ?? 1;
  const max = select.max_values ?? 1;
  if (min < 0 || max < 1 || min > max || max > options.length) {
    throw invalidFormBody(what, 'components[].components[]: min_values and max_values do not fit the options');
  }
  for (const option of options) {
    assertLength(what, 'components[].components[].options[].label', option.label, 1, 100);
    assertLength(what, 'components[].components[].options[].value', option.value, 1, 100);
    assertLength(what, 'components[].components[].options[].description', option.description, 0, 100);
  }
  if (new Set(options.map((option) => option.value)).size !== options.length) {
    throw invalidFormBody(
      what,
      'components[].components[].options[].value: The specified option value is already used',
    );
  }
  if (options.filter((option) => option.default).length > max) {
    throw invalidFormBody(what, 'components[].components[].options: more defaults than max_values');
  }
}

function validateUserSelect(select: Json, what: string): void {
  assertLength(what, 'components[].components[].custom_id', select.custom_id, 1, 100);
  assertLength(what, 'components[].components[].placeholder', select.placeholder, 0, 150);
  if (select.default_values !== undefined) throw new NotEmulatedError('default users of a select menu');
  const min = select.min_values ?? 1;
  const max = select.max_values ?? 1;
  if (min < 0 || max < 1 || min > max || max > 25) {
    throw invalidFormBody(what, 'components[].components[]: min_values and max_values are out of range');
  }
}

/** test-facing: a modal as the user sees it. */
export interface EmulatedModal {
  customId: string;
  title: string;
  inputs: Array<{
    customId: string;
    label: string;
    value: string;
    placeholder: string;
    required: boolean;
    minLength: number;
    maxLength: number;
  }>;
}

function normaliseModal(input: any): EmulatedModal {
  const what = 'interaction.showModal';
  const modal = toJson(input);
  assertLength(what, 'data.custom_id', modal.custom_id, 1, 100);
  assertLength(what, 'data.title', modal.title, 1, 45);
  const rows: Json[] = modal.components ?? [];
  if (rows.length < 1 || rows.length > 5) throw invalidFormBody(what, 'data.components: Must be between 1 and 5.');
  const inputs = rows.map((row) => {
    if (row.type !== ComponentType.ActionRow) throw new NotEmulatedError(`modal component type ${row.type}`);
    const children: Json[] = row.components ?? [];
    if (children.length !== 1) throw invalidFormBody(what, 'data.components[].components: Must be 1 in length.');
    const [field] = children;
    if (field.type !== ComponentType.TextInput) throw new NotEmulatedError(`modal component type ${field.type}`);
    assertLength(what, 'data.components[].components[].custom_id', field.custom_id, 1, 100);
    assertLength(what, 'data.components[].components[].label', field.label, 1, 45);
    assertLength(what, 'data.components[].components[].placeholder', field.placeholder, 0, 100);
    const maxLength = field.max_length ?? 4000;
    const minLength = field.min_length ?? 0;
    if (maxLength < 1 || maxLength > 4000 || minLength > maxLength) {
      throw invalidFormBody(what, 'data.components[].components[]: min_length and max_length are out of range');
    }
    assertLength(what, 'data.components[].components[].value', field.value, 0, maxLength);
    return {
      customId: field.custom_id as string,
      label: field.label as string,
      value: (field.value ?? '') as string,
      placeholder: (field.placeholder ?? '') as string,
      required: field.required !== false,
      minLength,
      maxLength,
    };
  });
  if (new Set(inputs.map((field) => field.customId)).size !== inputs.length) {
    throw invalidFormBody(what, 'data.components[].components[].custom_id: Component custom id cannot be duplicated');
  }
  return { customId: modal.custom_id, title: modal.title, inputs };
}

/** Turns what the bot passes to send/edit/reply into plain data, rejecting what Discord would reject. */
function normalisePayload(input: any, what: string): Payload {
  const raw: Json = typeof input === 'string' ? { content: input } : (input ?? {});
  for (const key of Object.keys(raw)) {
    if (!PAYLOAD_KEYS.has(key)) throw new NotEmulatedError(`message option "${key}" (${what})`);
  }

  const payload: Payload = {
    ephemeral: raw.ephemeral === true || (typeof raw.flags === 'number' && (raw.flags & MessageFlags.Ephemeral) !== 0),
  };
  if (raw.flags !== undefined && raw.flags !== MessageFlags.Ephemeral) {
    throw new NotEmulatedError(`message flags ${raw.flags} (${what})`);
  }

  if (raw.content !== undefined && raw.content !== null) {
    payload.content = String(raw.content);
    if (payload.content.length > LIMITS.contentLength) {
      throw invalidFormBody(what, `content: Must be ${LIMITS.contentLength} or fewer in length.`);
    }
  }

  if (raw.embeds !== undefined) {
    payload.embeds = (raw.embeds as any[]).map(toJson);
    if (payload.embeds.length > LIMITS.embedsPerMessage) {
      throw invalidFormBody(what, `embeds: Must be ${LIMITS.embedsPerMessage} or fewer in length.`);
    }
    payload.embeds.forEach((embed) => validateEmbed(embed, what));
    if (payload.embeds.reduce((sum, embed) => sum + embedLength(embed), 0) > LIMITS.embedTotalLength) {
      throw invalidFormBody(what, `embeds: Embed size exceeds maximum size of ${LIMITS.embedTotalLength}`);
    }
  }

  if (raw.components !== undefined) {
    payload.components = (raw.components as any[]).map(toJson);
    if (payload.components.length > LIMITS.rowsPerMessage) {
      throw invalidFormBody(what, `components: Must be ${LIMITS.rowsPerMessage} or fewer in length.`);
    }
    const customIds = new Set<string>();
    for (const row of payload.components) {
      if (row.type !== ComponentType.ActionRow) throw new NotEmulatedError(`top-level component type ${row.type}`);
      const children: Json[] = row.components ?? [];
      if (children.length < 1 || children.length > LIMITS.componentsPerRow) {
        throw invalidFormBody(what, `components[].components: Must be between 1 and ${LIMITS.componentsPerRow}.`);
      }
      for (const component of children) {
        if (component.type === ComponentType.StringSelect || component.type === ComponentType.UserSelect) {
          if (children.length !== 1) throw invalidFormBody(what, 'components[]: A select menu needs a row of its own');
          if (component.type === ComponentType.StringSelect) validateSelect(component, what);
          else validateUserSelect(component, what);
          if (customIds.has(component.custom_id)) {
            throw invalidFormBody(
              what,
              'components[].components[].custom_id: Component custom id cannot be duplicated',
            );
          }
          customIds.add(component.custom_id);
          continue;
        }
        if (component.type !== ComponentType.Button) throw new NotEmulatedError(`component type ${component.type}`);
        if (component.style === ButtonStyle.Link || component.style === ButtonStyle.Premium) {
          throw new NotEmulatedError('link and premium buttons');
        }
        if (typeof component.custom_id !== 'string' || component.custom_id.length < 1) {
          throw invalidFormBody(what, 'components[].components[].custom_id: This field is required');
        }
        if (component.custom_id.length > 100) {
          throw invalidFormBody(what, 'components[].components[].custom_id: Must be 100 or fewer in length.');
        }
        if ((component.label?.length ?? 0) > 80) {
          throw invalidFormBody(what, 'components[].components[].label: Must be 80 or fewer in length.');
        }
        if (!component.label && !component.emoji) {
          throw invalidFormBody(what, 'components[].components[]: A button needs a label or an emoji');
        }
        if (customIds.has(component.custom_id)) {
          throw invalidFormBody(what, 'components[].components[].custom_id: Component custom id cannot be duplicated');
        }
        customIds.add(component.custom_id);
      }
    }
  }

  if (raw.files !== undefined) {
    payload.files = (raw.files as any[]).map((file) => {
      const data = file?.attachment ?? file;
      if (!Buffer.isBuffer(data)) throw new NotEmulatedError(`attachment that is not a Buffer (${what})`);
      return { name: file?.name ?? 'file', data };
    });
    if (payload.files.length > 10) throw invalidFormBody(what, 'files: Must be 10 or fewer in length.');
  }

  if (raw.attachments !== undefined) {
    const listed = raw.attachments as Json[];
    payload.keptAttachments = listed.map((attachment) => String(attachment.id));
    // MessagePayload.resolveBody() of discord.js does this to the array of the caller.
    listed.push(...(payload.files ?? []).map((_file, index) => ({ id: String(index) })));
    if (new Set(listed.map((attachment) => String(attachment.id))).size !== listed.length) {
      throw invalidFormBody(what, 'attachments: ids must be unique (was a payload object used twice?)');
    }
  }

  return payload;
}

function isEmpty(payload: Payload): boolean {
  return !payload.content && !payload.embeds?.length && !payload.components?.length && !payload.files?.length;
}

// --- users, roles, members ---------------------------------------------------------------------------------------

export interface UserOptions {
  /** Defaults to the name the user was created with. */
  username?: string;
  /** The profile display name; shown when the member has no nickname. */
  globalName?: string | null;
  /** The nickname in the guild. */
  nickname?: string | null;
  /** False: the user is not (or no longer) a member of the guild. */
  member?: boolean;
  /** Gives the member a role with the Administrator permission. */
  admin?: boolean;
  /** False: DMs from the bot are rejected (error 50007), as for a user who closed their DMs. */
  dmsOpen?: boolean;
  bot?: boolean;
}

export class EmulatedUser extends Emulated {
  readonly bot: boolean;
  username: string;
  globalName: string | null;
  readonly discriminator = '0';
  /** test-facing */
  dmsOpen: boolean;
  /** test-facing: the DM channel between this user and the bot. */
  readonly dm: EmulatedDMChannel;

  constructor(
    private readonly discord: EmulatedDiscord,
    readonly id: string,
    options: Required<Pick<UserOptions, 'username'>> & UserOptions,
  ) {
    super(djs.User, 'User', ['avatar', 'banner', 'accentColor', 'system']);
    this.username = options.username;
    this.globalName = options.globalName ?? null;
    this.bot = options.bot ?? false;
    this.dmsOpen = options.dmsOpen ?? true;
    this.dm = new EmulatedDMChannel(discord, this);
  }

  get tag(): string {
    return this.username;
  }

  get displayName(): string {
    return this.globalName ?? this.username;
  }

  toString(): string {
    return `<@${this.id}>`;
  }

  async send(payload: any): Promise<EmulatedMessage> {
    await this.discord.rest('user.send');
    if (this.bot || !this.dmsOpen) {
      throw apiError(50007, 'Cannot send messages to this user', 403, 'POST', `channels/${this.dm.id}/messages`);
    }
    return this.dm.post(payload);
  }
}

export class EmulatedRole extends Emulated {
  /** test-facing: the permission bits of the role. */
  bits: bigint;

  constructor(
    readonly guild: EmulatedGuild,
    readonly id: string,
    readonly name: string,
    readonly mentionable: boolean,
    bits: bigint,
  ) {
    super(djs.Role, 'Role', ['color', 'hoist', 'rawPosition', 'managed', 'icon', 'tags', 'flags']);
    this.bits = bits;
  }

  get permissions(): djs.PermissionsBitField {
    return new PermissionsBitField(this.bits).freeze();
  }

  toString(): string {
    return this.id === this.guild.id ? '@everyone' : `<@&${this.id}>`;
  }
}

export class EmulatedMember extends Emulated {
  nickname: string | null;
  readonly roles: {
    cache: djs.Collection<string, EmulatedRole>;
    add(role: EmulatedRole | string): Promise<EmulatedMember>;
    remove(role: EmulatedRole | string): Promise<EmulatedMember>;
  };

  constructor(
    discord: EmulatedDiscord,
    readonly guild: EmulatedGuild,
    readonly user: EmulatedUser,
    nickname: string | null,
  ) {
    super(djs.GuildMember, 'GuildMember', ['joinedTimestamp', 'premiumSinceTimestamp', 'pending', 'flags', 'avatar']);
    this.nickname = nickname;

    // Every member has @everyone, as in discord.js.
    const cache = new Collection<string, EmulatedRole>([[guild.id, guild.roles.everyone]]);
    const resolveRole = (role: EmulatedRole | string, method: string): EmulatedRole => {
      const id = typeof role === 'string' ? role : role.id;
      const resolved = guild.roles.cache.get(id);
      if (!resolved) throw apiError(10011, 'Unknown Role', 404, method, `guilds/${guild.id}/members/${user.id}/roles`);
      return resolved;
    };
    this.roles = strict(
      {
        cache,
        add: async (role: EmulatedRole | string) => {
          await discord.rest('member.roles.add');
          const resolved = resolveRole(role, 'PUT');
          cache.set(resolved.id, resolved);
          return this;
        },
        remove: async (role: EmulatedRole | string) => {
          await discord.rest('member.roles.remove');
          cache.delete(resolveRole(role, 'DELETE').id);
          return this;
        },
      },
      djs.GuildMemberRoleManager,
      'GuildMemberRoleManager',
    );
  }

  get id(): string {
    return this.user.id;
  }

  /** Never null, as in discord.js: somebody who is not in a voice channel has a state without a channel. */
  get voice(): EmulatedVoiceState {
    return this.guild.voiceStates.cache.get(this.id) ?? new EmulatedVoiceState(this.guild, this.id, null);
  }

  get displayName(): string {
    return this.nickname ?? this.user.displayName;
  }

  get permissions(): djs.PermissionsBitField {
    let bits = 0n;
    for (const role of this.roles.cache.values()) bits |= role.bits;
    return new PermissionsBitField(
      (bits & PermissionFlagsBits.Administrator) !== 0n ? PermissionsBitField.All : bits,
    ).freeze();
  }

  toString(): string {
    return `<@${this.id}>`;
  }

  /** test-facing */
  hasRole(name: string): boolean {
    return this.roles.cache.some((role) => role.name === name);
  }
}

/** Where a user is in voice. A snapshot: a change of the channel makes a new object. */
export class EmulatedVoiceState extends Emulated {
  constructor(
    readonly guild: EmulatedGuild,
    readonly id: string,
    readonly channelId: string | null,
  ) {
    super(djs.VoiceState, 'VoiceState', [
      'serverDeaf',
      'serverMute',
      'selfDeaf',
      'selfMute',
      'selfVideo',
      'sessionId',
      'streaming',
      'requestToSpeakTimestamp',
    ]);
  }

  get member(): EmulatedMember | null {
    return this.guild.memberList.get(this.id) ?? null;
  }

  get channel(): EmulatedChannel | null {
    return this.channelId ? (this.guild.channels.cache.get(this.channelId) ?? null) : null;
  }

  async setChannel(channel: { id: string } | string | null, _reason?: string): Promise<EmulatedMember | null> {
    await this.guild.moveInVoice(this.id, typeof channel === 'string' ? channel : (channel?.id ?? null));
    return this.member;
  }
}

// --- messages ----------------------------------------------------------------------------------------------------

/** test-facing */
export interface EmulatedSelect {
  customId: string;
  placeholder: string;
  options: Array<{ label: string; value: string; description: string; default: boolean }>;
  min: number;
  max: number;
  disabled: boolean;
  row: number;
}

export interface EmulatedButton {
  customId: string;
  label: string;
  style: number;
  disabled: boolean;
  /** Index of the action row the button is in. */
  row: number;
}

type MessageHost = EmulatedTextChannel | EmulatedDMChannel;

export class EmulatedMessage extends Emulated {
  readonly createdTimestamp = Date.now();
  editedTimestamp: number | null = null;
  content = '';
  embeds: djs.Embed[] = [];
  /** The action rows as Discord API data (what the real builders serialise to). Use `buttons` in tests. */
  components: Json[] = [];
  /** test-facing: the attachments, with their content. */
  files: EmulatedFile[] = [];
  /** Id of each entry of `files`: every upload gets new ones. */
  private fileIds: string[] = [];
  readonly pinned = false;
  /** test-facing */
  deleted = false;
  /** test-facing: how often the message was edited. */
  editCount = 0;

  constructor(
    private readonly discord: EmulatedDiscord,
    readonly id: string,
    readonly channel: MessageHost,
    readonly author: EmulatedUser,
    payload: Payload,
    /** test-facing: an ephemeral interaction response; only the interacting user sees it, it is in no channel. */
    readonly ephemeral: boolean = false,
  ) {
    super(djs.Message, 'Message', [
      'mentions',
      'reactions',
      'reference',
      'type',
      'system',
      'webhookId',
      'applicationId',
      'nonce',
      'tts',
      'poll',
      'stickers',
      'position',
      'interaction',
      'interactionMetadata',
      'activity',
    ]);
    this.apply(payload);
  }

  get flags(): Readonly<djs.MessageFlagsBitField> {
    return new MessageFlagsBitField(this.ephemeral ? MessageFlags.Ephemeral : 0).freeze();
  }

  get channelId(): string {
    return this.channel.id;
  }

  get guildId(): string | null {
    return this.channel instanceof EmulatedDMChannel ? null : this.channel.guild.id;
  }

  get attachments(): djs.Collection<string, { id: string; name: string; size: number }> {
    return new Collection(
      this.files.map((file, index) => [
        this.fileIds[index],
        { id: this.fileIds[index], name: file.name, size: file.data.length },
      ]),
    );
  }

  private apply(payload: Payload): void {
    if (payload.content !== undefined) this.content = payload.content;
    if (payload.embeds !== undefined) this.embeds = payload.embeds.map((embed) => new (Embed as any)(embed));
    if (payload.components !== undefined) this.components = payload.components;
    if (payload.files !== undefined || payload.keptAttachments !== undefined) {
      const kept = new Set(payload.keptAttachments ?? []);
      const old = this.files
        .map((file, index) => ({ file, id: this.fileIds[index] }))
        .filter((entry) => kept.has(entry.id));
      const added = (payload.files ?? []).map((file) => ({ file, id: this.discord.newId() }));
      this.files = [...old, ...added].map((entry) => entry.file);
      this.fileIds = [...old, ...added].map((entry) => entry.id);
    }
    OBSERVER.seen?.(this, 'message');
  }

  /** test-facing: the names of the attached files. */
  get fileNames(): string[] {
    return this.files.map((file) => file.name);
  }

  /** Called by the channel when it or the message goes away. */
  markDeleted(): void {
    this.deleted = true;
  }

  private assertExists(method: string): void {
    const what = `channels/${this.channel.id}/messages/${this.id}`;
    if (this.channel.deleted) throw apiError(10003, 'Unknown Channel', 404, method, what);
    if (this.deleted) throw apiError(10008, 'Unknown Message', 404, method, what);
  }

  async edit(input: any): Promise<EmulatedMessage> {
    await this.discord.rest('message.edit', this);
    const edited = this.applyEdit(input);
    this.discord.recordUpload('edit', this, (input as Json)?.files);
    return edited;
  }

  /** Edit without the REST bookkeeping, for interaction responses (which are not REST calls of the bot's token). */
  applyEdit(input: any): EmulatedMessage {
    this.assertExists('PATCH');
    const payload = normalisePayload(input, 'message.edit');
    this.apply(payload);
    if (isEmpty({ ...this.snapshot(), ephemeral: false })) {
      throw apiError(50006, 'Cannot send an empty message', 400, 'PATCH', `channels/${this.channel.id}/messages`);
    }
    this.editedTimestamp = Date.now();
    this.editCount++;
    return this;
  }

  async delete(): Promise<EmulatedMessage> {
    await this.discord.rest('message.delete');
    this.assertExists('DELETE');
    this.deleted = true;
    return this;
  }

  private snapshot(): Omit<Payload, 'ephemeral'> {
    return { content: this.content, embeds: this.embeds as any[], components: this.components, files: this.files };
  }

  // test-facing ---------------------------------------------------------------------------------------------------

  /** Every button of the message, row by row. */
  get buttons(): EmulatedButton[] {
    return this.components.flatMap((row, rowIndex) =>
      (row.components as Json[])
        .filter((component) => component.type === ComponentType.Button)
        .map((component) => ({
          customId: component.custom_id,
          label: component.label ?? '',
          style: component.style,
          disabled: component.disabled === true,
          row: rowIndex,
        })),
    );
  }

  /** Every select menu of the message. */
  get selects(): EmulatedSelect[] {
    return this.components.flatMap((row, rowIndex) =>
      (row.components as Json[])
        .filter((component) => component.type === ComponentType.StringSelect)
        .map((component) => ({
          customId: component.custom_id,
          placeholder: component.placeholder ?? '',
          options: (component.options as Json[]).map((option) => ({
            label: option.label,
            value: option.value,
            description: option.description ?? '',
            default: option.default === true,
          })),
          min: component.min_values ?? 1,
          max: component.max_values ?? 1,
          disabled: component.disabled === true,
          row: rowIndex,
        })),
    );
  }

  /** The custom ids of the menus that offer every member of the server. */
  get userSelects(): string[] {
    return this.components.flatMap((row) =>
      (row.components as Json[])
        .filter((component) => component.type === ComponentType.UserSelect)
        .map((component) => component.custom_id as string),
    );
  }

  /** The one select menu, or the one whose custom id or placeholder matches. Throws if there is not exactly one. */
  select(matcher?: Matcher): EmulatedSelect {
    const matches = this.selects.filter(({ customId, placeholder }) =>
      matcher === undefined
        ? true
        : typeof matcher === 'string'
          ? customId === matcher || placeholder.toLowerCase().includes(matcher.toLowerCase())
          : matcher.test(customId) || matcher.test(placeholder),
    );
    if (matches.length !== 1) {
      const available = this.selects.map((s) => `"${s.placeholder}" (${s.customId})`).join(', ') || 'none';
      throw new Error(`Expected one select menu ${matcher ?? ''}, found ${matches.length}. Select menus: ${available}`);
    }
    return matches[0];
  }

  /**
   * Finds a button. A string is tried as the exact custom id, then as the exact label, then as a case-insensitive
   * part of the label; a RegExp is tested against label and custom id. Returns undefined if nothing matches and
   * throws if the match is ambiguous.
   */
  findButton(matcher: Matcher): EmulatedButton | undefined {
    const buttons = this.buttons;
    const candidates =
      typeof matcher === 'string'
        ? [
            buttons.filter((button) => button.customId === matcher),
            buttons.filter((button) => button.label === matcher),
            buttons.filter((button) => button.label.toLowerCase().includes(matcher.toLowerCase())),
          ]
        : [buttons.filter((button) => matcher.test(button.label) || matcher.test(button.customId))];
    const matches = candidates.find((found) => found.length > 0) ?? [];
    if (matches.length > 1) {
      throw new Error(`Button ${matcher} is ambiguous: ${matches.map((button) => `"${button.label}"`).join(', ')}`);
    }
    return matches[0];
  }

  /** Like findButton, but throws (listing the buttons there are) if there is no such button. */
  button(matcher: Matcher): EmulatedButton {
    const button = this.findButton(matcher);
    if (!button) {
      const available = this.buttons.map((b) => `"${b.label}" (${b.customId})`).join(', ') || 'none';
      throw new Error(`No button ${matcher} on the message. Buttons: ${available}`);
    }
    return button;
  }

  /** The first embed, if any. */
  get embed(): djs.Embed | undefined {
    return this.embeds[0];
  }

  /** The value of the embed field with this name (first match over all embeds). */
  field(name: string): string | undefined {
    for (const embed of this.embeds) {
      const field = embed.fields.find((candidate) => candidate.name === name);
      if (field) return field.value;
    }
    return undefined;
  }

  /** Everything a user can read in the message, as one string: handy for `expect(message.text).toMatch(...)`. */
  get text(): string {
    const parts: string[] = [this.content];
    for (const embed of this.embeds) {
      parts.push(embed.title ?? '', embed.description ?? '');
      for (const field of embed.fields) parts.push(field.name, field.value);
    }
    return parts.filter((part) => part !== '').join('\n');
  }
}

// --- channels ----------------------------------------------------------------------------------------------------

interface Overwrite {
  id: string;
  type: djs.OverwriteType;
  allow: djs.PermissionsBitField;
  deny: djs.PermissionsBitField;
}

/** The message list of a text or DM channel. */
class MessageStore {
  readonly all: EmulatedMessage[] = [];

  constructor(
    private readonly discord: EmulatedDiscord,
    private readonly channel: MessageHost,
    private readonly call: string,
  ) {}

  post(input: any, author: EmulatedUser = this.discord.botUser): EmulatedMessage {
    const what = `channels/${this.channel.id}/messages`;
    if (this.channel.deleted) throw apiError(10003, 'Unknown Channel', 404, 'POST', what);
    const payload = normalisePayload(input, this.call);
    if (isEmpty(payload)) throw apiError(50006, 'Cannot send an empty message', 400, 'POST', what);
    const message = new EmulatedMessage(this.discord, this.discord.newId(), this.channel, author, payload);
    this.all.push(message);
    return message;
  }

  get history(): EmulatedMessage[] {
    return this.all.filter((message) => !message.deleted);
  }

  manager(): { fetch(options?: any): Promise<any> } {
    return strict(
      {
        fetch: async (options?: any) => {
          await this.discord.rest('messages.fetch', this.channel);
          const what = `channels/${this.channel.id}/messages`;
          const single = typeof options === 'string' ? { message: options } : options;
          if (typeof single?.message === 'string') {
            const stale = single.force ? undefined : this.discord.missedDeletions.get(single.message);
            if (stale) return stale;
          }
          if (this.channel.deleted) throw apiError(10003, 'Unknown Channel', 404, 'GET', what);
          if (typeof single?.message === 'string') {
            const message = this.history.find((candidate) => candidate.id === single.message);
            if (!message) throw apiError(10008, 'Unknown Message', 404, 'GET', what);
            return message;
          }
          const unsupported = Object.keys(options ?? {}).filter((key) => key !== 'limit');
          if (unsupported.length > 0) throw new NotEmulatedError(`messages.fetch option ${unsupported.join(', ')}`);
          const limit = Math.min(options?.limit ?? 50, 100);
          // Like Discord: the newest messages, newest first.
          const newestFirst = [...this.history].reverse().slice(0, limit);
          return new Collection(newestFirst.map((message) => [message.id, message]));
        },
      },
      djs.MessageManager,
      'MessageManager',
    );
  }
}

export class EmulatedDMChannel extends Emulated {
  readonly id: string;
  readonly type = ChannelType.DM;
  readonly deleted = false;
  readonly messages: { fetch(options?: any): Promise<any> };
  private readonly store: MessageStore;

  constructor(
    discord: EmulatedDiscord,
    readonly recipient: EmulatedUser,
  ) {
    super(djs.DMChannel, 'DMChannel');
    this.id = discord.newId();
    this.store = new MessageStore(discord, this, 'user.send');
    this.messages = this.store.manager();
  }

  get recipientId(): string {
    return this.recipient.id;
  }

  /** Used by user.send(). */
  post(payload: any): EmulatedMessage {
    return this.store.post(payload);
  }

  /** test-facing: the DMs the user received that still exist, oldest first. */
  get history(): EmulatedMessage[] {
    return this.store.history;
  }
}

abstract class EmulatedGuildChannel extends Emulated {
  abstract readonly type: djs.ChannelType;
  readonly createdTimestamp = Date.now();
  /** test-facing */
  deleted = false;
  parentId: string | null;
  readonly permissionOverwrites: {
    cache: djs.Collection<string, Overwrite>;
    set(overwrites: any[]): Promise<any>;
    edit(target: string, options: Json, extra: { type: djs.OverwriteType; reason?: string }): Promise<any>;
    delete(target: string, reason?: string): Promise<any>;
  };

  constructor(
    real: object,
    label: string,
    protected readonly discord: EmulatedDiscord,
    readonly guild: EmulatedGuild,
    readonly id: string,
    public name: string,
    parentId: string | null,
    overwrites: Overwrite[],
  ) {
    super(real, label, [
      'rawPosition',
      'flags',
      'topic',
      'nsfw',
      'rateLimitPerUser',
      'lastMessageId',
      'lastPinTimestamp',
      'threads',
    ]);
    this.parentId = parentId;
    const cache = new Collection<string, Overwrite>(overwrites.map((overwrite) => [overwrite.id, overwrite]));
    this.permissionOverwrites = strict(
      {
        cache,
        set: async (next: any[]) => {
          await discord.rest('permissionOverwrites.set', this);
          this.assertExists('PATCH');
          const resolved = next.map((overwrite) => discord.resolveOverwrite(overwrite));
          cache.clear();
          for (const overwrite of resolved) cache.set(overwrite.id, overwrite);
          return this;
        },
        /** By id and with the type, which is how a user who is not cached is given. */
        edit: async (target: string, options: Json, extra: { type: djs.OverwriteType; reason?: string }) => {
          await discord.rest('permissionOverwrites.edit', this);
          this.assertExists('PUT');
          if (typeof target !== 'string' || extra?.type === undefined)
            throw new NotEmulatedError('edit without a type');
          const before = cache.get(target);
          const allow = new PermissionsBitField(before?.allow.bitfield ?? 0n);
          const deny = new PermissionsBitField(before?.deny.bitfield ?? 0n);
          for (const [name, value] of Object.entries(options)) {
            const bit = PermissionsBitField.resolve(name as djs.PermissionsString);
            allow.remove(bit);
            deny.remove(bit);
            if (value === true) allow.add(bit);
            if (value === false) deny.add(bit);
          }
          cache.set(target, { id: target, type: extra.type, allow: allow.freeze(), deny: deny.freeze() } as Overwrite);
          return this;
        },
        delete: async (target: string) => {
          await discord.rest('permissionOverwrites.delete', this);
          this.assertExists('DELETE');
          if (!cache.delete(target)) throw apiError(10009, 'Unknown Overwrite', 404, 'DELETE', `/channels/${this.id}`);
          return this;
        },
      },
      djs.PermissionOverwriteManager,
      'PermissionOverwriteManager',
    );
  }

  get parent(): EmulatedCategory | null {
    return this.parentId ? ((this.guild.channels.cache.get(this.parentId) as EmulatedCategory) ?? null) : null;
  }

  get guildId(): string {
    return this.guild.id;
  }

  toString(): string {
    return `<#${this.id}>`;
  }

  protected assertExists(method: string): void {
    if (this.deleted) throw apiError(10003, 'Unknown Channel', 404, method, `channels/${this.id}`);
  }

  /**
   * The permissions of a member (or of the member with that user id) in this channel, overwrites included. Like
   * discord.js it is computed from what the client knows, without a request, and is null for somebody who is not
   * a member of the guild.
   */
  permissionsFor(memberOrId: { id: string } | string): djs.PermissionsBitField | null {
    const userId = typeof memberOrId === 'string' ? memberOrId : memberOrId.id;
    if (!this.guild.memberList.has(userId)) return null;
    return this.discord.permissionsFor(userId, this as unknown as EmulatedChannel);
  }

  async delete(): Promise<this> {
    await this.discord.rest('channel.delete');
    this.assertExists('DELETE');
    this.deleted = true;
    this.guild.channels.cache.delete(this.id);
    this.guild.disconnectVoice(this.id);
    if (this instanceof EmulatedCategory) {
      // Deleting a category does not delete its channels; they become top-level channels.
      for (const child of this.guild.channels.cache.values()) {
        if (child.parentId === this.id) child.parentId = null;
      }
    }
    return this;
  }

  // test-facing ---------------------------------------------------------------------------------------------------

  /** Whether the user sees this channel (see EmulatedDiscord.permissionsFor). */
  viewableBy(user: { id: string } | string): boolean {
    return this.discord.canView(typeof user === 'string' ? user : user.id, this as unknown as EmulatedChannel);
  }
}

export class EmulatedTextChannel extends EmulatedGuildChannel {
  readonly type = ChannelType.GuildText;
  readonly messages: { fetch(options?: any): Promise<any> };
  private readonly store: MessageStore;

  constructor(
    discord: EmulatedDiscord,
    guild: EmulatedGuild,
    id: string,
    name: string,
    parentId: string | null,
    overwrites: Overwrite[],
  ) {
    super(djs.TextChannel, 'TextChannel', discord, guild, id, name, parentId, overwrites);
    this.store = new MessageStore(discord, this, 'channel.send');
    this.messages = this.store.manager();
  }

  async send(payload: any): Promise<EmulatedMessage> {
    await this.discord.rest('channel.send', this);
    const message = this.store.post(payload);
    this.discord.recordUpload('send', message, (payload as Json)?.files);
    return message;
  }

  /** Posts without the REST bookkeeping: a public interaction response. */
  post(payload: any): EmulatedMessage {
    return this.store.post(payload);
  }

  // test-facing ---------------------------------------------------------------------------------------------------

  /** The messages that still exist, oldest first. */
  get history(): EmulatedMessage[] {
    return this.store.history;
  }

  /** The newest message, if any. */
  get latest(): EmulatedMessage | undefined {
    return this.history[this.history.length - 1];
  }

  /** The newest message that has such a button (see EmulatedMessage.findButton). */
  messageWithButton(matcher: Matcher): EmulatedMessage | undefined {
    return [...this.history].reverse().find((message) => message.findButton(matcher) !== undefined);
  }

  /** The newest message whose text (content and embeds) matches. */
  messageMatching(matcher: Matcher): EmulatedMessage | undefined {
    const test = (text: string) => (typeof matcher === 'string' ? text.includes(matcher) : matcher.test(text));
    return [...this.history].reverse().find((message) => test(message.text));
  }
}

export class EmulatedVoiceChannel extends EmulatedGuildChannel {
  readonly type = ChannelType.GuildVoice;

  constructor(
    discord: EmulatedDiscord,
    guild: EmulatedGuild,
    id: string,
    name: string,
    parentId: string | null,
    overwrites: Overwrite[],
  ) {
    super(djs.VoiceChannel, 'VoiceChannel', discord, guild, id, name, parentId, overwrites);
  }

  /** Who is in the voice channel, by user id. */
  get members(): djs.Collection<string, EmulatedMember> {
    const members = new Collection<string, EmulatedMember>();
    for (const state of this.guild.voiceStates.cache.values()) {
      if (state.channelId === this.id && state.member) members.set(state.id, state.member);
    }
    return members;
  }

  /** test-facing: whether the user may see and join the voice channel. */
  connectableBy(user: { id: string } | string): boolean {
    const permissions = this.discord.permissionsFor(typeof user === 'string' ? user : user.id, this);
    return permissions.has(PermissionFlagsBits.ViewChannel) && permissions.has(PermissionFlagsBits.Connect);
  }
}

export class EmulatedCategory extends EmulatedGuildChannel {
  readonly type = ChannelType.GuildCategory;

  constructor(discord: EmulatedDiscord, guild: EmulatedGuild, id: string, name: string, overwrites: Overwrite[]) {
    super(djs.CategoryChannel, 'CategoryChannel', discord, guild, id, name, null, overwrites);
  }

  /** test-facing: the channels in this category, in creation order. */
  get channels(): EmulatedChannel[] {
    return [...this.guild.channels.cache.values()].filter((channel) => channel.parentId === this.id);
  }
}

export type EmulatedChannel = EmulatedTextChannel | EmulatedVoiceChannel | EmulatedCategory;

/** Text channel names are lower-cased and cannot contain spaces (an approximation of what Discord does). */
function normaliseTextChannelName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}\p{M}_-]/gu, '');
}

// --- guild -------------------------------------------------------------------------------------------------------

export class EmulatedGuild extends Emulated {
  readonly channels: {
    cache: djs.Collection<string, EmulatedChannel>;
    create(options: any): Promise<any>;
    fetch(id?: string): Promise<any>;
  };
  readonly roles: {
    cache: djs.Collection<string, EmulatedRole>;
    everyone: EmulatedRole;
    create(options: any): Promise<EmulatedRole>;
  };
  readonly members: { fetch(id?: any): Promise<EmulatedMember>; readonly me: EmulatedMember | null };
  /** Only users who are in a voice channel have an entry. */
  readonly voiceStates: { cache: djs.Collection<string, EmulatedVoiceState> } = strict(
    { cache: new Collection<string, EmulatedVoiceState>() },
    djs.VoiceStateManager,
    'VoiceStateManager',
  );
  /** test-facing: every change of a user's voice channel, oldest first. */
  readonly voiceMoves: Array<{
    userId: string;
    from: string | null;
    to: string | null;
    by: 'user' | 'bot' | 'deletion';
  }> = [];
  /** test-facing: the audit log, oldest first (only what setOverwriteManually puts there). */
  readonly auditLog: Array<{
    id: string;
    action: number;
    executorId: string | null;
    targetId: string;
    extra: { id: string };
    createdTimestamp: number;
  }> = [];
  /** test-facing: the members by user id. */
  readonly memberList = new Map<string, EmulatedMember>();
  /** Somebody who never shows up in a test. */
  readonly ownerId = '100000000000000000';

  constructor(
    private readonly discord: EmulatedDiscord,
    readonly id: string,
    readonly name: string,
  ) {
    super(djs.Guild, 'Guild', [
      'memberCount',
      'available',
      'features',
      'icon',
      'description',
      'bans',
      'commands',
      'emojis',
      'stickers',
      'invites',
      'presences',
      'scheduledEvents',
      'stageInstances',
      'autoModerationRules',
    ]);

    // The id of @everyone is the guild id.
    const everyone = new EmulatedRole(this, id, '@everyone', false, PermissionsBitField.Default);
    const roleCache = new Collection<string, EmulatedRole>([[id, everyone]]);
    this.roles = strict(
      {
        cache: roleCache,
        everyone,
        create: async (options: any = {}) => {
          await discord.rest('roles.create');
          const unsupported = Object.keys(options).filter((k) => !['name', 'mentionable', 'permissions'].includes(k));
          if (unsupported.length > 0) throw new NotEmulatedError(`roles.create option ${unsupported.join(', ')}`);
          const bits =
            options.permissions === undefined ? everyone.bits : PermissionsBitField.resolve(options.permissions);
          return this.addRole(options.name ?? 'new role', bits, options.mentionable ?? false);
        },
      },
      djs.RoleManager,
      'RoleManager',
    );

    const channelCache = new Collection<string, EmulatedChannel>();
    this.channels = strict(
      {
        cache: channelCache,
        create: async (options: any) => {
          await discord.rest('channels.create', options);
          return this.createChannel(options);
        },
        fetch: async (channelId?: string) => {
          await discord.rest('channels.fetch');
          if (typeof channelId !== 'string') throw new NotEmulatedError('guild.channels.fetch() without an id');
          const channel = channelCache.get(channelId);
          if (!channel) throw apiError(10003, 'Unknown Channel', 404, 'GET', `channels/${channelId}`);
          return channel;
        },
      },
      djs.GuildChannelManager,
      'GuildChannelManager',
    );

    this.members = strict(
      {
        fetch: async (options?: any) => {
          const userId = typeof options === 'string' ? options : options?.user;
          await discord.rest('members.fetch', { userId });
          if (typeof userId !== 'string') throw new NotEmulatedError('guild.members.fetch() without a user id');
          const stale = options?.force ? undefined : discord.missedLeavers.get(userId);
          if (stale) return stale;
          const member = this.memberList.get(userId);
          if (!member) throw apiError(10007, 'Unknown Member', 404, 'GET', `guilds/${id}/members/${userId}`);
          discord.session?.users.cache.set(member.user.id, member.user);
          return member;
        },
        get me() {
          return discord.guild.memberList.get(discord.botUser.id) ?? null;
        },
      },
      djs.GuildMemberManager,
      'GuildMemberManager',
    );
  }

  /** test-facing: creates a role directly (not through the bot). */
  addRole(name: string, bits: bigint, mentionable = false): EmulatedRole {
    const role = new EmulatedRole(this, this.discord.newId(), name, mentionable, bits);
    this.roles.cache.set(role.id, role);
    return role;
  }

  /** Puts a user into a voice channel (null: out of voice) and tells the bot. */
  setVoiceChannel(userId: string, channelId: string | null, by: 'user' | 'bot' | 'deletion'): void {
    const before = this.voiceStates.cache.get(userId) ?? new EmulatedVoiceState(this, userId, null);
    if (before.channelId === channelId) return;
    const after = new EmulatedVoiceState(this, userId, channelId);
    if (channelId === null) this.voiceStates.cache.delete(userId);
    else this.voiceStates.cache.set(userId, after);
    this.voiceMoves.push({ userId, from: before.channelId, to: channelId, by });
    // The gateway event comes later than the answer to the request that caused it.
    const session = this.discord.session;
    queueMicrotask(() => {
      if (session?.isReady()) session.emit('voiceStateUpdate', before, after);
    });
  }

  /** The voice channel is gone: everybody in it is disconnected. */
  disconnectVoice(channelId: string): void {
    for (const state of [...this.voiceStates.cache.values()]) {
      if (state.channelId === channelId) this.setVoiceChannel(state.id, null, 'deletion');
    }
  }

  /** The bot moves a member, see VoiceState.setChannel(). */
  async moveInVoice(userId: string, channelId: string | null): Promise<void> {
    await this.discord.rest('voice.setChannel', { userId, channelId });
    const what = `guilds/${this.id}/members/${userId}`;
    if (!this.memberList.has(userId)) throw apiError(10007, 'Unknown Member', 404, 'PATCH', what);
    const current = this.voiceStates.cache.get(userId);
    if (!current) throw apiError(40032, 'Target user is not connected to voice.', 400, 'PATCH', what);
    const target = channelId === null ? null : this.channels.cache.get(channelId);
    if (channelId !== null && target?.type !== ChannelType.GuildVoice) {
      throw apiError(10003, 'Unknown Channel', 404, 'PATCH', what);
    }
    const needed = [PermissionFlagsBits.MoveMembers, PermissionFlagsBits.Connect];
    if (target && !this.discord.permissionsFor(this.discord.botUser.id, target).has(needed)) {
      throw apiError(50013, 'Missing Permissions', 403, 'PATCH', what);
    }
    this.setVoiceChannel(userId, channelId, 'bot');
  }

  /** The entries of one type, newest first; `before`: only older ones than this id. */
  async fetchAuditLogs(
    options: { type?: number; limit?: number; before?: string } = {},
  ): Promise<{ entries: djs.Collection<string, any> }> {
    await this.discord.rest('auditLogs.fetch', options);
    if (!this.members.me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
      throw apiError(50013, 'Missing Permissions', 403, 'GET', `guilds/${this.id}/audit-logs`);
    }
    const found = this.auditLog.filter(
      (entry) =>
        (options.type === undefined || entry.action === options.type) &&
        (options.before === undefined || BigInt(entry.id) < BigInt(options.before)),
    );
    return {
      entries: new Collection(
        [...found]
          .reverse()
          .slice(0, options.limit ?? 50)
          .map((e) => [e.id, e]),
      ),
    };
  }

  private createChannel(options: any): EmulatedChannel {
    const what = `guilds/${this.id}/channels`;
    const supported = ['name', 'type', 'parent', 'permissionOverwrites'];
    const unsupported = Object.keys(options ?? {}).filter((key) => !supported.includes(key));
    if (unsupported.length > 0) throw new NotEmulatedError(`channels.create option ${unsupported.join(', ')}`);

    const type: djs.ChannelType = options.type ?? ChannelType.GuildText;
    if (typeof options.name !== 'string' || options.name.length < 1 || options.name.length > 100) {
      throw invalidFormBody(what, 'name: Must be between 1 and 100 in length.');
    }
    if (this.channels.cache.size >= LIMITS.channelsPerGuild) {
      throw apiError(30013, `Maximum number of guild channels reached (${LIMITS.channelsPerGuild})`, 400, 'POST', what);
    }

    let parent: EmulatedCategory | null = null;
    if (options.parent !== undefined && options.parent !== null) {
      const parentId = typeof options.parent === 'string' ? options.parent : options.parent.id;
      const found = this.channels.cache.get(parentId);
      if (!found || found.type !== ChannelType.GuildCategory) {
        throw invalidFormBody(what, 'parent_id: Category does not exist');
      }
      if (type === ChannelType.GuildCategory) throw invalidFormBody(what, 'parent_id: Categories cannot have a parent');
      parent = found as EmulatedCategory;
      if (parent.channels.length >= LIMITS.channelsPerCategory) {
        throw invalidFormBody(what, `parent_id: Maximum number of channels in category reached (50)`);
      }
    }

    // Without overwrites of its own, a new channel starts out with those of its category.
    const overwrites: Overwrite[] =
      options.permissionOverwrites !== undefined
        ? (options.permissionOverwrites as any[]).map((overwrite) => this.discord.resolveOverwrite(overwrite))
        : [...(parent?.permissionOverwrites.cache.values() ?? [])].map((overwrite) => ({ ...overwrite }));

    const id = this.discord.newId();
    let channel: EmulatedChannel;
    if (type === ChannelType.GuildText) {
      const name = normaliseTextChannelName(options.name);
      if (name.length < 1) throw invalidFormBody(what, 'name: Must be between 1 and 100 in length.');
      channel = new EmulatedTextChannel(this.discord, this, id, name, parent?.id ?? null, overwrites);
    } else if (type === ChannelType.GuildVoice) {
      channel = new EmulatedVoiceChannel(this.discord, this, id, options.name, parent?.id ?? null, overwrites);
    } else if (type === ChannelType.GuildCategory) {
      channel = new EmulatedCategory(this.discord, this, id, options.name, overwrites);
    } else {
      throw new NotEmulatedError(`channel type ${ChannelType[type] ?? type}`);
    }
    this.channels.cache.set(id, channel);
    return channel;
  }
}

// --- interactions ------------------------------------------------------------------------------------------------

const INTERACTION_GUARDS = [
  'isAutocomplete',
  'isCommand',
  'isChatInputCommand',
  'isContextMenuCommand',
  'isPrimaryEntryPointCommand',
  'isMessageComponent',
  'isModalSubmit',
  'isUserContextMenuCommand',
  'isMessageContextMenuCommand',
  'isButton',
  'isSelectMenu',
  'isAnySelectMenu',
  'isStringSelectMenu',
  'isUserSelectMenu',
  'isRoleSelectMenu',
  'isChannelSelectMenu',
  'isMentionableSelectMenu',
] as const;

type GuardName = (typeof INTERACTION_GUARDS)[number];

/** The type guards (isButton(), isChatInputCommand(), ...) are defined in the constructor. */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface EmulatedInteraction extends Record<GuardName, () => boolean> {}

export abstract class EmulatedInteraction extends Emulated {
  readonly id: string;
  readonly createdTimestamp = Date.now();
  readonly locale = 'en-US';
  replied = false;
  deferred = false;
  ephemeral: boolean | null = null;

  /** test-facing: the response to the interaction (an ephemeral one is in no channel), null until there is one. */
  response: EmulatedMessage | null = null;
  /** test-facing: follow-up messages, oldest first. */
  followUps: EmulatedMessage[] = [];
  /** test-facing: how the interaction was acknowledged, null if it was not (the user sees "interaction failed"). */
  acknowledgedBy: 'reply' | 'deferReply' | 'update' | 'deferUpdate' | 'showModal' | null = null;
  /** test-facing: the modal the user was shown, if any. */
  modal: EmulatedModal | null = null;
  /** test-facing: how long (fake time) the acknowledgement of this interaction takes to get through. */
  ackDelayMs = 0;
  /** test-facing: what the interactionCreate listeners threw or rejected with. */
  listenerErrors: unknown[] = [];

  constructor(
    real: object,
    label: string,
    protected readonly discord: EmulatedDiscord,
    readonly user: EmulatedUser,
    readonly channel: EmulatedTextChannel,
    guards: GuardName[],
  ) {
    super(real, label, ['token', 'version', 'appPermissions', 'guildLocale', 'entitlements']);
    this.id = discord.newId();
    for (const guard of INTERACTION_GUARDS) {
      Object.defineProperty(this, guard, { value: () => guards.includes(guard), enumerable: false });
    }
  }

  abstract readonly type: djs.InteractionType;

  get applicationId(): string {
    return this.discord.applicationId;
  }

  get guild(): EmulatedGuild {
    return this.discord.guild;
  }

  get guildId(): string {
    return this.discord.guild.id;
  }

  get channelId(): string {
    return this.channel.id;
  }

  get member(): EmulatedMember | null {
    return this.discord.guild.memberList.get(this.user.id) ?? null;
  }

  /** The permissions of the user in the channel of the interaction, overwrites included (as Discord sends them). */
  get memberPermissions(): djs.PermissionsBitField {
    return this.discord.permissionsFor(this.user.id, this.channel);
  }

  inGuild(): boolean {
    return true;
  }

  inCachedGuild(): boolean {
    return true;
  }

  inRawGuild(): boolean {
    return false;
  }

  isRepliable(): boolean {
    return true;
  }

  /** The first response: allowed once, and only within 3 seconds. */
  protected async acknowledge(how: NonNullable<EmulatedInteraction['acknowledgedBy']>): Promise<void> {
    await this.discord.rest(`interaction.${how}`, this);
    if (this.ackDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.ackDelayMs));
    if (this.deferred || this.replied) throw new DiscordjsError(DiscordjsErrorCodes.InteractionAlreadyReplied);
    // The request is in flight: a second response started meanwhile passes the check above, like in discord.js.
    await Promise.resolve();
    const what = `interactions/${this.id}/callback`;
    if (Date.now() - this.createdTimestamp > LIMITS.interactionAckMs) {
      throw apiError(10062, 'Unknown interaction', 404, 'POST', what);
    }
    if (this.acknowledgedBy) {
      throw apiError(40060, 'Interaction has already been acknowledged.', 400, 'POST', what);
    }
    this.acknowledgedBy = how;
  }

  protected async assertAcknowledged(call: string): Promise<void> {
    await this.discord.rest(`interaction.${call}`);
    if (!this.deferred && !this.replied) throw new DiscordjsError(DiscordjsErrorCodes.InteractionNotReplied);
    if (Date.now() - this.createdTimestamp > LIMITS.interactionTokenMs) {
      throw apiError(50027, 'Invalid Webhook Token', 401, 'POST', `webhooks/${this.applicationId}`);
    }
  }

  /** The message whose component was used, or that the modal was opened from. */
  protected get sourceMessage(): EmulatedMessage | null {
    return null;
  }

  /** Acknowledges by editing the message the component is on. */
  protected async updateSource(input: any): Promise<{ id: string }> {
    const payload = normalisePayload(input, 'interaction.update');
    await this.acknowledge('update');
    this.sourceMessage?.applyEdit(payload);
    this.replied = true;
    return { id: this.id };
  }

  protected async deferSourceUpdate(): Promise<{ id: string }> {
    await this.acknowledge('deferUpdate');
    this.deferred = true;
    return { id: this.id };
  }

  /** Only as the first response, and not to a modal. */
  protected async openModal(input: any): Promise<void> {
    const modal = normaliseModal(input);
    await this.acknowledge('showModal');
    this.modal = modal;
    OBSERVER.seen?.(modal, 'modal');
    this.replied = true;
  }

  /** An ephemeral response is a message in no channel; a public one is posted to the channel. */
  private createResponse(payload: Payload, ephemeral: boolean): EmulatedMessage {
    if (!ephemeral) return this.channel.post(payload);
    if (isEmpty(payload)) {
      throw apiError(50006, 'Cannot send an empty message', 400, 'POST', `interactions/${this.id}/callback`);
    }
    const bot = this.discord.botUser;
    return new EmulatedMessage(this.discord, this.discord.newId(), this.channel, bot, payload, true);
  }

  async reply(input: any): Promise<{ id: string }> {
    const payload = normalisePayload(input, 'interaction.reply');
    await this.acknowledge('reply');
    this.ephemeral = payload.ephemeral;
    this.response = this.createResponse(payload, payload.ephemeral);
    this.replied = true;
    return { id: this.id };
  }

  async deferReply(options: any = {}): Promise<{ id: string }> {
    const payload = normalisePayload(options, 'interaction.deferReply');
    if (!isEmpty(payload)) throw new NotEmulatedError('deferReply with message content');
    await this.acknowledge('deferReply');
    this.ephemeral = payload.ephemeral;
    this.deferred = true;
    return { id: this.id };
  }

  async editReply(input: any): Promise<EmulatedMessage> {
    await this.assertAcknowledged('editReply');
    const payload = normalisePayload(input, 'interaction.editReply');
    if (this.response) {
      this.response.applyEdit(payload);
    } else if (this.acknowledgedBy === 'deferUpdate' && this.sourceMessage) {
      // The "reply" is the message the component is on.
      this.sourceMessage.applyEdit(payload);
      this.response = this.sourceMessage;
    } else {
      this.response = this.createResponse(payload, this.ephemeral === true);
    }
    this.replied = true;
    return this.response;
  }

  async followUp(input: any): Promise<EmulatedMessage> {
    await this.assertAcknowledged('followUp');
    const payload = normalisePayload(input, 'interaction.followUp');
    const message = this.createResponse(payload, payload.ephemeral);
    this.followUps.push(message);
    this.replied = true;
    return message;
  }

  async deleteReply(): Promise<void> {
    await this.assertAcknowledged('deleteReply');
    if (!this.response) throw apiError(10008, 'Unknown Message', 404, 'DELETE', `webhooks/${this.applicationId}`);
    this.response.markDeleted();
  }

  async fetchReply(): Promise<EmulatedMessage> {
    await this.assertAcknowledged('fetchReply');
    if (!this.response) throw apiError(10008, 'Unknown Message', 404, 'GET', `webhooks/${this.applicationId}`);
    return this.response;
  }
}

export class EmulatedButtonInteraction extends EmulatedInteraction {
  readonly type = InteractionType.MessageComponent;
  readonly componentType = ComponentType.Button;

  constructor(
    discord: EmulatedDiscord,
    user: EmulatedUser,
    readonly message: EmulatedMessage,
    readonly customId: string,
  ) {
    super(djs.ButtonInteraction, 'ButtonInteraction', discord, user, message.channel as EmulatedTextChannel, [
      'isButton',
      'isMessageComponent',
    ]);
  }

  protected get sourceMessage(): EmulatedMessage {
    return this.message;
  }

  /** Acknowledges by editing the message the button is on. */
  async update(input: any): Promise<{ id: string }> {
    return this.updateSource(input);
  }

  async deferUpdate(): Promise<{ id: string }> {
    return this.deferSourceUpdate();
  }

  async showModal(modal: any): Promise<void> {
    await this.openModal(modal);
  }
}

export class EmulatedSelectInteraction extends EmulatedInteraction {
  readonly type = InteractionType.MessageComponent;
  readonly componentType = ComponentType.StringSelect;

  constructor(
    discord: EmulatedDiscord,
    user: EmulatedUser,
    readonly message: EmulatedMessage,
    readonly customId: string,
    readonly values: string[],
  ) {
    super(
      djs.StringSelectMenuInteraction,
      'StringSelectMenuInteraction',
      discord,
      user,
      message.channel as EmulatedTextChannel,
      ['isStringSelectMenu', 'isAnySelectMenu', 'isSelectMenu', 'isMessageComponent'],
    );
  }

  protected get sourceMessage(): EmulatedMessage {
    return this.message;
  }

  async update(input: any): Promise<{ id: string }> {
    return this.updateSource(input);
  }

  async deferUpdate(): Promise<{ id: string }> {
    return this.deferSourceUpdate();
  }

  async showModal(modal: any): Promise<void> {
    await this.openModal(modal);
  }
}

/** A pick in a menu that offers the members of the server. Of the resolved data only the ids are emulated. */
export class EmulatedUserSelectInteraction extends EmulatedInteraction {
  readonly type = InteractionType.MessageComponent;
  readonly componentType = ComponentType.UserSelect;

  constructor(
    discord: EmulatedDiscord,
    user: EmulatedUser,
    readonly message: EmulatedMessage,
    readonly customId: string,
    readonly values: string[],
  ) {
    super(
      djs.UserSelectMenuInteraction,
      'UserSelectMenuInteraction',
      discord,
      user,
      message.channel as EmulatedTextChannel,
      ['isUserSelectMenu', 'isAnySelectMenu', 'isMessageComponent'],
    );
  }

  protected get sourceMessage(): EmulatedMessage {
    return this.message;
  }

  async deferUpdate(): Promise<{ id: string }> {
    return this.deferSourceUpdate();
  }
}

export class EmulatedModalSubmitInteraction extends EmulatedInteraction {
  readonly type = InteractionType.ModalSubmit;
  readonly fields: { getTextInputValue(customId: string): string };

  constructor(
    discord: EmulatedDiscord,
    user: EmulatedUser,
    channel: EmulatedTextChannel,
    readonly customId: string,
    values: Record<string, string>,
    /** The message of the component that opened the modal; null after a command. */
    readonly message: EmulatedMessage | null,
  ) {
    super(djs.ModalSubmitInteraction, 'ModalSubmitInteraction', discord, user, channel, ['isModalSubmit']);
    this.fields = strict(
      {
        getTextInputValue: (id: string) => {
          if (!(id in values)) {
            throw new DiscordjsTypeError(DiscordjsErrorCodes.ModalSubmitInteractionFieldNotFound, id);
          }
          return values[id];
        },
      },
      djs.ModalSubmitFields,
      'ModalSubmitFields',
      ['components', 'fields'],
    );
  }

  protected get sourceMessage(): EmulatedMessage | null {
    return this.message;
  }

  isFromMessage(): boolean {
    return this.message !== null;
  }

  async update(input: any): Promise<{ id: string }> {
    return this.updateSource(input);
  }

  async deferUpdate(): Promise<{ id: string }> {
    return this.deferSourceUpdate();
  }
}

export type CommandOptions = Record<string, string | number | boolean>;

export class EmulatedCommandInteraction extends EmulatedInteraction {
  readonly type = InteractionType.ApplicationCommand;
  readonly options: {
    get(name: string, required?: boolean): { name: string; value: string | number | boolean } | null;
    getString(name: string, required?: boolean): string | null;
    getInteger(name: string, required?: boolean): number | null;
    getNumber(name: string, required?: boolean): number | null;
    getBoolean(name: string, required?: boolean): boolean | null;
    /** A user option is given by the id of the user. */
    getUser(name: string, required?: boolean): EmulatedUser | null;
    /** The option `subcommand` of `CommandOptions`. */
    getSubcommand(): string;
  };

  constructor(
    discord: EmulatedDiscord,
    user: EmulatedUser,
    channel: EmulatedTextChannel,
    readonly commandName: string,
    values: CommandOptions,
  ) {
    super(djs.ChatInputCommandInteraction, 'ChatInputCommandInteraction', discord, user, channel, [
      'isCommand',
      'isChatInputCommand',
    ]);

    const get = (name: string, required = false) => {
      if (name in values) return { name, value: values[name] };
      if (required) {
        throw new DiscordjsTypeError(DiscordjsErrorCodes.CommandInteractionOptionNotFound, name);
      }
      return null;
    };
    const typed =
      <T>(type: string) =>
      (name: string, required = false): T | null => {
        const option = get(name, required);
        if (option === null) return null;
        if (typeof option.value !== type) {
          throw new DiscordjsTypeError(
            DiscordjsErrorCodes.CommandInteractionOptionType,
            name,
            typeof option.value,
            type,
          );
        }
        return option.value as T;
      };
    this.options = strict(
      {
        get,
        getString: typed<string>('string'),
        getInteger: typed<number>('number'),
        getNumber: typed<number>('number'),
        getBoolean: typed<boolean>('boolean'),
        getSubcommand: () => {
          if (typeof values.subcommand === 'string') return values.subcommand;
          throw new DiscordjsTypeError(DiscordjsErrorCodes.CommandInteractionOptionNoSubcommand);
        },
        getUser: (name: string, required = false) => {
          const id = typed<string>('string')(name, required);
          if (id === null) return null;
          const resolved = discord.users.get(id);
          if (!resolved) {
            throw new DiscordjsTypeError(DiscordjsErrorCodes.CommandInteractionOptionType, name, 'string', 'user');
          }
          return resolved;
        },
      },
      djs.CommandInteractionOptionResolver,
      'CommandInteractionOptionResolver',
    );
  }

  async showModal(modal: any): Promise<void> {
    await this.openModal(modal);
  }
}

// --- client ------------------------------------------------------------------------------------------------------

/** One gateway session of the bot. Created by EmulatedDiscord.connect(); a restarted bot gets a new one. */
export class EmulatedClient extends EventEmitter {
  /** test-facing */
  destroyed = false;
  /** test-facing */
  loggedIn = false;
  readonly users: {
    cache: djs.Collection<string, EmulatedUser>;
    fetch(id: string): Promise<EmulatedUser>;
    resolve(id: string): EmulatedUser | null;
  };
  readonly guilds: { cache: djs.Collection<string, EmulatedGuild>; fetch(id?: string): Promise<EmulatedGuild> };

  constructor(private readonly discord: EmulatedDiscord) {
    super();

    const userCache = new Collection<string, EmulatedUser>();
    this.users = strict(
      {
        cache: userCache,
        fetch: async (id: string) => {
          await discord.rest('users.fetch');
          const user = discord.users.get(id);
          if (!user) throw apiError(10013, 'Unknown User', 404, 'GET', `users/${id}`);
          userCache.set(id, user);
          return user;
        },
        resolve: (id: string) => userCache.get(id) ?? null,
      },
      djs.UserManager,
      'UserManager',
    );

    this.guilds = strict(
      {
        cache: new Collection<string, EmulatedGuild>(),
        fetch: async (id?: string) => {
          await discord.rest('guilds.fetch');
          if (typeof id !== 'string') throw new NotEmulatedError('client.guilds.fetch() without an id');
          if (id !== discord.guild.id) throw apiError(10004, 'Unknown Guild', 404, 'GET', `guilds/${id}`);
          return discord.guild;
        },
      },
      djs.GuildManager,
      'GuildManager',
    );

    return strict(this, djs.Client, 'Client', ['options', 'rest', 'ws', 'voice', 'shard', 'channels', 'token']);
  }

  /** Null until logged in, as in discord.js. */
  get user(): EmulatedUser | null {
    return this.loggedIn ? this.discord.botUser : null;
  }

  get application(): { id: string } | null {
    return this.loggedIn ? { id: this.discord.applicationId } : null;
  }

  isReady(): boolean {
    return this.loggedIn && !this.destroyed;
  }

  async login(token?: string): Promise<string> {
    if (typeof token !== 'string' || token.length === 0) throw new DiscordjsError(DiscordjsErrorCodes.TokenInvalid);
    if (this.destroyed) throw new Error('This client was destroyed');
    this.loggedIn = true;
    this.users.cache.set(this.discord.botUser.id, this.discord.botUser);
    this.guilds.cache.set(this.discord.guild.id, this.discord.guild);
    // The gateway reports ready a moment after login() has resolved.
    queueMicrotask(() => {
      this.emit('ready', this);
      this.emit('clientReady', this);
    });
    return token;
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
  }
}

// --- the server side ---------------------------------------------------------------------------------------------

export interface EmulatedDiscordOptions {
  guildName?: string;
  botName?: string;
}

export class EmulatedDiscord {
  readonly guild: EmulatedGuild;
  readonly botUser: EmulatedUser;
  readonly applicationId: string;
  /** Every user Discord knows (members of the guild or not), by id. */
  readonly users = new Map<string, EmulatedUser>();
  /** The slash commands "deployed" to the guild, as API data. Used to check what a test invokes. */
  commands: Json[] = [];
  /** The bot's current gateway session, null while the bot is down. */
  session: EmulatedClient | null = null;
  /** Every REST-like call the bot made, in order: "channels.create", "channel.send", "message.edit", ... */
  calls: string[] = [];
  /** Every request of the bot that carried files, in order. */
  uploads: EmulatedUpload[] = [];
  /** Deleted messages the client still has in its cache, by id, see deleteMessageManually. */
  readonly missedDeletions = new Map<string, EmulatedMessage>();
  /** Members who left without the client noticing, by user id, see removeMember. */
  readonly missedLeavers = new Map<string, EmulatedMember>();
  private nextId = 100000000000000000n;
  private failures = new Map<string, Error[]>();
  private refusals: Array<{ call: string; where: (target: any) => boolean; error: Error }> = [];
  private gates = new Map<string, { wait: Promise<void>; onReached: () => void }>();
  private readonly adminRole: EmulatedRole;

  constructor(options: EmulatedDiscordOptions = {}) {
    this.guild = new EmulatedGuild(this, this.newId(), options.guildName ?? 'Emulated Guild');
    this.adminRole = this.guild.addRole('admin', PermissionFlagsBits.Administrator);
    this.botUser = this.addUser(options.botName ?? 'QueueBot', { bot: true, admin: true });
    this.applicationId = this.botUser.id;
  }

  newId(): string {
    return String(this.nextId++);
  }

  /** Creates a user and (unless `member: false`) makes them a member of the guild. */
  addUser(name: string, options: UserOptions = {}): EmulatedUser {
    const user = new EmulatedUser(this, this.newId(), { username: name, ...options });
    this.users.set(user.id, user);
    if (options.member !== false) {
      const member = new EmulatedMember(this, this.guild, user, options.nickname ?? null);
      if (options.admin) member.roles.cache.set(this.adminRole.id, this.adminRole);
      this.guild.memberList.set(user.id, member);
    }
    return user;
  }

  /**
   * The user leaves (or is kicked from) the guild. With `missed` the client did not hear of it (the bot has no
   * GuildMembers intent): a fetch without `force` still returns the member.
   */
  removeMember(userId: string, options: { missed?: boolean } = {}): void {
    const member = this.guild.memberList.get(userId);
    if (options.missed && member) this.missedLeavers.set(userId, member);
    this.guild.setVoiceChannel(userId, null, 'user');
    this.guild.memberList.delete(userId);
  }

  /**
   * The user joins a voice channel (or switches to it). Throws where the Discord client would not let them; the
   * permissions are checked for this, unlike when the bot moves somebody.
   */
  joinVoice(userId: string, channel: EmulatedVoiceChannel): void {
    if (channel.deleted) throw new Error(`The voice channel ${channel.name} does not exist any more`);
    if (!channel.connectableBy(userId)) throw new Error(`The user may not join the voice channel ${channel.name}`);
    this.guild.setVoiceChannel(userId, channel.id, 'user');
  }

  leaveVoice(userId: string): void {
    this.guild.setVoiceChannel(userId, null, 'user');
  }

  /** A new gateway session with empty caches. A previous session stops receiving events. */
  connect(): EmulatedClient {
    this.session = new EmulatedClient(this);
    this.missedDeletions.clear();
    this.missedLeavers.clear();
    return this.session;
  }

  /** The bot process is gone: no session, every REST call of code that is still running fails. */
  disconnect(): void {
    if (this.session) this.session.destroyed = true;
    this.session = null;
  }

  /** Makes the next `call` (a name as recorded in `calls`, e.g. "channels.create") fail. */
  failNext(call: string, error: Error = new Error(`emulated Discord failure in ${call}`)): Error {
    this.failures.set(call, [...(this.failures.get(call) ?? []), error]);
    return error;
  }

  /**
   * Makes every `call` fail whose target matches, until the returned function is called. The target is what the call
   * is about: the channel (channel.send, permissionOverwrites.set, messages.fetch), the message (message.edit), the
   * options (channels.create), `{ userId }` (members.fetch), the interaction (interaction.*).
   */
  refuse(
    call: string,
    where: (target: any) => boolean = () => true,
    error: Error = new Error(`emulated Discord refuses ${call}`),
  ): () => void {
    const refusal = { call, where, error };
    this.refusals.push(refusal);
    return () => {
      this.refusals = this.refusals.filter((candidate) => candidate !== refusal);
    };
  }

  /** Makes every `call` from now on wait until the returned gate is released (a slow Discord API). */
  pause(call: string): Gate {
    let release!: () => void;
    let onReached!: () => void;
    const wait = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (onReached = resolve));
    this.gates.set(call, { wait, onReached });
    return {
      reached,
      release: () => {
        this.gates.delete(call);
        release();
      },
    };
  }

  /** Bookkeeping for everything that is a REST request in real life. */
  async rest(call: string, target?: unknown): Promise<void> {
    this.assertConnected();
    const gate = this.gates.get(call);
    if (gate) {
      gate.onReached();
      await gate.wait;
      this.assertConnected();
    }
    this.calls.push(call);
    const failure = this.failures.get(call)?.shift();
    if (failure) throw failure;
    const refusal = this.refusals.find((candidate) => candidate.call === call && candidate.where(target));
    if (refusal) throw refusal.error;
  }

  /** Bookkeeping of a request that went through; without files it is no upload. */
  recordUpload(how: EmulatedUpload['how'], message: EmulatedMessage, files: unknown): void {
    if (!Array.isArray(files) || files.length === 0) return;
    this.uploads.push({
      at: Date.now(),
      how,
      message,
      names: message.files.slice(-files.length).map((file) => file.name),
      sizes: message.files.slice(-files.length).map((file) => file.data.length),
    });
  }

  private assertConnected(): void {
    if (!this.session || this.session.destroyed) {
      // What @discordjs/rest throws once client.destroy() has removed the token.
      throw new Error('Expected token to be set for this request, but none was present');
    }
  }

  /** Someone with the permission to do so deletes a channel by hand (not the bot). */
  deleteChannelManually(channel: EmulatedChannel): void {
    channel.deleted = true;
    this.guild.channels.cache.delete(channel.id);
    this.guild.disconnectVoice(channel.id);
    for (const child of this.guild.channels.cache.values()) {
      if (child.parentId === channel.id) child.parentId = null;
    }
  }

  /**
   * Someone with the permission to do so deletes a message by hand (not the bot). With `missed` it happened in a gap
   * of the gateway connection: the client still has the message in its cache and a fetch without `force` returns it.
   */
  deleteMessageManually(message: EmulatedMessage, options: { missed?: boolean } = {}): void {
    if (options.missed) this.missedDeletions.set(message.id, message);
    message.markDeleted();
  }

  /**
   * Someone with the permission to do so (an administrator, in the channel settings of the Discord client) gives
   * a user or a role an overwrite on a channel, replacing the one they had there. Not a call of the bot. `by`: who
   * did it, for the audit log.
   */
  setOverwriteManually(
    channel: EmulatedChannel,
    target: EmulatedUser | EmulatedRole | { id: string },
    permissions: { allow?: bigint | bigint[]; deny?: bigint | bigint[] },
    options: { by?: { id: string } } = {},
  ): void {
    const known = channel.permissionOverwrites.cache.has(target.id);
    this.logOverwrite(
      known ? AuditLogEvent.ChannelOverwriteUpdate : AuditLogEvent.ChannelOverwriteCreate,
      channel,
      target,
      options.by,
    );
    const type = this.guild.roles.cache.has(target.id) ? OverwriteType.Role : OverwriteType.Member;
    channel.permissionOverwrites.cache.set(target.id, {
      id: target.id,
      type,
      allow: new PermissionsBitField(permissions.allow ?? 0n).freeze(),
      deny: new PermissionsBitField(permissions.deny ?? 0n).freeze(),
    });
  }

  /** Someone with the permission to do so removes the overwrite a user or a role has on a channel. */
  removeOverwriteManually(
    channel: EmulatedChannel,
    target: EmulatedUser | EmulatedRole | { id: string },
    options: { by?: { id: string } } = {},
  ): void {
    channel.permissionOverwrites.cache.delete(target.id);
    this.logOverwrite(AuditLogEvent.ChannelOverwriteDelete, channel, target, options.by);
  }

  private logOverwrite(action: number, channel: { id: string }, target: { id: string }, by?: { id: string }): void {
    if (!by) return;
    this.guild.auditLog.push({
      id: this.newId(),
      action,
      executorId: by.id,
      targetId: channel.id,
      extra: { id: target.id },
      createdTimestamp: Date.now(),
    });
  }

  /** Like discord.js: a bare id has to be a role or a user in the client's cache. */
  resolveOverwrite(overwrite: any): Overwrite {
    const id: string = typeof overwrite.id === 'string' ? overwrite.id : overwrite.id?.id;
    let type: djs.OverwriteType;
    if (typeof overwrite.type === 'number' && overwrite.type in OverwriteType) {
      type = overwrite.type;
    } else if (this.guild.roles.cache.has(id)) {
      type = OverwriteType.Role;
    } else if (this.session?.users.cache.has(id)) {
      type = OverwriteType.Member;
    } else {
      throw new DiscordjsTypeError(DiscordjsErrorCodes.InvalidType, 'parameter', 'cached User or Role');
    }
    return {
      id,
      type,
      allow: new PermissionsBitField(overwrite.allow ?? 0n).freeze(),
      deny: new PermissionsBitField(overwrite.deny ?? 0n).freeze(),
    };
  }

  /**
   * The permissions of a user in a channel, computed like Discord does: the roles' permissions (Administrator wins
   * everything), then the channel's overwrites for @everyone, for the member's roles and for the member. Someone
   * who is not a member of the guild has none.
   */
  permissionsFor(userId: string, channel: EmulatedChannel): djs.PermissionsBitField {
    const member = this.guild.memberList.get(userId);
    if (!member || channel.deleted) return new PermissionsBitField(0n).freeze();

    let bits = 0n;
    for (const role of member.roles.cache.values()) bits |= role.bits;
    if ((bits & PermissionFlagsBits.Administrator) !== 0n) return new PermissionsBitField(PermissionsBitField.All);

    const overwrites = channel.permissionOverwrites.cache;
    const everyone = overwrites.get(this.guild.id);
    if (everyone) bits = (bits & ~everyone.deny.bitfield) | everyone.allow.bitfield;

    let roleAllow = 0n;
    let roleDeny = 0n;
    for (const role of member.roles.cache.values()) {
      const overwrite = role.id === this.guild.id ? undefined : overwrites.get(role.id);
      if (overwrite?.type === OverwriteType.Role) {
        roleAllow |= overwrite.allow.bitfield;
        roleDeny |= overwrite.deny.bitfield;
      }
    }
    bits = (bits & ~roleDeny) | roleAllow;

    const own = overwrites.get(userId);
    if (own?.type === OverwriteType.Member) bits = (bits & ~own.deny.bitfield) | own.allow.bitfield;

    return new PermissionsBitField(bits).freeze();
  }

  canView(userId: string, channel: EmulatedChannel): boolean {
    return this.permissionsFor(userId, channel).has(PermissionFlagsBits.ViewChannel);
  }

  canSend(userId: string, channel: EmulatedChannel): boolean {
    const permissions = this.permissionsFor(userId, channel);
    return permissions.has(PermissionFlagsBits.ViewChannel) && permissions.has(PermissionFlagsBits.SendMessages);
  }

  /** The deployed command with this name, as API data. */
  command(name: string): Json | undefined {
    return this.commands.find((command) => command.name === name);
  }

  /**
   * Checks a slash command invocation the way the Discord client would before sending it: the command exists, the
   * user is allowed to use it, required options are there and every value is of the right type and an allowed choice.
   */
  validateCommand(userId: string, name: string, { subcommand, ...values }: CommandOptions): void {
    const command = this.command(name);
    if (!command) {
      const known = this.commands.map((candidate) => `/${candidate.name}`).join(', ') || 'none';
      throw new Error(`There is no slash command /${name}. Deployed: ${known}`);
    }

    const required = BigInt(command.default_member_permissions ?? 0);
    const member = this.guild.memberList.get(userId);
    if (!member || (member.permissions.bitfield & required) !== required) {
      throw new Error(`/${name} is not available to this user (needs permissions ${required})`);
    }

    const subcommands = (command.options ?? []).filter(
      (option: Json) => option.type === ApplicationCommandOptionType.Subcommand,
    );
    const chosen = subcommands.find((option: Json) => option.name === subcommand);
    if ((subcommands.length > 0 || subcommand !== undefined) && !chosen) {
      throw new Error(`/${name} has no subcommand ${JSON.stringify(subcommand)}`);
    }
    const definitions: Json[] = (chosen ?? command).options ?? [];
    for (const definition of definitions) {
      if (definition.required && !(definition.name in values)) {
        throw new Error(`/${name}: the required option "${definition.name}" is missing`);
      }
    }
    for (const [optionName, value] of Object.entries(values)) {
      const definition = definitions.find((candidate) => candidate.name === optionName);
      if (!definition) throw new Error(`/${name} has no option "${optionName}"`);
      const expected =
        definition.type === ApplicationCommandOptionType.String || definition.type === ApplicationCommandOptionType.User
          ? 'string'
          : definition.type === ApplicationCommandOptionType.Boolean
            ? 'boolean'
            : definition.type === ApplicationCommandOptionType.Integer ||
                definition.type === ApplicationCommandOptionType.Number
              ? 'number'
              : null;
      if (expected === null) throw new NotEmulatedError(`command option type ${definition.type}`);
      if (typeof value !== expected) throw new Error(`/${name}: option "${optionName}" has to be a ${expected}`);
      // The Discord client only lets the user pick an existing user.
      if (definition.type === ApplicationCommandOptionType.User && !this.users.has(value as string)) {
        throw new Error(`/${name}: option "${optionName}" has to be the id of a user, got ${JSON.stringify(value)}`);
      }
      const choices: Json[] | undefined = definition.choices;
      if (choices && !choices.some((choice) => choice.value === value)) {
        const allowed = choices.map((choice) => JSON.stringify(choice.value)).join(', ');
        throw new Error(`/${name}: ${JSON.stringify(value)} is not a choice of "${optionName}" (${allowed})`);
      }
    }
  }

  /**
   * Delivers an interaction to the bot and waits until every interactionCreate listener has finished. Returns false
   * if there is no bot to deliver it to. What the listeners threw ends up in `interaction.listenerErrors`.
   */
  async dispatch(interaction: EmulatedInteraction): Promise<boolean> {
    const session = this.session;
    if (!session || !session.isReady()) return false;

    // An interaction carries its user, which puts the user into the client's cache.
    session.users.cache.set(interaction.user.id, interaction.user);

    const running = session
      .rawListeners('interactionCreate')
      .map(async (listener) => listener.call(session, interaction));
    for (const result of await Promise.allSettled(running)) {
      if (result.status === 'rejected') interaction.listenerErrors.push(result.reason);
    }
    return true;
  }
}
