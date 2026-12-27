/**
 * The Discord channels of the tournaments of one gamemode, and who the council is.
 *
 * Permanent, in the gamemode's category, ensured at startup. A channel is found by its id where one is known (from
 * the newest stored tournaments, see knownChannelIds in service.ts), so an administrator can rename or move it; the
 * name is only looked for when there is no such channel:
 *   #<gamemodeId>-weekly           everyone reads, only the bot writes: players act through buttons
 *   #<gamemodeId>-weekly-council   hidden; whoever is given access to it in Discord is the council
 *   Weekly Lounge (voice)          everyone may join
 *   Weekly Council (voice)         the same access as the council text channel (mirrored, see syncCouncilVoice)
 *
 * Temporary, per tournament: a category for its match channels (stage 2 fills it), see createMatchCategory.
 */
import {
  CategoryChannel,
  ChannelType,
  Client,
  Guild,
  GuildBasedChannel,
  GuildMember,
  OverwriteType,
  PermissionFlagsBits,
  TextChannel,
  VoiceChannel,
} from 'discord.js';
import { isTestPlayer } from '../../utils/test_players';

export const LOUNGE_VOICE_NAME = 'Weekly Lounge';
export const COUNCIL_VOICE_NAME = 'Weekly Council';

export const weeklyChannelName = (gamemodeId: string): string => `${gamemodeId}-weekly`.toLowerCase();
export const councilChannelName = (gamemodeId: string): string => `${gamemodeId}-weekly-council`.toLowerCase();

export interface PermanentChannels {
  weekly: TextChannel;
  council: TextChannel;
  lounge: VoiceChannel;
  councilVoice: VoiceChannel;
}

interface OverwriteInput {
  id: string;
  type: OverwriteType;
  allow?: bigint[] | bigint;
  deny?: bigint[] | bigint;
}

const BOT_TEXT = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageMessages,
];
// Not Move Members: a bot that lacks it cannot grant it to itself, and would then not even get its channels.
const BOT_VOICE = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels];
const NO_WRITING = [
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.CreatePrivateThreads,
];
/** What a voice channel needs on top of being visible. */
const VOICE_ACCESS = PermissionFlagsBits.Connect | PermissionFlagsBits.Speak;

function weeklyOverwrites(guild: Guild, botId: string): OverwriteInput[] {
  return [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      allow: [PermissionFlagsBits.ViewChannel],
      deny: NO_WRITING,
    },
    { id: botId, type: OverwriteType.Member, allow: BOT_TEXT },
  ];
}

function councilOverwrites(guild: Guild, botId: string): OverwriteInput[] {
  return [
    { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
    { id: botId, type: OverwriteType.Member, allow: BOT_TEXT },
  ];
}

function loungeOverwrites(guild: Guild, botId: string): OverwriteInput[] {
  return [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak],
    },
    { id: botId, type: OverwriteType.Member, allow: BOT_VOICE },
  ];
}

function councilVoiceOverwrites(guild: Guild, botId: string): OverwriteInput[] {
  return [
    {
      id: guild.roles.everyone.id,
      type: OverwriteType.Role,
      deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
    },
    { id: botId, type: OverwriteType.Member, allow: BOT_VOICE },
  ];
}

function findChannel<T extends GuildBasedChannel>(
  guild: Guild,
  category: CategoryChannel,
  name: string,
  type: ChannelType,
): T | undefined {
  return guild.channels.cache.find(
    (channel) => channel.name === name && channel.type === type && channel.parentId === category.id,
  ) as T | undefined;
}

/** Whether @everyone can see the channel by its own overwrite (or nothing keeps them out). */
export function openToEveryone(channel: TextChannel, guild: Guild): boolean {
  const everyone = channel.permissionOverwrites.cache.get(guild.roles.everyone.id);
  return !(
    everyone !== undefined &&
    everyone.deny.has(PermissionFlagsBits.ViewChannel) &&
    !everyone.allow.has(PermissionFlagsBits.ViewChannel)
  );
}

/**
 * Makes the council text channel private again without touching the access an administrator has handed out: the
 * overwrites for @everyone and the bot are put back if they are not what they should be, every other one stays.
 * Returns whether something had to be written. Called at startup and by the tick.
 */
