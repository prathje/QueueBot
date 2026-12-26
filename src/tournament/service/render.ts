/**
 * What the tournament layer says in Discord: the status message of a tournament, the announcements, the answers
 * to clicks and the DMs. Pure: everything is a function of the stored tournament and a time.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { formatDuration, formatLayoutPreview, inlineName } from '../format';
import { planLayout } from '../planning';
import { resolveSettings } from '../settings';
import type { TournamentRecord } from '../storage/types';
import type { SettingsLevels, TournamentSettings } from '../types';
import { CapacityRules, Enrolment, MAX_SIGN_UPS, RosterView, viewRoster } from './enrolment';
import type { ServiceMeta, ServicePhase } from './meta';
import { discordTime, discordTimeWithRelative } from './time';

/** `t:<tournamentId>:<action>[:<arg>]`, the custom id of every tournament button. */
export const BUTTON_PREFIX = 't';
export const buttonId = (tournamentId: string, action: string, arg?: string): string =>
  [BUTTON_PREFIX, tournamentId, action, ...(arg === undefined ? [] : [arg])].join(':');

/** Discord: at most 1024 characters per embed field. The lists stay well below, the rest is "+N more". */
const LIST_BUDGET = 900;

export const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;
const mention = (playerId: string): string => `<@${playerId}>`;

export function settingsLevelsOf(record: TournamentRecord): SettingsLevels {
  return { gamemode: record.config.gamemodeSettings, tournament: record.config.settings };
}

export function settingsOf(record: TournamentRecord): TournamentSettings {
  return resolveSettings(settingsLevelsOf(record));
}

export function capacityRulesOf(record: TournamentRecord): CapacityRules {
  const settings = settingsOf(record);
  return {
    teamSize: settings.teamSize,
    minTeams: settings.minTeams,
    ...(settings.maxTeams !== undefined ? { maxTeams: settings.maxTeams } : {}),
  };
}

export function rosterOf(record: TournamentRecord, meta: ServiceMeta): RosterView {
  return viewRoster(meta, capacityRulesOf(record));
}

/**
 * The layout the core would choose for the teams that are in now, as one line. While there are too few teams for
 * any layout, the line says so and shows what the smallest tournament would look like.
 */
export function layoutPreviewOf(record: TournamentRecord, teamCount: number): string {
  const levels = settingsLevelsOf(record);
  const layout = planLayout(teamCount, levels);
  if (layout.chosen) return formatLayoutPreview(layout, teamCount);
  const { minTeams } = resolveSettings(levels);
  const smallest = planLayout(minTeams, levels);
  return (
    `${plural(teamCount, 'team')} -> no layout yet, at least ${minTeams} teams are needed` +
    (smallest.chosen ? `\nWith ${formatLayoutPreview(smallest, minTeams).replace(' -> ', ': ')}` : '')
  );
}

/** Lines joined up to the budget; what does not fit is counted in a last line. */
function clipLines(lines: string[], unit: string, budget: number = LIST_BUDGET): string {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > budget) break;
    kept.push(line);
    used += line.length + 1;
  }
  const left = lines.length - kept.length;
  if (left > 0) kept.push(`… +${left} more ${unit}${left === 1 ? '' : 's'}`);
  return kept.join('\n');
}

/** The enrolled players in groups of one team's worth, in sign-up order (the teams are drafted at the start). */
function enrolledLines(enrolled: Enrolment[], teamSize: number): string[] {
  const lines: string[] = [];
  for (let index = 0; index < enrolled.length; index += teamSize) {
    const group = enrolled.slice(index, index + teamSize);
    lines.push(`\`${String(lines.length + 1).padStart(2)}\` ${group.map((e) => mention(e.playerId)).join(' ')}`);
  }
  return lines;
}

const PHASE_TEXT: Record<ServicePhase, string> = {
  registration: '🟢 Registration is open',
  checkin: '🟡 Check-in is open',
  running: '▶️ Running',
  completed: '🏁 Completed',
  cancelled: '🚫 Cancelled',
};

/** What is missing, in one or two lines. */
export function missingText(view: RosterView, settings: TournamentSettings): string {
  const { capacity } = view;
  const lines: string[] = [];
  if (!capacity.canStart) {
    lines.push(
      `⚠️ **${plural(capacity.playersToMinimum, 'more player')} needed to run** ` +
        `(at least ${plural(settings.minTeams, 'team')} of ${settings.teamSize}).`,
    );
  } else {
    lines.push(`✅ Enough players to run (${plural(capacity.teamCount, 'team')}).`);
  }
  if (capacity.playersToNextTeam === null) {
    lines.push(`All ${plural(settings.maxTeams ?? capacity.teamCount, 'team')} are full; new sign-ups wait.`);
  } else {
    const next = capacity.playersToNextTeam;
    lines.push(`${plural(next, 'more player')} ${next === 1 ? 'unlocks' : 'unlock'} another team.`);
  }
  return lines.join('\n');
}

