/**
 * The access of the elected council members: an overwrite each on the council channel. Whoever can see that channel is
 * the council, and administrators have the last word about it:
 *  - the bot only takes back overwrites that it wrote itself; it remembers whom it gave one (seat_record.ts),
 *  - one that somebody else deleted is not put back for this election, whatever the council decides about the seat,
 *  - one that somebody else changed, and any access somebody had already, is not the bot's: it is left alone for good,
 *  - who has a role that is kept out of the channel gets none, because an overwrite of their own would beat that.
 *
 * `sync` compares what is with what should be. It runs with every tick, also between tournaments: the earlier a removal
 * is seen, the less can happen in between. What cannot be told from the permissions alone is an overwrite that was
 * deleted and given again, exactly as the bot would, between two looks. Before the bot deletes an overwrite it asks the
 * audit log of the server whether somebody else had their hands on it. Without the permission to read that, such an
 * overwrite counts as the bot's own.
 */
import { AuditLogEvent, GuildMember, OverwriteType, PermissionFlagsBits, TextChannel } from 'discord.js';
import { isCouncilMember, lookUpMember } from './channels';
import type { CycleData } from './cycle_data';
import { Access, holdersOf, seatsOf } from './seat_record';

const ACCESS = PermissionFlagsBits.ViewChannel;
/** discord.js' cache learns of a change by an event, a moment after the call. */
const CACHE_LAG_MS = 60 * 1000;
/** How often it is looked up whether the holders are still in the server, and which roles they have. */
export const SEATS_CHECK_MS = 5 * 60 * 1000;
const AUDIT_PAGE = 100;
const AUDIT_PAGES = 5;

export interface SeatsHost {
  channel: TextChannel;
  botId: string;
  now(): number;
  mutate(change: (data: CycleData) => CycleData | null): Promise<CycleData>;
}

/** Whether the overwrite of this player is there and looks like one of the bot's. */
export function looksOurs(channel: TextChannel, playerId: string): boolean {
  const overwrite = channel.permissionOverwrites.cache.get(playerId);
  return overwrite !== undefined && overwrite.allow.bitfield === ACCESS && overwrite.deny.bitfield === 0n;
}

/** Whether one of their roles is kept out of the channel. */
function keptOutByRole(channel: TextChannel, member: GuildMember): boolean {
  const everyoneId = channel.guild.roles.everyone.id;
  return [...member.roles.cache.values()].some(
    (role) => role.id !== everyoneId && channel.permissionOverwrites.cache.get(role.id)?.deny.has(ACCESS) === true,
  );
}

/** Whether somebody else gave, changed or removed the overwrite of this player since then, as far as the bot may know. */
async function touchedByOthers(
  { channel, botId }: SeatsHost,
  playerId: string,
  since: number,
  types: readonly AuditLogEvent[],
): Promise<boolean> {
  const { guild } = channel;
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) return false;
  for (const type of types) {
    let before: string | undefined;
    for (let page = 0; page < AUDIT_PAGES; page++) {
      const { entries } = await guild.fetchAuditLogs({
        type: type as AuditLogEvent.ChannelOverwriteCreate,
        limit: AUDIT_PAGE,
        ...(before ? { before } : {}),
      });
      const list = [...entries.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
      for (const entry of list) {
        if (entry.createdTimestamp <= since || entry.targetId !== channel.id) continue;
        if ((entry.extra as { id?: string } | null)?.id !== playerId) continue;
        if (entry.executorId && entry.executorId !== botId) return true;
      }
      const oldest = list[list.length - 1];
      if (!oldest || list.length < AUDIT_PAGE || oldest.createdTimestamp <= since) break;
      before = oldest.id;
    }
  }
  return false;
}
const GIVEN = [AuditLogEvent.ChannelOverwriteCreate, AuditLogEvent.ChannelOverwriteUpdate];
const DELETED = [AuditLogEvent.ChannelOverwriteDelete];

export class SeatAccess {
  private checkedAt = 0;
  /** Holders who are kept out by a role, as of the last check. */
  private readonly keptOut = new Set<string>();