export async function repairCouncilChannel(channel: TextChannel, guild: Guild, botId: string): Promise<boolean> {
  const bot = channel.permissionOverwrites.cache.get(botId);
  const botIn = bot !== undefined && bot.allow.has(BOT_TEXT);
  if (!openToEveryone(channel, guild) && botIn) return false;

  const kept: OverwriteInput[] = [...channel.permissionOverwrites.cache.values()]
    .filter((overwrite) => overwrite.id !== guild.roles.everyone.id && overwrite.id !== botId)
    .map((overwrite) => ({
      id: overwrite.id,
      type: overwrite.type,
      allow: overwrite.allow.bitfield,
      deny: overwrite.deny.bitfield,
    }));
  await channel.permissionOverwrites.set([...councilOverwrites(guild, botId), ...kept]);
  console.log(`Made the council channel #${channel.name} private again`);
  return true;
}

export type PermanentChannelKey = keyof PermanentChannels;
export type KnownChannelIds = Partial<Record<PermanentChannelKey, string>>;

interface ChannelPlan {
  name: string;
  type: ChannelType.GuildText | ChannelType.GuildVoice;
  overwrites: OverwriteInput[];
}

/** What each permanent channel is called and who may do what in it when it is new. In the order they are created. */
function channelPlans(guild: Guild, botId: string, gamemodeId: string): Record<PermanentChannelKey, ChannelPlan> {
  return {
    weekly: {
      name: weeklyChannelName(gamemodeId),
      type: ChannelType.GuildText,
      overwrites: weeklyOverwrites(guild, botId),
    },
    council: {
      name: councilChannelName(gamemodeId),
      type: ChannelType.GuildText,
      overwrites: councilOverwrites(guild, botId),
    },
    lounge: { name: LOUNGE_VOICE_NAME, type: ChannelType.GuildVoice, overwrites: loungeOverwrites(guild, botId) },
    councilVoice: {
      name: COUNCIL_VOICE_NAME,
      type: ChannelType.GuildVoice,
      overwrites: councilVoiceOverwrites(guild, botId),
    },
  };
}

/** Finds one permanent channel (by its known id, else by name in the category) or creates it. */
export async function ensurePermanentChannel<K extends PermanentChannelKey>(
  client: Client,
  guild: Guild,
  category: CategoryChannel,
  gamemodeId: string,
  key: K,
  knownId?: string,
): Promise<{ channel: PermanentChannels[K]; created: boolean }> {
  const { name, type, overwrites } = channelPlans(guild, client.user!.id, gamemodeId)[key];
  const known = knownId ? guild.channels.cache.get(knownId) : undefined;
  const existing = known?.type === type ? known : findChannel(guild, category, name, type);
  if (existing) return { channel: existing as PermanentChannels[K], created: false };
  const channel = await guild.channels.create({ name, type, parent: category.id, permissionOverwrites: overwrites });
  console.log(`Created tournament channel: ${name} (${gamemodeId})`);
  return { channel: channel as PermanentChannels[K], created: true };
}

/**
 * Finds or creates the four permanent channels; rejects when one cannot be created. The weekly channel gets
 * its permissions set again on every start, the lounge those of everybody and the bot; the council channel keeps whatever access was handed out
 * (that IS the council). Permissions that Discord does not let the bot set are reported through `onProblem` and do
 * not stop the start: the channels are there.
 */
