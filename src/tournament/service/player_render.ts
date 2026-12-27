/**
 * What the players see of what they decide themselves before the start: the panels behind the buttons of the status
 * message (each only seen by whoever opened it), the fields of the status message, and the answers. Pure.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} from 'discord.js';
import { inlineName, plainName } from '../format';
import { buttonId } from './ids';
import { candidatesOf, ElectionRefusal, electionOf, standings, voteOf } from './election';
import { isActive } from './enrolment';
import {
  countingProposals,
  mapMenus,
  MapRefusal,
  mapVoteOf,
  mapVotesOf,
  MAX_PROPOSALS,
  proposalsOpen,
  rankMaps,
  votingOpen,
} from './map_vote';
import { closesAt, ServiceMeta } from './meta';
import { discordTime, discordTimeWithRelative } from './time';
import { drawnWhen, lastConversion } from './render';
import {
  allTeams,
  invitationsOf,
  MAX_INVITES_TO_ONE,
  MAX_TEAM_NAME,
  MAX_TEAMS_MADE,
  membersOf,
  PremadeTeam,
  TeamRefusal,
  teamOfPlayer,
} from './teams';
import type { RunSettings } from './running';
import type { PanelRow } from './service';
import { mention } from '../../utils/test_players';
import { plural, safeCut, wholeLines } from '../../utils/text';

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
/** The longest text of a panel; Discord takes 2000 characters. */
const MAX_PANEL = 1990;
/** `lines`: a list in there is what gets shorter when it is too much, by whole lines and with "+N more". */
export const panel = (notice: string | null, lines: Array<string | string[]>, components: PanelRow[]): PlayerPanel => {
  const all = [...(notice ? [notice, ''] : []), ...lines];
  const fixed = all.filter((line): line is string => typeof line === 'string');
  const lists = all.filter((line) => Array.isArray(line) && line.length > 0).length;
  const room = MAX_PANEL - fixed.join('\n').length - 1 - lists;
  const text = all.flatMap((line) => {
    if (typeof line === 'string') return [line];
    return line.length === 0 ? [] : [wholeLines(line, Math.floor(room / lists), (left) => `… +${left} more`)];
  });
  return { content: safeCut(text.join('\n'), MAX_PANEL), components };
};

interface Choice {
  value: string;
  label: string;
}

/** A menu for one of many. Discord takes 25 options; no team has more players or invitations. */
const chooseFrom = (id: string, action: string, placeholder: string, choices: Choice[]): PanelRow =>
  new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(buttonId(id, action))
      .setPlaceholder(placeholder)
      .addOptions(choices.slice(0, 25).map(({ value, label }) => ({ value, label: plainName(label, 90) }))),
  );