function formatText(settings: TournamentSettings, finalSettings: TournamentSettings): string {
  const size = settings.teamSize === 1 ? '1v1' : `Teams of ${settings.teamSize}`;
  const bestOf =
    finalSettings.bestOf === settings.bestOf
      ? `best of ${settings.bestOf}`
      : `best of ${settings.bestOf}, final best of ${finalSettings.bestOf}`;
  return (
    `${size} · ${settings.mapTimeLimitMinutes}-minute maps · ${bestOf} · ` +
    `at most ${formatDuration(settings.maxDurationMinutes)}`
  );
}

const COLORS: Record<ServicePhase, number> = {
  registration: 0x00ae86,
  checkin: 0xf1c40f,
  running: 0x3498db,
  completed: 0x95a5a6,
  cancelled: 0xff6b6b,
};

export interface StatusPayload {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

/** Whether players can still sign up and withdraw: from creation until the start time. */
export function signUpOpen(meta: ServiceMeta, now: number): boolean {
  return (meta.phase === 'registration' || meta.phase === 'checkin') && now < meta.startAt;
}

/** The status message of a tournament: one embed and, while players can act, one row of buttons. */
export function renderStatus(record: TournamentRecord, meta: ServiceMeta, now: number): StatusPayload {
  const settings = settingsOf(record);
  const finalSettings = resolveSettings(settingsLevelsOf(record), { stage: 'final' });
  const view = rosterOf(record, meta);
  const { capacity } = view;

  const description = [
    settings.rated ? '**Rated**' : '**Unrated** (a test: results do not count for the ratings)',
    `**Start:** ${discordTimeWithRelative(meta.startAt)}`,
    meta.phase === 'registration' ? `**Check-in opens:** ${discordTimeWithRelative(meta.checkinOpensAt)}` : null,
    `**Phase:** ${PHASE_TEXT[meta.phase]}`,
    meta.phase === 'cancelled' && meta.cancellation ? `**Reason:** ${inlineName(meta.cancellation.reason, 300)}` : null,
  ].filter((line): line is string => line !== null);

  const embed = new EmbedBuilder()
    .setTitle(`🏆 ${record.name}`.slice(0, 256))
    .setDescription(description.join('\n'))
    .setColor(COLORS[meta.phase])
    .addFields({ name: 'Format', value: formatText(settings, finalSettings) });

  const live = meta.phase === 'registration' || meta.phase === 'checkin';
  if (live || meta.phase === 'cancelled') {
    embed.addFields(
      {
        name: `Enrolled (${plural(capacity.playerCount, 'player')}, ${plural(capacity.teamCount, 'team')})`,
        value: clipLines(enrolledLines(view.enrolled, settings.teamSize), 'team') || '*Nobody yet.*',
      },
      {
        name: `Waitlist (${view.waitlist.length})`,
        value:
          clipLines(
            view.waitlist.map(
              (enrolment, index) => `\`${String(index + 1).padStart(2)}\` ${mention(enrolment.playerId)}`,
            ),
            'player',
          ) || '*Empty.*',
      },
    );
  }
  if (live) {
    embed.addFields(
      { name: 'To run', value: missingText(view, settings) },
      { name: 'Layout', value: layoutPreviewOf(record, capacity.teamCount) },
    );
    embed.setFooter({
      text:
        meta.phase === 'checkin'
          ? 'Late sign-ups go to the end of the list. You can withdraw until the start.'
          : 'Sign up alone; the teams are drafted at the start. You can withdraw until the start.',
    });
  }

  if (!live) return { embeds: [embed], components: [] };
  const closed = !signUpOpen(meta, now);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buttonId(record.id, 'enrol'))
      .setLabel('Enrol')
      .setStyle(ButtonStyle.Success)
      .setDisabled(closed),
    new ButtonBuilder()
      .setCustomId(buttonId(record.id, 'withdraw'))
      .setLabel('Withdraw')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(closed),
    new ButtonBuilder()
      .setCustomId(buttonId(record.id, 'refresh'))
      .setLabel('🔄 Refresh')
      .setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [embed], components: [row] };
}

// --- announcements -----------------------------------------------------------------------------------------------

const channelLink = (channelId: string): string => `<#${channelId}>`;

/** The first post in the LFG channel; `roleId` is pinged when given. */
export function createdAnnouncement(record: TournamentRecord, meta: ServiceMeta, roleId: string | null): string {
  const settings = settingsOf(record);
  return (
    `${roleId ? `<@&${roleId}> ` : ''}🏆 **${inlineName(record.name, 100)}** is open for sign-up` +
    `${settings.rated ? '' : ' (unrated test)'}: ${settings.teamSize === 1 ? '1v1' : `teams of ${settings.teamSize}`}, ` +
    `start ${discordTimeWithRelative(meta.startAt)}. Enrol in ${channelLink(meta.channels.weeklyChannelId)}.`
  );
}

