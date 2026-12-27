/**
 * What the players see of what they decide themselves before the start: the panels behind the buttons of the status
 * message (each only seen by whoever opened it), the fields of the status message, and the answers. Pure.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} from 'discord.js';
import { inlineName, plainName } from '../format';
import { buttonId } from './ids';
import type { ServiceMeta } from './meta';
import {
  allTeams,
  invitationsOf,
  MAX_INVITATIONS,
  MAX_TEAM_NAME,
  MAX_TEAMS_MADE,
  membersOf,
  PremadeTeam,
  TeamRefusal,
  teamOfPlayer,
} from './teams';
import type { PanelRow } from './service';

const mention = (playerId: string): string => `<@${playerId}>`;
const bold = (name: string): string => `**${inlineName(name, 60)}**`;
/** The panel shows so many invitations at a time (a row of buttons each). */
const SHOWN_INVITATIONS = 3;

export interface PlayerPanel {
  content: string;
  components: PanelRow[];
}

const button = (id: string, action: string, label: string, style = ButtonStyle.Secondary, arg?: string) =>
  new ButtonBuilder()
    .setCustomId(buttonId(id, action, arg))
    .setLabel(label)
    .setStyle(style);
const row = (...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
export const panel = (notice: string | null, lines: string[], components: PanelRow[]): PlayerPanel => ({
  content: [...(notice ? [notice, ''] : []), ...lines].join('\n').slice(0, 1990),
  components,
});

// --- premade teams -----------------------------------------------------------------------------------------------

/** "**Night Shift** (1/2, 1 invited): @vex" */
export function teamLines(meta: ServiceMeta, teamSize: number): string[] {
  const checkin = meta.phase === 'checkin';
  return allTeams(meta).map((team) => {
    const members = membersOf(meta, team.id);
    const invited = Object.keys(team.invites).length;
    const players = members.map(
      ({ playerId, checkedInAt }) => `${mention(playerId)}${checkin && checkedInAt != null ? ' ✅' : ''}`,
    );
    return (
      `${members.length >= teamSize ? '👥' : '▫️'} ${bold(team.name)} (${members.length}/${teamSize}` +
      `${invited > 0 && members.length < teamSize ? `, ${invited} invited` : ''}): ${players.join(' ')}`
    );
  });
}

export function teamPanel(
  id: string,
  meta: ServiceMeta,
  playerId: string,
  teamSize: number,
  notice: string | null,
  names: ReadonlyMap<string, string>,
): PlayerPanel {
  const team = teamOfPlayer(meta, playerId);
  const nameOf = (other: string): string => plainName(names.get(other) || other, 30);
  if (!team) {
    const open = invitationsOf(meta, playerId);
    const shown = open.slice(0, SHOWN_INVITATIONS);
    return panel(
      notice,
      [
        `You are in no team. Make one and invite ${teamSize === 2 ? 'a partner' : `up to ${teamSize - 1} players`}, or ` +
          'stay alone: then you are drafted into a team at the start.',
        ...shown.map((invited) => {
          const members = membersOf(meta, invited.id);
          return (
            `✉️ ${mention(invited.invites[playerId].by)} invites you to ${bold(invited.name)} ` +
            `(${members.length}/${teamSize}). Joining signs you up, too.`
          );
        }),
        ...(open.length > shown.length ? [`… and ${open.length - shown.length} more; answer these first.`] : []),
      ],
      [
        ...shown.map((invited) =>
          row(
            button(id, 'ta', `Join ${plainName(invited.name, MAX_TEAM_NAME)}`, ButtonStyle.Success, invited.id),
            button(id, 'td', `Decline ${plainName(invited.name, MAX_TEAM_NAME)}`, ButtonStyle.Secondary, invited.id),
          ),
        ),
        row(button(id, 'tc', 'Make a team', ButtonStyle.Primary), button(id, 'tm', '🔄 Refresh')),
      ],
    );
  }
  const members = membersOf(meta, team.id);
  const captain = team.captain === playerId;
  const invited = Object.keys(team.invites);
  const complete = members.length >= teamSize;
  const others = members.filter((member) => member.playerId !== playerId).slice(0, 5);
  return panel(
    notice,
    [
      `Your team: ${bold(team.name)} (${members.length}/${teamSize}), captain ${mention(team.captain)}`,
      `Players: ${members.map((member) => mention(member.playerId)).join(' ')}`,
      ...(invited.length > 0 && !complete ? [`Invited, no answer yet: ${invited.map(mention).join(' ')}`] : []),
      complete
        ? 'The team is complete. **Everybody has to check in**, or the others are drafted into other teams.'
        : `It is not complete. If it stays like this, its players are drafted into other teams at the start.`,
    ],
    [
      ...(captain && !complete
        ? [
            new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
              new UserSelectMenuBuilder()
                .setCustomId(buttonId(id, 'ti'))
                .setPlaceholder('Invite a player')
                .setMinValues(1)
                .setMaxValues(1),
            ),
          ]
        : []),
      ...(captain && others.length > 0
        ? [
            row(
              ...others.map((member) =>
                button(id, 'tk', `Take out ${nameOf(member.playerId)}`, ButtonStyle.Secondary, member.playerId),
              ),
            ),
          ]
        : []),
      row(
        button(id, 'tl', 'Leave the team', ButtonStyle.Danger),
        ...(captain ? [button(id, 'tx', 'Disband the team', ButtonStyle.Danger)] : []),
        button(id, 'tm', '🔄 Refresh'),
      ),
    ],
  );
}