/** One click for one of them: a row of buttons while they fit, else a menu, so that everybody can be reached. */
const chooseOne = (id: string, action: string, placeholder: string, choices: Choice[]): PanelRow =>
  choices.length <= 5
    ? row(...choices.map(({ value, label }) => button(id, action, label, ButtonStyle.Secondary, value)))
    : chooseFrom(id, action, placeholder, choices);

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
  const converted = lastConversion(meta, teamSize);
  const size = [
    `Teams have **${plural(teamSize, 'player')}** in this tournament.`,
    ...(converted ? [`🔁 ${converted}`] : []),
  ];
  const nameOf = (other: string): string => plainName(names.get(other) || other, 30);
  if (!team) {
    const open = invitationsOf(meta, playerId);
    const shown = open.slice(0, SHOWN_INVITATIONS);
    return panel(
      notice,
      [
        ...size,
        `You are in no team. Make one and invite ${teamSize === 2 ? 'a partner' : `up to ${teamSize - 1} players`}, or ` +
          `stay alone: then you are drafted into a team ${drawnWhen(meta)}.`,
        ...shown.map((invited) => {
          const members = membersOf(meta, invited.id);
          return (
            `✉️ ${mention(invited.invites[playerId].by)} invites you to ${bold(invited.name)} ` +
            `(${members.length}/${teamSize}). Joining signs you up, too.`
          );
        }),
        ...(open.length > shown.length
          ? [`… and ${open.length - shown.length} more; the menu has them, or answer these first.`]
          : []),
      ],
      [
        ...shown.map((invited) =>
          row(
            button(id, 'ta', `Join ${plainName(invited.name, MAX_TEAM_NAME)}`, ButtonStyle.Success, invited.id),
            button(id, 'td', `Decline ${plainName(invited.name, MAX_TEAM_NAME)}`, ButtonStyle.Secondary, invited.id),
          ),
        ),
        ...(open.length > shown.length
          ? [
              chooseFrom(
                id,
                'ta',
                'Join another team that invited you',
                open.slice(shown.length).map((invited) => ({ value: invited.id, label: invited.name })),
              ),
            ]
          : []),
        row(button(id, 'tc', 'Make a team', ButtonStyle.Primary), button(id, 'tm', '🔄 Refresh')),
      ],
    );
  }
  const members = membersOf(meta, team.id);
  const captain = team.captain === playerId;
  const invited = Object.keys(team.invites);
  const complete = members.length >= teamSize;
  const others = members.filter((member) => member.playerId !== playerId);
  return panel(
    notice,
    [
      ...size,
      `Your team: ${bold(team.name)} (${members.length}/${teamSize}), captain ${mention(team.captain)}`,
      `Players: ${members.map((member) => mention(member.playerId)).join(' ')}`,
      ...(invited.length > 0 && (captain || !complete)
        ? [`Invited, no answer yet: ${invited.map(mention).join(' ')}`]
        : []),
      complete
        ? teamSize > 2
          ? 'The team is complete. **Everybody has to check in**, or somebody else is drafted into it.'
          : 'The team is complete. **Everybody has to check in**, or the others are drafted into other teams.'
        : members.length > 1
          ? `It is not complete. You stay together: ${teamSize - members.length === 1 ? 'the player' : 'the players'} it misses ${teamSize - members.length === 1 ? 'is' : 'are'} drafted into it ${drawnWhen(meta)}, if there are enough.`
          : `It is not complete. If it stays like this, its players are drafted into other teams ${drawnWhen(meta)}.`,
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
            chooseOne(
              id,
              'tk',
              'Take a player out of the team',
              others.map(({ playerId: other }) => ({ value: other, label: `Take out ${nameOf(other)}` })),
            ),
          ]
        : []),
      ...(captain && invited.length > 0
        ? [
            chooseOne(
              id,
              'tr',
              'Take an invitation back',
              invited.map((other) => ({ value: other, label: `Take back: invitation of ${nameOf(other)}` })),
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

// --- maps --------------------------------------------------------------------------------------------------------

const tally = (votes: number, what: string): string => `\`${String(votes).padStart(2)}\` ${what}`;
const menu = (id: string, action: string, placeholder: string, options: StringSelectMenuOptionBuilder[]) =>
  new StringSelectMenuBuilder().setCustomId(buttonId(id, action)).setPlaceholder(placeholder).addOptions(options);
const option = (value: string, label: string, chosen = false): StringSelectMenuOptionBuilder =>
  new StringSelectMenuOptionBuilder().setValue(value).setLabel(plainName(label, 90)).setDefault(chosen);
const menuRow = (select: StringSelectMenuBuilder): ActionRowBuilder<StringSelectMenuBuilder> =>
  new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);

/** Which part is on: proposals until check-in opens, then the vote until it closes. */
export function mapPhaseText(meta: ServiceMeta, at: number): string {
  const [opens, closes] = [meta.checkinOpensAt, closesAt(meta)].map((time) => discordTime(time, 't'));
  if (proposalsOpen(meta, at)) {
    return `**Proposals** until ${discordTimeWithRelative(meta.checkinOpensAt)}. Voting from then to ${closes}, once you have checked in.`;
  }
  if (votingOpen(meta, at)) return `**Voting** until ${closes}, for who has checked in. Proposals closed at ${opens}.`;
  return at < closesAt(meta) ? 'Proposals are closed. Voting opens with check-in, in a moment.' : 'The vote is over.';
}

export function mapPanel(
  id: string,
  meta: ServiceMeta,
  playerId: string,
  known: readonly string[],
  { mapPoolSize, minVotedMaps }: Pick<RunSettings, 'mapPoolSize' | 'minVotedMaps'>,
  notice: string | null,
  at: number,
): PlayerPanel {
  const ranked = rankMaps(meta);
  const { proposals } = mapVoteOf(meta);
  const mine = proposals.find((proposal) => proposal.by === playerId);
  const enrolled = isActive(meta.enrolments[playerId]);
  const own = mapVotesOf(meta, playerId);
  const free = known.filter((map) => !proposals.some((proposal) => proposal.map === map));
  const proposing = proposalsOpen(meta, at);
  const voting = votingOpen(meta, at);
  const checkedIn = enrolled && meta.enrolments[playerId].checkedInAt != null;
  const propose = proposing && enrolled && !mine && free.length > 0 && countingProposals(meta).length < MAX_PROPOSALS;
  return panel(
    notice,
    [
      `**Maps** — the ${mapPoolSize} with the most votes are played. With fewer than ` +
        `${Math.min(mapPoolSize, minVotedMaps)} it is the usual pool.`,
      mapPhaseText(meta, at),
      ranked.map((map) =>
        proposing
          ? `• ${inlineName(map.map, 60)}`
          : tally(map.votes, `${inlineName(map.map, 60)}${own.includes(map.map) ? ' ✅' : ''}`),
      ),
      ...(ranked.length === 0 ? ['*Nobody has proposed a map yet.*'] : []),
      !enrolled
        ? 'Enrol to take part in this.'
        : voting && !checkedIn
          ? '❗ **Check in first**, on the tournament message: only who has checked in can vote.'
          : mine
            ? `You proposed ${inlineName(mine.map, 60)}${mine.removed ? ' (taken out by the council)' : ''}.`
            : proposing
              ? 'You can propose one map, which cannot be changed later.'
              : voting
                ? 'Your votes count as long as you are checked in.'
                : '',
    ],
    [
      // In the order they were proposed: it does not jump while somebody picks.
      ...(voting && checkedIn ? mapMenus(meta) : [])
        .filter(({ maps }) => maps.length > 0)
        .slice(0, 2)
        .map(({ from, maps }) =>
          menuRow(
            menu(
              id,
              'mv',
              from === 0 ? 'Vote: pick all maps you like' : 'Vote (more maps)',
              maps.map((map) => option(map, map, own.includes(map))),
            )
              .setCustomId(buttonId(id, 'mv', from === 0 ? undefined : String(from)))
              .setMinValues(0)
              .setMaxValues(maps.length),
          ),
        ),
      // Five rows are all there is: 50 maps to vote for and 50 to propose are more than any gamemode has.
      ...(propose ? [0, 25].filter((from) => from < free.length) : []).map((from) =>
        menuRow(
          menu(
            id,
            'mp',
            from === 0 ? 'Propose a map' : 'Propose a map (more)',
            free.slice(from, from + 25).map((map) => option(map, map)),
          ).setCustomId(buttonId(id, 'mp', from === 0 ? undefined : String(from))),
        ),
      ),
      row(button(id, 'mm', '🔄 Refresh')),
    ],
  );
}

// --- the council election ----------------------------------------------------------------------------------------

/** A menu holds this many candidates; the others are on the next pages. */
const CANDIDATES_SHOWN = 25;

/** The candidates in the order they stood, one page of them. */
export function candidatePage(meta: ServiceMeta, page: number): { shown: string[]; page: number; pages: number } {
  const all = candidatesOf(meta);
  const pages = Math.max(1, Math.ceil(all.length / CANDIDATES_SHOWN));
  const current = Math.min(Math.max(0, page), pages - 1);
  return {
    shown: all.slice(current * CANDIDATES_SHOWN, (current + 1) * CANDIDATES_SHOWN),
    page: current,
    pages,
  };
}

export function electionPanel(
  id: string,
  meta: ServiceMeta,
  playerId: string,
  { councilSeats: seats, councilMinVotes }: Pick<RunSettings, 'councilSeats' | 'councilMinVotes'>,
  notice: string | null,
  names: ReadonlyMap<string, string>,
  wantedPage = 0,
): PlayerPanel {
  const list = standings(meta);
  const { shown, page, pages } = candidatePage(meta, wantedPage);
  const closed = electionOf(meta).closed === true;
  const enrolled = isActive(meta.enrolments[playerId]);
  const stands = candidatesOf(meta).includes(playerId);
  const vote = voteOf(meta, playerId);
  return panel(
    notice,
    [
      `**Council election** — ${seats === 1 ? 'one seat' : plural(seats, 'seat')}. The council settles disputes and can ` +
        'change results. The votes are counted when check-in closes; **only who has checked in counts**, voters and ' +
        `candidates. A candidate needs at least ${plural(councilMinVotes, 'vote')} for a seat; a seat nobody has enough ` +
        'votes for stays empty.',
      list
        .slice(0, CANDIDATES_SHOWN)
        .map((entry) =>
          tally(entry.votes, `${mention(entry.playerId)}${entry.playerId === vote ? ' ✅ your vote' : ''}`),
        ),
      ...(list.length > CANDIDATES_SHOWN
        ? [`… and ${list.length - CANDIDATES_SHOWN} more. The menu has ${pages} pages, this is page ${page + 1}.`]
        : []),
      ...(vote !== null && !shown.includes(vote) ? [`You vote for ${mention(vote)}, who is on another page.`] : []),
      ...(list.length === 0 ? ['*Nobody stands. If it stays so, the council does not change.*'] : []),
      ...(closed ? ['The council has closed the election.'] : enrolled ? [] : ['Enrol to stand and to vote.']),
    ],
    [
      ...(enrolled && !closed && list.length > 0
        ? [
            menuRow(
              menu(
                id,
                'ev',
                'Your one vote',
                shown.map((candidate) => option(candidate, names.get(candidate) || candidate, candidate === vote)),
              )
                .setCustomId(buttonId(id, 'ev', page === 0 ? undefined : String(page)))
                .setMinValues(0)
                .setMaxValues(1),
            ),
          ]
        : []),
      row(
        ...(enrolled && !closed
          ? [stands ? button(id, 'ew', 'Do not stand any more') : button(id, 'es', 'Stand', ButtonStyle.Primary)]
          : []),
        ...(page > 0 ? [button(id, 'em', '◀ Candidates', ButtonStyle.Secondary, String(page - 1))] : []),
        ...(page < pages - 1 ? [button(id, 'em', 'More candidates ▶', ButtonStyle.Secondary, String(page + 1))] : []),
        button(id, 'em', '🔄 Refresh'),
      ),
    ],
  );
}

const MAP_REFUSALS: Record<MapRefusal, string> = {
  notEnrolled: 'Enrol first: the maps are chosen by the players of the tournament.',
  proposalsClosed: 'Maps could be proposed until check-in opened. Now is the time to vote, once you have checked in.',
  votingNotOpen: 'Voting is open while check-in is. Until then maps are only proposed.',
  notCheckedIn: 'Check in first, on the tournament message: only who has checked in can vote for the maps.',
  unknownMap: 'This is not a map of this gamemode.',
  proposedAlready: 'You have proposed a map already. You can vote for the others.',
  takenOut: 'The council has taken this map out of the vote.',
  known: 'This map is proposed already. Vote for it.',
  tooMany: 'There are enough proposals. Vote for one of them.',
  stale: 'One of these maps is not in the vote any more. Please pick again.',
};
const ELECTION_REFUSALS: Record<ElectionRefusal, string> = {
  notEnrolled: 'Enrol first: the council is elected by the players of the tournament.',
  closed: 'The council has closed the election.',
  barred: 'The council has taken you out of this election.',
  standsAlready: 'You stand already.',
  standsNot: 'You do not stand.',
  stale: 'This player does not stand any more. Please pick again.',
};

const TEAM_REFUSALS: Record<TeamRefusal, string> = {
  notEnrolled: 'Enrol first: a team is made by a player of the tournament.',
  inTeam: 'You are in a team already. Leave it first.',
  noTeam: 'You are in no team.',
  notCaptain: 'Only the captain of the team can do that.',
  badName: `The name needs at least one letter or digit and at most ${MAX_TEAM_NAME} characters.`,
  nameTaken: 'Another team has this name, or the council dissolved one with it. Pick another one.',
  tooManyTeams: `You have made ${MAX_TEAMS_MADE} teams for this tournament, that is the limit.`,
  tooManyInvitations:
    'Your team has as many open invitations as a team has players. Take one back, or wait for an answer.',
  tooOften: `You have invited this player ${MAX_INVITES_TO_ONE} times for this tournament, that is the limit.`,
  self: 'You are in the team already.',
  barred: 'This player cannot take part in this tournament.',
  alreadyMember: 'This player is in your team already.',
  alreadyInvited: 'This player is invited already and has not answered yet.',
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
  mapRefusal: (refusal: MapRefusal): string => `❌ ${MAP_REFUSALS[refusal]}`,
  proposed: (map: string): string =>
    `✅ You proposed ${inlineName(map, 60)}. Vote for the maps you want when check-in is open.`,
  votedMaps: (count: number): string =>
    count > 0 ? `✅ Your votes are stored (${count}).` : 'You vote for no map now.',
  electionRefusal: (refusal: ElectionRefusal): string => `❌ ${ELECTION_REFUSALS[refusal]}`,
  stands: '✅ You stand for the council. Check in when check-in opens, or it does not count.',
  standsDown: 'You do not stand any more. The votes for you are gone.',
  voted: '✅ Your vote is stored. Check in when check-in opens, or it does not count.',
  votedNobody: 'You vote for nobody now.',
  teamRefusal: (refusal: TeamRefusal): string => `❌ ${TEAM_REFUSALS[refusal]}`,
  made: (team: PremadeTeam): string => `✅ Your team ${bold(team.name)} is there. Invite your players below.`,
  invited: (playerId: string, told: boolean): string =>
    `✉️ ${mention(playerId)} is invited${told ? '' : '. They get no DM about it: tell them to press **Team** on the tournament message'}.`,
  joinedTeam: (team: PremadeTeam): string => `✅ You are in ${bold(team.name)}. Check in when check-in opens.`,
  declinedInvite: (team: PremadeTeam): string => `You declined the invitation to ${bold(team.name)}.`,
  revoked: (playerId: string): string => `The invitation of ${mention(playerId)} is taken back.`,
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
