/**
 * /tournament_council: administrators give and take the access to the council channel by hand, and look up who is in the
 * council and why. Only administrators, checked here again at the moment of the decision: a council member can neither
 * use it nor undo what an administrator decided with it. The records are access_record.ts.
 */
import { randomUUID } from 'crypto';
import { GuildMember, OverwriteType, PermissionFlagsBits, RESTJSONErrorCodes, TextChannel } from 'discord.js';
import { inlineName } from '../format';
import type { Panel } from './council';
import type { CycleData } from './cycle_data';
import {
  accessActionsOf,
  accessNow,
  accessTodoOf,
  changedSince,
  describeAccess,
  standingAccess,
  View,
  withAccess,
  withoutAccess,
  withoutTodo,
} from './access_record';
import { holdersOf, seatsOf } from './seat_record';
import type { ButtonAction, ButtonContext } from './service';
import { undoRow } from './weekly_render';

const VIEW = PermissionFlagsBits.ViewChannel;
/** discord.js' cache learns of a change by an event, a moment after the call. */
const CACHE_LAG_MS = 60 * 1000;

export interface AccessHost {
  channel(): TextChannel | null;
  botId(): string | undefined;
  now(): number;
  read(): Promise<CycleData>;
  /** Changes the data of the gamemode. Under the lock only. */
  mutate(change: (data: CycleData) => CycleData | null): Promise<CycleData>;
  locked<T>(work: () => Promise<T>): Promise<T>;
  isAdmin(interaction: ButtonContext['interaction']): boolean;
  tournamentName(id: string): Promise<string | null>;
  lookUpMember(playerId: string): Promise<GuildMember | 'gone' | 'unknown'>;
  /** Something was decided: its post, and the access to the match channels, are due. */
  decided(): void;
}

export const ACCESS_TEXT = {
  adminOnly: 'Only administrators can add and remove council members, or undo that.',
  noChannel: 'The council channel is missing. The bot creates it again within a minute; then try again.',
  gone: 'They are not a member of this server.',
  unknown: 'Discord does not say who that is right now. Nothing was changed; please try again.',
  bot: 'A bot cannot be in the council.',
  isAdmin: (id: string): string =>
    `<@${id}> is an administrator of this server, and administrators are always in the council. Nothing was changed.`,
  later: ' Discord did not take the change of the channel yet: the bot tries again with every tick.',
};

const viewOf = (channel: TextChannel, playerId: string): View => {
  const own = channel.permissionOverwrites.cache.get(playerId);
  return own?.allow.has(VIEW) ? 'allow' : own?.deny.has(VIEW) ? 'deny' : null;
};

export class AccessDesk {
  /** What was written a moment ago: the cache may not know it yet. */
  private readonly written = new Map<string, { view: View; at: number }>();

  constructor(private readonly host: AccessHost) {}

  actions(): Record<string, ButtonAction> {
    return { au: { whenOver: true, run: (context) => this.undo(context) } };
  }

  private view(channel: TextChannel, playerId: string): View {
    const written = this.written.get(playerId);
    if (written && this.host.now() - written.at <= CACHE_LAG_MS) return written.view;
    return viewOf(channel, playerId);
  }

  private rolesWith(channel: TextChannel, member: GuildMember, which: 'allow' | 'deny'): string[] {
    const everyone = channel.guild.roles.everyone.id;
    return [...member.roles.cache.keys()].filter(
      (id) => id !== everyone && channel.permissionOverwrites.cache.get(id)?.[which].has(VIEW) === true,
    );
  }