export function checkinAnnouncement(record: TournamentRecord, meta: ServiceMeta, where: 'weekly' | 'lfg'): string {
  const view = rosterOf(record, meta);
  const settings = settingsOf(record);
  const lines = [
    `🟡 **Check-in is open for ${inlineName(record.name, 100)}.** It starts ${discordTime(meta.startAt, 'R')} ` +
      `(${discordTime(meta.startAt, 't')}).`,
  ];
  if (!view.capacity.canStart) {
    lines.push(
      `⚠️ Only ${plural(view.capacity.teamCount, 'team')} so far: ` +
        `**${plural(view.capacity.playersToMinimum, 'more player')} needed**, or it cannot run ` +
        `(at least ${plural(settings.minTeams, 'team')} of ${settings.teamSize}).`,
    );
  }
  lines.push(
    where === 'lfg'
      ? `You can still sign up in ${channelLink(meta.channels.weeklyChannelId)}; late sign-ups go to the end of the list.`
      : 'You can still sign up above; late sign-ups go to the end of the list.',
  );
  return lines.join('\n');
}

export function cancelledAnnouncement(record: TournamentRecord, meta: ServiceMeta): string {
  const reason = meta.cancellation?.reason;
  return `🚫 **${inlineName(record.name, 100)} has been cancelled.**${reason ? ` Reason: ${inlineName(reason, 300)}` : ''}`;
}

// --- answers and DMs ---------------------------------------------------------------------------------------------

export function waitlistText(position: number | null, view: RosterView): string {
  const next = view.capacity.playersToNextTeam;
  const place = position === null ? '' : ` at position ${position}`;
  if (next === null) return `on the waitlist${place}: all teams are full, you move up when somebody withdraws`;
  return `on the waitlist${place}: ${plural(next, 'more player')} complete${next === 1 ? 's' : ''} the next team`;
}

export const TEXT = {
  notMember: 'You have to be a member of this server to take part in a tournament.',
  malformed: 'This button does not belong to a tournament the bot knows.',
  unknownTournament: 'This tournament does not exist (any more).',
  unknownAction: 'The bot does not know this button. It may be from an older version of this message.',
  notStored:
    '⚠️ That could not be saved, so nothing has changed. Please try again in a moment; if it keeps failing, tell an administrator.',
  failed: '⚠️ Something went wrong. Please try again in a moment.',
  refreshed: 'The message is up to date.',
  barred: 'You were removed from this tournament by the council and cannot sign up again. Ask the council.',
  tooManySignUps: `You have signed up for this tournament ${MAX_SIGN_UPS} times already; that is the limit. Ask the council if you still want to play.`,
  notSignedUp: 'You are not signed up for this tournament.',
  councilOnly: 'Only the tournament council and administrators can do that.',
  over: (name: string, status: string): string =>
    `**${inlineName(name, 100)}** is over (${status}); this button no longer does anything.`,
  closed: (name: string): string =>
    `**${inlineName(name, 100)}** is starting: the sign-up is closed. Tell the council if you have to drop out.`,
  notOpen: (name: string, phase: ServicePhase): string =>
    `**${inlineName(name, 100)}** is ${phase === 'running' ? 'running' : phase}: the sign-up is closed.`,
  enrolled: (name: string): string => `✅ You are enrolled in **${inlineName(name, 100)}**.`,
  waitlisted: (name: string, position: number | null, view: RosterView): string =>
    `🕐 You are signed up for **${inlineName(name, 100)}** and ${waitlistText(position, view)}.`,
  alreadyEnrolled: (name: string): string => `You are already enrolled in **${inlineName(name, 100)}**.`,
  alreadyWaitlisted: (name: string, position: number | null, view: RosterView): string =>
    `You are already signed up for **${inlineName(name, 100)}** and ${waitlistText(position, view)}.`,
  withdrawn: (name: string): string =>
    `You have withdrawn from **${inlineName(name, 100)}**. If you sign up again, you go to the end of the list.`,
  promotedDm: (name: string, start: number): string =>
    `✅ You have moved up from the waitlist: you are now enrolled in **${inlineName(name, 100)}** ` +
    `(start ${discordTimeWithRelative(start)}).`,
  demotedDm: (name: string, position: number | null, view: RosterView): string =>
    `🕐 A player withdrew from **${inlineName(name, 100)}**, so your team is no longer complete: you are back ` +
    `${waitlistText(position, view)}.`,
  cancelledDm: (name: string, reason: string): string =>
    `🚫 **${inlineName(name, 100)}**, which you signed up for, has been cancelled.` +
    (reason ? ` Reason: ${inlineName(reason, 300)}` : ''),
};