  /** Gives the holders access and takes it from who has no seat any more. Safe to repeat. */
  async sync(host: SeatsHost): Promise<void> {
    const { channel } = host;
    let data = await host.mutate((current) => {
      const seats = seatsOf(current);
      if (!seats || seats.channelId === channel.id) return null;
      // On a new channel there is nothing of the bot's. What an administrator took away stays away.
      const kept = Object.entries(seats.given).filter(([, { state }]) => state === 'taken' || state === 'theirs');
      return { ...current, seats: { ...seats, channelId: channel.id, given: Object.fromEntries(kept) } };
    });
    if (!seatsOf(data)) return;

    if (host.now() - this.checkedAt >= SEATS_CHECK_MS) {
      const asked = holdersOf(data);
      data = await this.check(host, asked);
      this.checkedAt = host.now();
    }

    const failures: unknown[] = [];
    const holders = holdersOf(data);
    const given = seatsOf(data)?.given ?? {};
    for (const playerId of new Set([...Object.keys(given), ...holders])) {
      try {
        const access = Object.prototype.hasOwnProperty.call(given, playerId) ? given[playerId] : undefined;
        await this.settle(host, playerId, access, holders.includes(playerId) && !this.keptOut.has(playerId));
      } catch (error) {
        console.error(`Could not bring the council access of ${playerId} in line:`, error);
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  /** An overwrite outlives its member: who left would have the access again when they come back. */
  private async check(host: SeatsHost, holders: readonly string[]): Promise<CycleData> {
    const gone: string[] = [];
    this.keptOut.clear();
    for (const playerId of holders) {
      const member = await lookUpMember(host.channel.guild, playerId);
      if (member === 'gone') gone.push(playerId);
      else if (member !== 'unknown' && keptOutByRole(host.channel, member)) this.keptOut.add(playerId);
    }
    return this.leave(host, gone);
  }

  private leave(host: SeatsHost, gone: readonly string[]): Promise<CycleData> {
    return host.mutate((data) => {
      const seats = seatsOf(data);
      const fresh = gone.filter((playerId) => !seats?.left.includes(playerId));
      return seats && fresh.length > 0 ? { ...data, seats: { ...seats, left: [...seats.left, ...fresh] } } : null;
    });
  }

  private note(host: SeatsHost, playerId: string, access: Access | null): Promise<CycleData> {
    return host.mutate((data) => {
      const seats = seatsOf(data);
      if (!seats) return null;
      const { [playerId]: _old, ...given } = seats.given;
      return { ...data, seats: { ...seats, given: access ? { ...given, [playerId]: access } : given } };
    });
  }

  /** One player: `seated` is whether they should have the access. */
  private async settle(host: SeatsHost, playerId: string, access: Access | undefined, seated: boolean): Promise<void> {
    const { channel } = host;
    const now = host.now();
    const note = (state: Access['state'], at = now): Promise<CycleData> => this.note(host, playerId, { state, at });
    const there = channel.permissionOverwrites.cache.has(playerId);
    const recent = access !== undefined && now - access.at <= CACHE_LAG_MS;
    switch (access?.state) {
      case 'taken':
      case 'theirs':
        return;
      case 'removed':
        if (!recent && !seated) return void (await this.note(host, playerId, null));
        // Not in the cache yet that it is gone.
        if (!seated || (recent && there)) return;
        break;
      case 'given':
        if (!there) {
          if (!recent) await note('taken');
          return;
        }
        break;
      case 'ending':
        if (!there) {
          await note('removed');
          return;
        }
        break;
      case 'pending':
        if (!there && !seated) return void (await this.note(host, playerId, null));
        break;
      default:
        if (!seated) return;
    }
    if (access && access.state !== 'removed' && there) {
      if (!looksOurs(channel, playerId)) return void (await note('theirs'));
      if (seated) return access.state === 'given' ? undefined : void (await note('given', access.at));
      if (await touchedByOthers(host, playerId, access.at, GIVEN)) return void (await note('theirs'));
      // Remembered first: a crash in between must not look as if somebody else had deleted it.
      if (access.state !== 'ending') await note('ending', access.at);
      await channel.permissionOverwrites.delete(playerId, 'No seat in the council any more');
      await note('removed');
      return;
    }

    const member = await lookUpMember(channel.guild, playerId);
    if (member === 'gone') return void (await this.leave(host, [playerId]));
    if (member === 'unknown') return;
    // In the council already, or kept out of it by an administrator: not the bot's to give or take.
    if (isCouncilMember(channel, member) || there) return void (await note('theirs'));
    if (keptOutByRole(channel, member)) return void this.keptOut.add(playerId);
    if (access && (await touchedByOthers(host, playerId, access.at, DELETED))) return void (await note('taken'));
    // First remembered, then written: a crash in between must not leave access nobody takes back.
    await note('pending');
    await channel.permissionOverwrites.edit(
      playerId,
      { ViewChannel: true },
      { type: OverwriteType.Member, reason: 'Elected into the council' },
    );
    await note('given');
  }
}