  /** The caller has checked that an administrator asks. */
  async change(type: 'add' | 'remove', by: string, playerId: string): Promise<string> {
    if (playerId === this.host.botId()) return ACCESS_TEXT.bot;
    return this.host.locked(async () => {
      const channel = this.host.channel();
      if (!channel) return ACCESS_TEXT.noChannel;
      const member = await this.host.lookUpMember(playerId);
      if (member === 'unknown') return ACCESS_TEXT.unknown;
      // Who left can still be removed: their access would be there again when they come back.
      if (member === 'gone' && type === 'add') return ACCESS_TEXT.gone;
      if (member !== 'gone') {
        if (member.user.bot) return ACCESS_TEXT.bot;
        if (member.permissions.has(PermissionFlagsBits.Administrator)) return ACCESS_TEXT.isAdmin(playerId);
      }

      const view = this.view(channel, playerId);
      const letIn = member === 'gone' ? [] : this.rolesWith(channel, member, 'allow');
      const keptOut = member === 'gone' ? [] : this.rolesWith(channel, member, 'deny');
      const data = await this.host.read();
      const { state } = accessNow(data, playerId, view);
      const isIn = view === 'allow' || (view === null && letIn.length > 0);
      if (type === 'add' && isIn && state !== 'bot') {
        return view === 'allow'
          ? `<@${playerId}> is in the council already, by an administrator. No election changes that.`
          : `<@${playerId}> is in the council already, through the role <@&${letIn[0]}>.`;
      }
      const waits = holdersOf(data).includes(playerId) && (state === undefined || state === 'bot');
      if (type === 'remove' && !isIn && !waits) return `<@${playerId}> is not in the council.`;

      const at = this.host.now();
      await this.host.mutate((current) =>
        withAccess(current, { type, playerId, by, at, on: randomUUID() }, { view, byRole: letIn.length > 0 }),
      );
      const done = await this.carryOut(channel);
      this.host.decided();
      const notes: string[] = [];
      if (type === 'add') {
        notes.push('No election takes that away; an administrator can, with this command.');
        if (state === 'bot') notes.push('They had a seat by the election; now the access stays without it, too.');
        if (keptOut.length > 0)
          notes.push(`Their role <@&${keptOut[0]}> is kept out of the channel: this counts more.`);
      } else {
        notes.push('Neither the bot nor the council gives it back, until they are elected in a later election.');
        if (letIn.length > 0) {
          notes.push(
            `The role <@&${letIn[0]}> would let them in: they are kept out on their own, also after an election.`,
          );
        }
      }
      return (
        `✅ <@${playerId}> ${type === 'add' ? 'is in the council now' : 'is not in the council any more'}. ` +
        `${notes.join(' ')}${done ? '' : ACCESS_TEXT.later}`
      );
    });
  }

  private async undo({ interaction, arg }: ButtonContext): Promise<string> {
    return this.host.locked(async () => {
      if (!this.host.isAdmin(interaction)) return ACCESS_TEXT.adminOnly;
      const channel = this.host.channel();
      if (!channel) return ACCESS_TEXT.noChannel;
      const data = await this.host.read();
      const target = accessActionsOf(data).find((action) => action.id === arg && !action.undoneBy);
      if (!target) return 'That was undone already, or there is nothing to undo here.';
      const { playerId } = target;
      const member = await this.host.lookUpMember(playerId);
      if (member === 'unknown') return ACCESS_TEXT.unknown;
      const byRole = member !== 'gone' && this.rolesWith(channel, member, 'allow').length > 0;
      const now = { view: this.view(channel, playerId), byRole };
      const input = { by: interaction.user.id, at: this.host.now() };
      await this.host.mutate((current) => withoutAccess(current, arg, input, () => now));
      const done = await this.carryOut(channel);
      this.host.decided();
      if (changedSince(data, playerId, now.view)) {
        return `✅ Undone. The access of <@${playerId}> was changed since, by hand or by an election: that stays as it is.`;
      }
      return `✅ Undone. What was decided about <@${playerId}> before counts again.${done ? '' : ACCESS_TEXT.later}`;
    });
  }

  /** /tournament_undo with the id of such a decision: the button that takes it back. */
  async undoPanel(id: string, isAdmin: boolean): Promise<Panel> {
    if (!isAdmin) return ACCESS_TEXT.adminOnly;
    const actions = accessActionsOf(await this.host.read());
    const action = actions.find((candidate) => candidate.id === id);
    if (!action) return `There is no decision \`${inlineName(id, 20)}\` that could be undone.`;
    if (action.undoneBy) return 'That was undone already.';
    return {
      content: `Undo \`${id}\`: <@${action.by}> ${describeAccess(action, actions)}.`,
      components: [undoRow(action.on, 'au', id)],
    };
  }

