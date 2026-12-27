/** What the time poll of the weekly tournament looks like. Pure. */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, StringSelectMenuBuilder } from 'discord.js';
import { inlineName } from '../format';
import { formatDateTime } from '../image/time_labels';
import type { Poll } from './cycle_data';
import { ELIGIBILITY_TEXT } from './eligibility';
import { buttonId } from './ids';
import type { StatusPayload } from './render';
import { AUTO_LARGE, AUTO_SMALL } from './team_size';
import { discordTime, discordTimeWithRelative } from './time';
import { countVoters, votersOf } from './weekly';
import { plural, safeCut } from '../../utils/text';

export const playersNeeded = (poll: Pick<Poll, 'minTeams' | 'teamSize'>): number => poll.minTeams * poll.teamSize;

/** One line per time: at most 25 of them, some 60 characters each. */
function slotLines(poll: Poll): string {
  const counts = poll.slots.map((_, slot) => votersOf(poll, slot).length);
  const most = Math.max(...counts);
  return poll.slots
    .map((at, slot) => {
      const leads = counts[slot] === most && most > 0;
      return `${leads ? '**' : ''}${discordTime(at, 'F')}: ${plural(counts[slot], 'player')}${leads ? '**' : ''}`;
    })
    .join('\n');
}

/** `minMatches`: the rated queue matches a voter has to have, see eligibility.ts. */
export function renderPoll(poll: Poll, mode: string, now: number, minMatches: number): StatusPayload {
  const open = poll.state === 'open' && now < poll.closesAt;
  const needed = playersNeeded(poll);
  const size =
    poll.teamSizeMode === 'auto'
      ? `teams of ${AUTO_SMALL}, or of ${AUTO_LARGE} if there are enough players`
      : poll.teamSize === 1
        ? '1v1'
        : `teams of ${poll.teamSize}`;
  const lines: string[] = [];
  if (open) {
    lines.push(
      `Pick **every** time you could play (${size}). You can change your picks until the poll closes ` +
        `${discordTimeWithRelative(poll.closesAt)}.`,
      `The time with the most players wins if at least **${plural(needed, 'player')}** picked it.`,
      ...(minMatches > 0 ? [`Only votes of ${ELIGIBILITY_TEXT.rule(minMatches)} here count.`] : []),
    );
  } else if (poll.state === 'open') {
    lines.push(
      poll.waitingFor
        ? '⏳ The poll is closed. Another tournament is still on; the time is decided when that one is over.'
        : `⏳ The poll is closed. The time is decided ${discordTime(Math.max(poll.decidesAt, poll.closesAt), 'R')}.`,
    );
  } else if (poll.outcome && 'startAt' in poll.outcome) {
    lines.push(
      `✅ **${inlineName(poll.outcome.name, 100)}** starts ${discordTimeWithRelative(poll.outcome.startAt)} ` +
        `(${plural(poll.outcome.voters, 'vote')}).`,
    );
  } else if (poll.state === 'skipped') {
    lines.push(`❌ ${skipReason(poll)} There is no weekly tournament this time.`);
  } else {
    lines.push('The weekly tournament is switched off. This poll is void.');
  }

  const embed = new EmbedBuilder()
    .setTitle(`🗳️ ${mode} Weekly: when do you play?`.slice(0, 256))
    .setDescription(safeCut(`${lines.join('\n')}\n\n${slotLines(poll)}`, 4096))
    .setColor(open ? 0x00ae86 : 0x95a5a6);
  if (open)
    embed.setFooter({ text: `${plural(countVoters(poll), 'player')} voted. Your picks are only shown to you.` });
  if (!open) return { embeds: [embed], components: [] };

  const menu = new StringSelectMenuBuilder()
    .setCustomId(buttonId(poll.id, 'pv'))
    .setPlaceholder('Pick all times you could play')
    .setMinValues(0)
    .setMaxValues(poll.slots.length)
    .addOptions(poll.slots.map((at, slot) => ({ label: formatDateTime(at, poll.timezone, now), value: String(slot) })));
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(buttonId(poll.id, 'pm')).setLabel('My picks').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(buttonId(poll.id, 'px'))
          .setLabel('Clear my picks')
          .setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

const skipReason = (poll: Poll): string => {
  const outcome = poll.outcome && 'best' in poll.outcome ? poll.outcome : { best: 0, late: false };
  if (outcome.late) return 'By the time the poll could be decided, none of its times was left.';
  return `Too few players: ${playersNeeded(poll)} are needed at one time, the best had ${outcome.best}.`;
};

export const skippedPost = (poll: Poll, mode: string): string =>
  `❌ **No ${inlineName(mode, 60)} weekly this week.** ${skipReason(poll)} The next poll opens right away.`;

export const waitingPost = (mode: string, other: string): string =>
  `⏳ The ${inlineName(mode, 60)} weekly poll is closed, but **${inlineName(other, 100)}** is still on. The votes are ` +
  'kept, and the time is decided when that tournament is over.';

export const votedDm = (name: string, startAt: number, channelId: string): string =>
  `🗳️ The time you picked won: **${inlineName(name, 100)}** starts ${discordTimeWithRelative(startAt)}, and you are ` +
  `signed up. Check-in opens shortly before the start. If you cannot play, press **Withdraw** in <#${channelId}>.`;

/** The poll in the council channel: how it stands. Closing it early is for administrators, see closePanel. */
export function renderPollConsole(
  poll: Poll,
  mode: string,
  now: number,
  minMatches: number,
  /** The rule for what opens from now on. */
  next = minMatches,
): StatusPayload {
  const open = poll.state === 'open' && now < poll.closesAt;
  const embed = new EmbedBuilder()
    .setTitle(`🗳️ ${mode} Weekly: time poll`.slice(0, 256))
    .setDescription(
      open
        ? `Open until ${discordTimeWithRelative(poll.closesAt)}. ${plural(countVoters(poll), 'player')} voted, ` +
            `${playersNeeded(poll)} are needed at one time. An administrator can close it early with ` +
            `\`/tournament_close_poll\`.\nWho may vote and contribute: **${ELIGIBILITY_TEXT.rule(minMatches)}**.` +
            (next === minMatches ? '' : ` In what opens from now on: **${ELIGIBILITY_TEXT.rule(next)}**.`)
        : poll.state === 'open'
          ? `Closed. The time is decided ${discordTimeWithRelative(poll.decidesAt)}` +
            `${poll.waitingFor ? ', or when the current tournament is over' : ''}.`
          : 'Over.',
    )
    .setColor(open ? 0x00ae86 : 0x95a5a6);
  // Here too, not only under the post that says so: that one may have been refused, or deleted.
  const closed = poll.state === 'open' ? poll.actions.find((action) => !action.undoneBy) : undefined;
  if (!open) return { embeds: [embed], components: closed ? [undoRow(poll.id, 'pu', closed.id)] : [] };
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(buttonId(poll.id, 'qs'))
          .setLabel('Who may vote')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(buttonId(poll.id, 'c_log')).setLabel('Log').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

/** /tournament_close_poll: what it does, to be confirmed by the administrator who asked. */
export const closePanel = (poll: Poll, decidesAt: number) => ({
  content: [
    '**Confirm:** Close the weekly time poll now',
    `• ${plural(countVoters(poll), 'player')} voted. Nobody can vote or change their picks any more; it would have closed ` +
      `${discordTimeWithRelative(poll.closesAt)}.`,
    `• The time is decided ${discordTimeWithRelative(decidesAt)}. With too few votes the poll opens again until its ` +
      'regular end.',
    '↩️ Until then it can be undone in the council channel.',
  ].join('\n'),
  components: [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buttonId(poll.id, 'pc'))
        .setLabel('Close the poll now')
        .setStyle(ButtonStyle.Danger),
    ),
  ],
});

export const undoRow = (id: string, action: string, arg: string): ActionRowBuilder<ButtonBuilder> =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buttonId(id, action, arg))
      .setLabel('Undo')
      .setStyle(ButtonStyle.Secondary),
  );

export const POLL_TEXT = {
  over: 'This poll is over. Look for the current one in the weekly channel.',
  closed: 'This poll is closed: votes cannot be changed any more.',
  notMember: 'Only members of this server can vote.',
  malformed: 'That is not one of the times of this poll.',
  adminOnly: 'Only an administrator of the server can close the poll early. Nothing was changed.',
  notStored: '⚠️ Your vote may not have been saved (the storage failed). Please try again in a moment.',
  picks(poll: Poll, playerId: string): string {
    const picks = Object.prototype.hasOwnProperty.call(poll.votes, playerId) ? poll.votes[playerId] : {};
    const times = Object.keys(picks)
      .map(Number)
      .sort((a, b) => a - b)
      .map((slot) => discordTime(poll.slots[slot], 'F'));
    return times.length === 0
      ? 'You have not picked a time.'
      : `Your picks:\n${times.join('\n')}\nYou can change them until ${discordTime(poll.closesAt, 'f')}.`;
  },
};
