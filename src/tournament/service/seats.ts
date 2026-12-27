/**
 * The access of the elected council members: an overwrite each on the council channel. The bot only ever takes back
 * what it gave itself, so it remembers whom it gave access (in the data of the gamemode: a seat lasts until the next
 * election, which is another tournament). Whoever has access by an administrator's hand, or by a role, is left alone
 * and not remembered. An overwrite of the bot's that somebody changed counts as an administrator's from then on; one
 * that somebody deleted is not put back for this election.
 */
import { OverwriteType, PermissionFlagsBits, TextChannel } from 'discord.js';
import { isCouncilMember, lookUpMember } from './channels';
import type { CycleData } from './cycle_data';

/** pending: about to be written (or the bot died doing it). given: written. taken: somebody else removed it. */
interface Seat {
  state: 'pending' | 'given' | 'taken';
  at: number;
}
export interface Seats {
  /** The tournament whose election this is. */
  tournamentId: string;
  /** Overwrites are on this channel; a new council channel starts without them. */
  channelId: string;
  given: Record<string, Seat>;
}

const ACCESS = PermissionFlagsBits.ViewChannel;
/** discord.js' cache learns of a new overwrite by an event, a moment after the call. */
const CACHE_LAG_MS = 60 * 1000;

const seatsOf = (data: CycleData): Seats | null => {
  const seats = data.seats as Seats | undefined;
  return seats && typeof seats === 'object' && seats.given && typeof seats.given === 'object' ? seats : null;
};

export interface SeatsHost {
  channel: TextChannel;
  now(): number;
  mutate(change: (data: CycleData) => CycleData | null): Promise<CycleData>;
}

/** Gives the holders access and takes it from those the bot gave it for an earlier election. Safe to repeat. */
export async function syncSeats(host: SeatsHost, tournamentId: string, holders: readonly string[]): Promise<void> {
  const { channel } = host;
  const overwrites = channel.permissionOverwrites;
  const set = (playerId: string, seat: Seat | null): Promise<CycleData> =>
    host.mutate((data) => {
      const seats = seatsOf(data);
      if (!seats) return null;
      const { [playerId]: _seat, ...given } = seats.given;
      return { ...data, seats: { ...seats, given: seat ? { ...given, [playerId]: seat } : given } };
    });

  const data = await host.mutate((current) => {
    const seats = seatsOf(current);
    if (seats?.tournamentId === tournamentId && seats.channelId === channel.id) return null;
    // A new election forgives what was taken away for the last one. On a new channel nothing is given yet.
    const kept = Object.entries(seats?.channelId === channel.id ? seats.given : {});
    const given = Object.fromEntries(kept.filter(([, seat]) => seat.state !== 'taken'));
    return { ...current, seats: { tournamentId, channelId: channel.id, given } satisfies Seats };
  });
  const given = seatsOf(data)?.given ?? {};
  const isOurs = (playerId: string): boolean => {
    const overwrite = overwrites.cache.get(playerId);
    return overwrite !== undefined && overwrite.allow.bitfield === ACCESS && overwrite.deny.bitfield === 0n;
  };

  for (const [playerId, seat] of Object.entries(given)) {
    if (holders.includes(playerId)) continue;
    if (seat.state !== 'taken' && isOurs(playerId)) {
      await overwrites.delete(playerId, 'No seat in the council any more');
    }
    await set(playerId, null);
  }
  for (const playerId of holders) {
    const seat = Object.prototype.hasOwnProperty.call(given, playerId) ? given[playerId] : undefined;
    const now = host.now();
    if (seat?.state === 'taken') continue;
    if (seat?.state === 'given') {
      if (!overwrites.cache.has(playerId) && now - seat.at > CACHE_LAG_MS)
        await set(playerId, { ...seat, state: 'taken' });
      continue;
    }
    if (!seat) {
      const member = await lookUpMember(channel.guild, playerId);
      if (member === 'gone' || member === 'unknown') continue;
      // In the council already, or kept out of it by an administrator: not the bot's to give or take.
      if (isCouncilMember(channel, member) || overwrites.cache.has(playerId)) continue;
      // First remembered, then written: a crash in between must not leave access nobody takes back.
      await set(playerId, { state: 'pending', at: now });
    }
    await overwrites.edit(
      playerId,
      { ViewChannel: true },
      { type: OverwriteType.Member, reason: 'Elected into the council' },
    );
    await set(playerId, { state: 'given', at: now });
  }
}