  /**
   * Writes to the channel what was decided and is not there yet. Under the lock; every tick does it again for what
   * Discord did not take, and after a restart. Never throws; whether all is done.
   */
  async carryOut(channel = this.host.channel()): Promise<boolean> {
    if (!channel) return false;
    let complete = true;
    for (const [playerId, { view, at }] of Object.entries(accessTodoOf(await this.host.read()))) {
      try {
        const own = channel.permissionOverwrites.cache.get(playerId);
        const others = own !== undefined && ((own.allow.bitfield | own.deny.bitfield) & ~VIEW) !== 0n;
        if (view !== null || others) {
          await channel.permissionOverwrites.edit(
            playerId,
            { ViewChannel: view === null ? null : view === 'allow' },
            { type: OverwriteType.Member, reason: 'Decided by an administrator (/tournament_council)' },
          );
        } else if (own || this.written.has(playerId)) {
          await channel.permissionOverwrites
            .delete(playerId, 'Decided by an administrator (/tournament_council)')
            .catch((error) => {
              // Gone already.
              if ((error as { code?: unknown }).code !== RESTJSONErrorCodes.UnknownPermissionOverwrite) throw error;
            });
        }
        this.written.set(playerId, { view, at: this.host.now() });
        await this.host.mutate((data) => withoutTodo(data, playerId, at));
      } catch (error) {
        console.error(`Could not change the council access of ${playerId}, it is tried again:`, error);
        complete = false;
      }
    }
    return complete;
  }

  /** Who is in the council, and why. */
  async list(): Promise<string> {
    const channel = this.host.channel();
    if (!channel) return ACCESS_TEXT.noChannel;
    const data = await this.host.read();
    const seats = seatsOf(data);
    const holders = holdersOf(data);
    const election = seats ? await this.host.tournamentName(seats.tournamentId).catch(() => null) : null;
    const elected = `elected${election ? ` in **${inlineName(election, 60)}**` : ''}`;
    const { guild } = channel;
    const members: string[] = [];
    const roles: string[] = [];
    const out: string[] = [];
    for (const { id, type, allow, deny } of channel.permissionOverwrites.cache.values()) {
      if (id === guild.roles.everyone.id || id === this.host.botId()) continue;
      if (type === OverwriteType.Role) {
        if (allow.has(VIEW)) roles.push(`• everybody with the role <@&${id}>`);
        continue;
      }
      const standing = standingAccess(accessActionsOf(data), id);
      if (deny.has(VIEW)) out.push(`• <@${id}>${standing?.type === 'remove' ? `, by <@${standing.by}>` : ''}`);
      if (!allow.has(VIEW)) continue;
      const { state } = accessNow(data, id, 'allow');
      const seated = holders.includes(id);
      const byHand =
        standing?.type === 'add'
          ? `added by <@${standing.by}> on <t:${Math.floor(standing.at / 1000)}:d>`
          : 'given access in Discord by an administrator';
      const why = state === 'bot' ? [elected] : [...(seated ? [elected] : []), byHand];
      members.push(`• <@${id}>: ${why.join('; ')}`);
    }
    const admins = [
      ...(guild.ownerId ? [`<@${guild.ownerId}>`] : []),
      ...[...guild.roles.cache.values()]
        .filter((role) => role.permissions.has(PermissionFlagsBits.Administrator))
        .map((role) => `<@&${role.id}>`),
    ];
    const lines = [
      '**The council**',
      ...(members.length > 0 ? members : ['• Nobody was elected or added.']),
      ...roles,
      `• always: every administrator of the server${admins.length > 0 ? ` (${admins.slice(0, 10).join(', ')}${admins.length > 10 ? ` +${admins.length - 10} more` : ''})` : ''}`,
      ...(out.length > 0 ? ['**Kept out by an administrator**', ...out] : []),
    ];
    let length = 0;
    const shown = lines.filter((line) => (length += line.length + 1) <= 1800);
    const left = lines.length - shown.length;
    return shown.join('\n') + (left > 0 ? `\n…and ${left} more, see the permissions of <#${channel.id}>.` : '');
  }
}
