/**
 * The Discord channels of the tournaments of one gamemode, and who the council is.
 *
 * Permanent, in the gamemode's category, ensured at startup (the only place where a channel is looked up by name):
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
const BOT_VOICE = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.MoveMembers,
];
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

/**
 * Makes the council text channel private again without touching the access an administrator has handed out: the
 * overwrites for @everyone and the bot are put back if they are not what they should be, every other one stays.
 */
async function repairCouncilChannel(channel: TextChannel, guild: Guild, botId: string): Promise<void> {
  const everyone = channel.permissionOverwrites.cache.get(guild.roles.everyone.id);
  const bot = channel.permissionOverwrites.cache.get(botId);
  const hidden =
    everyone !== undefined &&
    everyone.deny.has(PermissionFlagsBits.ViewChannel) &&
    !everyone.allow.has(PermissionFlagsBits.ViewChannel);
  const botIn = bot !== undefined && bot.allow.has(BOT_TEXT);
  if (hidden && botIn) return;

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
}

/**
 * Finds or creates the four permanent channels. The weekly channel and the lounge get their permissions set again
 * on every start; the council channel keeps whatever access was handed out (that IS the council).
 */
export async function ensurePermanentChannels(
  client: Client,
  guild: Guild,
  category: CategoryChannel,
  gamemodeId: string,
): Promise<PermanentChannels> {
  const botId = client.user!.id;

  const weeklyName = weeklyChannelName(gamemodeId);
  let weekly = findChannel<TextChannel>(guild, category, weeklyName, ChannelType.GuildText);
  if (!weekly) {
    weekly = await guild.channels.create({
      name: weeklyName,
      type: ChannelType.GuildText,
      parent: category.id,
      permissionOverwrites: weeklyOverwrites(guild, botId),
    });
    console.log(`Created tournament channel: ${weeklyName}`);
  } else {
    await weekly.permissionOverwrites.set(weeklyOverwrites(guild, botId));
  }

  const councilName = councilChannelName(gamemodeId);
  let council = findChannel<TextChannel>(guild, category, councilName, ChannelType.GuildText);
  if (!council) {
    council = await guild.channels.create({
      name: councilName,
      type: ChannelType.GuildText,
      parent: category.id,
      permissionOverwrites: councilOverwrites(guild, botId),
    });
    console.log(`Created tournament council channel: ${councilName}`);
  } else {
    await repairCouncilChannel(council, guild, botId);
  }

  let lounge = findChannel<VoiceChannel>(guild, category, LOUNGE_VOICE_NAME, ChannelType.GuildVoice);
  if (!lounge) {
    lounge = await guild.channels.create({
      name: LOUNGE_VOICE_NAME,
      type: ChannelType.GuildVoice,
      parent: category.id,
      permissionOverwrites: loungeOverwrites(guild, botId),
    });
    console.log(`Created tournament voice channel: ${LOUNGE_VOICE_NAME} (${gamemodeId})`);
  } else {
    await lounge.permissionOverwrites.set(loungeOverwrites(guild, botId));
  }

  let councilVoice = findChannel<VoiceChannel>(guild, category, COUNCIL_VOICE_NAME, ChannelType.GuildVoice);
  if (!councilVoice) {
    councilVoice = await guild.channels.create({
      name: COUNCIL_VOICE_NAME,
      type: ChannelType.GuildVoice,
      parent: category.id,
      permissionOverwrites: councilVoiceOverwrites(guild, botId),
    });
    console.log(`Created tournament voice channel: ${COUNCIL_VOICE_NAME} (${gamemodeId})`);
  }
  await syncCouncilVoice(council, councilVoice, guild, botId);

  return { weekly, council, lounge, councilVoice };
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
 * THE council check, used for everything only the council may do: an administrator, or whoever can see the
 * council text channel right now. There is no list: access is read from the channel's permissions at the moment
 * of the action, so adding or removing somebody in Discord takes effect at once.
 */
export function isCouncilMember(
  councilChannel: GuildBasedChannel | null | undefined,
  member: GuildMember | null,
): boolean {
  if (!member) return false;
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  if (!councilChannel) return false;
  return councilChannel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel) ?? false;
}

/** The member with that user id, or null when they are not in the guild (any more). */
export async function fetchMember(guild: Guild, userId: string): Promise<GuildMember | null> {
  try {
    return await guild.members.fetch(userId);
  } catch {
    return null;
  }
}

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