export async function ensurePermanentChannels(
  client: Client,
  guild: Guild,
  category: CategoryChannel,
  gamemodeId: string,
  known: KnownChannelIds = {},
  onProblem: (what: string, error: unknown) => void = () => undefined,
): Promise<PermanentChannels> {
  const botId = client.user!.id;
  const ensure = <K extends PermanentChannelKey>(key: K) =>
    ensurePermanentChannel(client, guild, category, gamemodeId, key, known[key]);
  const attempt = async (what: string, work: () => Promise<unknown>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      onProblem(what, error);
    }
  };

  const weekly = await ensure('weekly');
  if (!weekly.created) {
    await attempt('the permissions of the weekly channel', () =>
      weekly.channel.permissionOverwrites.set(weeklyOverwrites(guild, botId)),
    );
  }
  const council = await ensure('council');
  if (!council.created) {
    await attempt('the privacy of the council channel', () => repairCouncilChannel(council.channel, guild, botId));
  }
  const lounge = await ensure('lounge');
  if (!lounge.created) {
    // Who was banned from the lounge stays banned: only what is said about everybody and the bot is set again.
    const others = lounge.channel.permissionOverwrites.cache
      .filter((overwrite) => overwrite.id !== guild.roles.everyone.id && overwrite.id !== botId)
      .map((overwrite) => ({
        id: overwrite.id,
        type: overwrite.type,
        allow: overwrite.allow.bitfield,
        deny: overwrite.deny.bitfield,
      }));
    await attempt('the permissions of the lounge', () =>
      lounge.channel.permissionOverwrites.set([...loungeOverwrites(guild, botId), ...others]),
    );
  }
  const councilVoice = await ensure('councilVoice');
  await attempt('the permissions of the council voice channel', () =>
    syncCouncilVoice(council.channel, councilVoice.channel, guild, botId),
  );

  return {
    weekly: weekly.channel,
    council: council.channel,
    lounge: lounge.channel,
    councilVoice: councilVoice.channel,
  };
}

/** The overwrites the council voice channel must have so that exactly the council can see and join it. */
function mirroredOverwrites(council: TextChannel, guild: Guild, botId: string): OverwriteInput[] {
  const mirrored: OverwriteInput[] = councilVoiceOverwrites(guild, botId);
  for (const overwrite of council.permissionOverwrites.cache.values()) {
    if (overwrite.id === guild.roles.everyone.id || overwrite.id === botId) continue;
    const sees = overwrite.allow.has(PermissionFlagsBits.ViewChannel);
    const blocked = overwrite.deny.has(PermissionFlagsBits.ViewChannel);
    if (!sees && !blocked) continue;
    mirrored.push({
      id: overwrite.id,
      type: overwrite.type,
      allow: sees ? PermissionFlagsBits.ViewChannel | VOICE_ACCESS : 0n,
      deny: blocked ? PermissionFlagsBits.ViewChannel | VOICE_ACCESS : 0n,
    });
  }
  return mirrored;
}

const signature = (overwrites: OverwriteInput[]): string =>
  overwrites
    .map((overwrite) => {
      const bits = (value: bigint[] | bigint | undefined): bigint =>
        Array.isArray(value) ? value.reduce((all, bit) => all | bit, 0n) : (value ?? 0n);
      return `${overwrite.id}:${overwrite.type}:${bits(overwrite.allow)}:${bits(overwrite.deny)}`;
    })
    .sort()
    .join('|');

/**
 * Gives the council voice channel the access of the council text channel: who was given (or denied) the text
 * channel can (or cannot) see and join the voice channel. Only writes when something differs. Returns whether it
 * wrote. Called at startup and by the tick, so a change an administrator makes arrives within one tick.
 */
export async function syncCouncilVoice(
  council: TextChannel,
  councilVoice: VoiceChannel,
  guild: Guild,
  botId: string,
): Promise<boolean> {
  const wanted = mirroredOverwrites(council, guild, botId);
  const actual: OverwriteInput[] = [...councilVoice.permissionOverwrites.cache.values()].map((overwrite) => ({
    id: overwrite.id,
    type: overwrite.type,
    allow: overwrite.allow.bitfield,
    deny: overwrite.deny.bitfield,
  }));
  if (signature(wanted) === signature(actual)) return false;
  await councilVoice.permissionOverwrites.set(wanted);
  return true;
}

/**
 * THE council check, used for everything only the council may do: an administrator, or whoever was given the council
 * text channel. There is no list: access is read from the channel's permissions at the moment of the action, so
 * adding or removing somebody in Discord takes effect at once.
 *
 * Only an overwrite for the member or for one of their roles counts, evaluated like Discord does (the member's own
 * first, then an allow of any role). What @everyone may see does not: should somebody open the channel to
 * everybody, the whole server must not become the council.
 */