export const teamNameForm = (id: string): ModalBuilder =>
  new ModalBuilder()
    .setCustomId(buttonId(id, 'tn'))
    .setTitle('Make a team')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('name')
          .setLabel('Name of the team')
          .setStyle(TextInputStyle.Short)
          .setMinLength(1)
          .setMaxLength(MAX_TEAM_NAME),
      ),
    );

const TEAM_REFUSALS: Record<TeamRefusal, string> = {
  notEnrolled: 'Enrol first: a team is made by a player of the tournament.',
  inTeam: 'You are in a team already. Leave it first.',
  noTeam: 'You are in no team.',
  notCaptain: 'Only the captain of the team can do that.',
  badName: `The name needs at least one letter or digit and at most ${MAX_TEAM_NAME} characters.`,
  nameTaken: 'Another team has this name. Pick another one.',
  tooManyTeams: `You have made ${MAX_TEAMS_MADE} teams for this tournament, that is the limit.`,
  tooManyInvitations: `You have sent ${MAX_INVITATIONS} invitations for this tournament, that is the limit.`,
  self: 'You are in the team already.',
  barred: 'This player cannot take part in this tournament.',
  alreadyMember: 'This player is in your team already.',
  alreadyInvited: 'This player is invited already and has not answered yet.',
  declined: 'This player has declined an invitation of yours.',
  notInvited: 'This invitation is not open any more.',
  full: 'The team is complete.',
  noRoom: 'The tournament is full. You can press **Enrol** to get on the waitlist.',
  tooManySignUps: 'You have signed up for this tournament too often.',
  notMember: 'This player is not in your team.',
};

export const PLAYER_TEXT = {
  off: 'This is switched off for this tournament.',
  closed: 'The tournament is starting or has started: this cannot be changed any more.',
  notInServer: 'This player is not in the server.',
  isBot: 'That is a bot.',
  cannotSee: 'This player cannot see the channel of the tournament, so they cannot take part.',
  unknownPlayer: 'This player could not be looked up. Please try again in a moment.',
  teamRefusal: (refusal: TeamRefusal): string => `❌ ${TEAM_REFUSALS[refusal]}`,
  made: (team: PremadeTeam): string => `✅ Your team ${bold(team.name)} is there. Invite your players below.`,
  invited: (playerId: string, told: boolean): string =>
    `✉️ ${mention(playerId)} is invited${told ? '' : '. They get no DM about it: tell them to press **Team** on the tournament message'}.`,
  joinedTeam: (team: PremadeTeam): string => `✅ You are in ${bold(team.name)}. Check in when check-in opens.`,
  declinedInvite: (team: PremadeTeam): string => `You declined the invitation to ${bold(team.name)}.`,
  leftTeam: (team: PremadeTeam): string => `You left ${bold(team.name)}. You are still signed up, on your own.`,
  disbanded: (team: PremadeTeam): string => `${bold(team.name)} is disbanded. Its players are still signed up.`,
  tookOut: (playerId: string): string => `${mention(playerId)} is out of the team, and still signed up.`,
  inviteDm: (by: string, team: PremadeTeam, tournament: string, channelId: string): string =>
    `✉️ ${mention(by)} invites you to the team ${bold(team.name)} for ${bold(tournament)}. To join or decline, press ` +
    `**Team** on the tournament message in <#${channelId}>. If you do nothing, nothing happens.`,
  joinedDm: (playerId: string, team: PremadeTeam): string =>
    `✅ ${mention(playerId)} joined your team ${bold(team.name)}.`,
  takenOutDm: (team: PremadeTeam, tournament: string): string =>
    `You are not in the team ${bold(team.name)} any more, but still signed up for ${bold(tournament)}, on your own.`,
};