export function isCouncilMember(
  councilChannel: GuildBasedChannel | null | undefined,
  member: GuildMember | null,
): boolean {
  if (!member) return false;
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  if (!councilChannel || !('permissionOverwrites' in councilChannel)) return false;
  const view = PermissionFlagsBits.ViewChannel;
  const overwrites = councilChannel.permissionOverwrites.cache;
  const own = overwrites.get(member.id);
  if (own?.allow.has(view)) return true;
  if (own?.deny.has(view)) return false;
  const everyoneId = councilChannel.guild.roles.everyone.id;
  return [...member.roles.cache.values()].some(
    (role) => role.id !== everyoneId && overwrites.get(role.id)?.allow.has(view) === true,
  );
}

/**
 * The member with that user id, or null when they are not in the guild (any more). Usually from discord.js' cache,
 * which can be out of date: the bot does not get the events about members (it has no GuildMembers intent). With
 * `force` Discord is asked, for whatever depends on roles or on still being there.
 */
export async function fetchMember(
  guild: Guild,
  userId: string,
  options: { force?: boolean } = {},
): Promise<GuildMember | null> {
  if (isTestPlayer(userId)) return null;
  try {
    return await guild.members.fetch(options.force ? { user: userId, force: true } : userId);
  } catch {
    return null;
  }
}

/** Discord: no member with this user id in the guild. */
const UNKNOWN_MEMBER = 10007;

/**
 * The member as Discord knows it right now; 'gone' only when Discord says that there is no such member. 'unknown'
 * when it could not say (a timeout, an outage): nothing may be concluded from that.
 */
export async function lookUpMember(guild: Guild, userId: string): Promise<GuildMember | 'gone' | 'unknown'> {
  if (isTestPlayer(userId)) return 'unknown';
  try {
    return await guild.members.fetch({ user: userId, force: true });
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === UNKNOWN_MEMBER) return 'gone';
    console.error(`Could not look up member ${userId}:`, error);
    return 'unknown';
  }
}

/** Discord: at most this many channels in a category. */
const MAX_CHANNELS_PER_CATEGORY = 50;
/** A match has a text channel and two voice channels. */
const CHANNELS_PER_MATCH = 3;

/** Whether the channels of one more match fit into the category. */
export const hasRoomForMatch = (guild: Guild, categoryId: string): boolean =>
  guild.channels.cache.filter((channel) => channel.parentId === categoryId).size + CHANNELS_PER_MATCH <=
  MAX_CHANNELS_PER_CATEGORY;

/**
 * Creates the temporary category for the match channels of one tournament, below the guild's root. Everyone can
 * see it (spectators read along); the match channels inside set their own permissions.
 */
export async function createMatchCategory(client: Client, guild: Guild, name: string): Promise<CategoryChannel> {
  return guild.channels.create({
    name: name.slice(0, 100),
    type: ChannelType.GuildCategory,
    permissionOverwrites: [
      {
        id: guild.roles.everyone.id,
        type: OverwriteType.Role,
        allow: [PermissionFlagsBits.ViewChannel],
        deny: NO_WRITING,
      },
      { id: client.user!.id, type: OverwriteType.Member, allow: [...BOT_TEXT, ...BOT_VOICE] },
    ],
  });
}

/**
 * Deletes a match category and every channel in it. Never throws; returns false when something could not be
 * deleted (the caller keeps the id and tries again). A category that is already gone counts as deleted.
 */
export async function removeMatchCategory(guild: Guild, categoryId: string): Promise<boolean> {
  let complete = true;
  const children = guild.channels.cache.filter((channel) => channel.parentId === categoryId);
  for (const child of children.values()) {
    try {
      await child.delete();
    } catch (error) {
      complete = false;
      console.error(`Could not delete tournament match channel ${child.id}:`, error);
    }
  }
  const category = guild.channels.cache.get(categoryId);
  if (category && complete) {
    try {
      await category.delete();
    } catch (error) {
      complete = false;
      console.error(`Could not delete tournament match category ${categoryId}:`, error);
    }
  }
  return complete;
}
