/**
 * What the tournament layer says in Discord: the status message of a tournament, the announcements, the answers
 * to clicks and the DMs. Pure: everything is a function of the stored tournament and a time.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  embedLength,
  StringSelectMenuBuilder,
} from 'discord.js';
import { encounterOutcome } from '../encounter';
import { formatDuration, formatFinal, formatLayoutPreview, formatRounds, formatStandings, inlineName } from '../format';
import { planLayout } from '../planning';
import {
  encountersWaitingForPlayers,
  getFinalRanking,
  getPhase,
  isShort,
  nextActionFor,
  PlayerAction,
  totalRounds,
} from '../queries';
import { getSchedule } from '../schedule';
import { resolveSettings } from '../settings';
import type { TournamentRecord } from '../storage/types';
import type {
  EncounterState,
  SettingsLevels,
  SettingsOverrides,
  Side,
  TournamentSettings,
  TournamentState,
} from '../types';
import { publicLines } from './council_render';
import { CapacityRules, Enrolment, MAX_SIGN_UPS, RosterView, viewRoster, isActive } from './enrolment';
import { BUTTON_PREFIX, buttonId } from './ids';
import { closesAt, graceMinutesOf, ServiceMeta, ServicePhase } from './meta';
import { electionOf, standings } from './election';
import { proposalsOpen, rankMaps } from './map_vote';
import { mapPhaseText, teamLines } from './player_render';
import { closeCheckIn, runSettingsOf, standbyInUse } from './running';
import {
  AUTO_LARGE,
  AUTO_SMALL,
  dissolvedBy,
  modeOf,
  openedBy,
  SizeEffect,
  SizeMeta,
  teamsOfSize,
  withSize,
} from './team_size';
import { allTeams, membersOf, teamById } from './teams';
import { discordTime, discordTimeWithRelative } from './time';
import { mention } from '../../utils/test_players';
import { plural, pluralWord, safeCut, titleName, wholeLines } from '../../utils/text';

export { BUTTON_PREFIX, buttonId, plural };

/** Discord: at most 1024 characters per embed field. The lists stay well below, the rest is "+N more". */
const LIST_BUDGET = 900;
/** Discord: at most 6000 characters and 25 fields in one embed; the other fields need some of both. */
const EMBED_BUDGET = 5700;
const MAX_ENCOUNTER_FIELDS = 14;

/** The settings of a tournament as they are now: what it was created with, and what the council changed since. */
export function settingsLevelsOf(record: TournamentRecord): SettingsLevels {
  const meta = record.meta as { settings?: unknown; size?: SizeMeta; run?: unknown } | undefined;
  const changed = meta?.settings;
  const own = changed !== null && typeof changed === 'object' ? (changed as SettingsOverrides) : record.config.settings;
  return { gamemode: record.config.gamemodeSettings, tournament: withSize(own ?? {}, record, meta) };
}

export function settingsOf(record: TournamentRecord): TournamentSettings {
  return resolveSettings(settingsLevelsOf(record));
}

export function capacityRulesOf(record: TournamentRecord): CapacityRules {
  return capacityRulesFrom(settingsOf(record));
}

export function capacityRulesFrom(settings: TournamentSettings): CapacityRules {
  return {
    teamSize: settings.teamSize,
    minTeams: settings.minTeams,
    ...(settings.maxTeams !== undefined ? { maxTeams: settings.maxTeams } : {}),
    ...(runSettingsOf(settings).premadeTeams ? {} : { premadeTeams: false }),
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
    `${plural(teamCount, 'team')} -> no layout yet, at least ${plural(minTeams, 'team')} ${minTeams === 1 ? 'is' : 'are'} needed` +
    (smallest.chosen ? `\nWith ${formatLayoutPreview(smallest, minTeams).replace(' -> ', ': ')}` : '')
  );
}

/** Lines joined up to the budget; what does not fit is counted in a last line. */
function clipLines(lines: string[], unit: string, budget: number = LIST_BUDGET): string {
  return wholeLines(lines, budget, (left) => `… +${left} more ${pluralWord(left, unit)}`);
}

/** During check-in a player who has confirmed is marked. */
const playerText = (enrolment: Enrolment, checkin: boolean): string =>
  `${mention(enrolment.playerId)}${checkin && enrolment.checkedInAt != null ? ' ✅' : ''}`;

/** The enrolled players in groups of one team's worth, in sign-up order (the teams are drafted at the start). */
function enrolledLines(enrolled: Enrolment[], teamSize: number, checkin: boolean): string[] {
  const lines: string[] = [];
  for (let index = 0; index < enrolled.length; index += teamSize) {
    const group = enrolled.slice(index, index + teamSize);
    lines.push(`\`${String(lines.length + 1).padStart(2)}\` ${group.map((e) => playerText(e, checkin)).join(' ')}`);
  }
  return lines;
}

const PHASE_TEXT: Record<ServicePhase, string> = {
  registration: '🟢 Registration is open',
  checkin: '🟡 Check-in is open',
  running: 'Running',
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

/**
 * What a player has to know about the places, in one line for the sign-up image: what is missing to play at all,
 * else how many more unlock another team, else that everything is full. During check-in also who is there.
 */
export function registrationHint(view: RosterView, settings: TournamentSettings, checkin: boolean): string {
  const { capacity, enrolled, waitlist } = view;
  const parts: string[] = [];
  if (checkin) {
    const all = [...enrolled, ...waitlist];
    parts.push(`${all.filter((enrolment) => enrolment.checkedInAt != null).length} of ${all.length} checked in`);
  }
  const next = capacity.playersToNextTeam;
  if (!capacity.canStart) {
    parts.push(`${plural(capacity.playersToMinimum, 'more player')} needed for ${plural(settings.minTeams, 'team')}`);
  } else if (next === null) {
    parts.push(`all ${plural(settings.maxTeams ?? capacity.teamCount, 'team')} are full, new sign-ups wait`);
  } else {
    parts.push(`${plural(next, 'more player')} ${next === 1 ? 'unlocks' : 'unlock'} another team`);
  }
  return parts.join(' · ');
}

/** "Teams of 2", and when that can still change by itself. */
export function sizeText(settings: Pick<TournamentSettings, 'teamSize' | 'minTeams'>, meta: ServiceMeta): string {
  const { teamSize, minTeams } = settings;
  const size = teamSize === 1 ? '1v1' : `Teams of ${teamSize}`;
  if (modeOf(meta) !== 'auto' || (meta.phase !== 'registration' && meta.phase !== 'checkin')) return size;
  const needed = plural(minTeams * AUTO_LARGE, 'player');
  if (teamSize === AUTO_LARGE) return `${size} (of ${AUTO_SMALL} if fewer than ${needed} check in)`;
  if (meta.size?.decidedAt !== undefined) return size;
  return `${size} (of ${AUTO_LARGE} if at least ${needed} are signed up when check-in opens)`;
}

/** The last time the size of the teams changed, for the players. Null: it did not. */
export function lastConversion(meta: ServiceMeta, teamSize: number): string | null {
  const { last } = meta.size ?? {};
  if (!last || last.from === teamSize) return null;
  return (
    `This tournament had ${teamsOfSize(last.from)} before; it has **${teamsOfSize(teamSize)}** now. ` +
    (last.dissolved > 0
      ? `${plural(last.dissolved, 'premade team')} had too many players for that and ` +
        `${last.dissolved === 1 ? 'was' : 'were'} dissolved.`
      : 'The premade teams were kept.')
  );
}

function formatText(settings: TournamentSettings, finalSettings: TournamentSettings, meta: ServiceMeta): string {
  const size = sizeText(settings, meta);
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
  components: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>>;
}

/** Whether players can still sign up, withdraw, check in and make teams: from creation until check-in closes. */
export function signUpOpen(meta: ServiceMeta, now: number): boolean {
  return (meta.phase === 'registration' || meta.phase === 'checkin') && now < closesAt(meta);
}

/** What the status message shows of a tournament that is being played (or was): the core's state, and where to go. */
export interface RunView {
  state: TournamentState;
  /** The channel of the live match of an encounter, null when it has none. */
  channelOf(encounterId: string): string | null;
}

/** Discord: at most 4096 characters in an embed description. */
const DESCRIPTION_BUDGET = 3900;
/** The standings always get at least this much, so that the best teams are on the message whatever else is. */
const MIN_STANDINGS = 400;

/** The first block of a table, and how many of its rows are not in there. `head`: the lines every block repeats. */
function firstBlock(chunks: readonly string[], head: number, unit: string): string {
  const rows = (chunk: string): number => chunk.split('\n').length - 2 - head;
  const left = chunks.slice(1).reduce((sum, chunk) => sum + rows(chunk), 0);
  return left === 0 ? chunks[0] : `${chunks[0]}\n… +${left} more ${pluralWord(left, unit)}`;
}

/**
 * THE overview of a tournament that is being played, as text: where it is and the schedule, and (unless `withImages`)
 * the standings, the rounds and the final as the formatter's tables in code blocks. With images the picture next to
 * the text shows those (images.ts); this is also what stands there when no picture can be made. `hasRounds`: the rounds
 * are in there; otherwise the message lists them in fields of its own, see encounterFields.
 */
export function renderOverview(
  state: TournamentState,
  now: number,
  withImages = false,
  budget: number = DESCRIPTION_BUDGET,
): { text: string; hasRounds: boolean } {
  const phase = getPhase(state);
  const lines: string[] = [];
  const schedule = phase === 'cancelled' ? null : getSchedule(state, now);

  if (phase === 'rounds' || phase === 'final') {
    const running = schedule?.entries.find((entry) => entry.status === 'running');
    const upcoming = schedule?.entries.find((entry) => entry.status === 'upcoming');
    const label = (entry: { kind: 'round' | 'final'; round: number | null }): string =>
      entry.kind === 'final' ? 'the final' : `round ${entry.round} of ${totalRounds(state)}`;
    const paired =
      phase === 'final' ? state.final?.scheduledStart : state.rounds[state.rounds.length - 1]?.scheduledStart;
    if (paired !== undefined && paired > now) {
      const what = phase === 'final' ? 'The final' : `Round ${state.rounds.length} of ${totalRounds(state)}`;
      lines.push(`**Now:** break. **${what}** starts ${discordTimeWithRelative(paired)}.`);
    } else if (running) {
      lines.push(`**Now:** ${label(running)}.`);
      if (upcoming) lines.push(`**Next:** ${label(upcoming)}, about ${discordTime(upcoming.start, 't')}.`);
    }
    if (schedule) {
      lines.push(
        `**Expected end:** about ${discordTime(schedule.estimatedEnd, 't')} (${discordTime(schedule.estimatedEnd, 'R')}).`,
      );
    }
    if (state.paused) lines.push('⏸️ **Paused by the council.**');
  }

  if (withImages) return { text: lines.join('\n'), hasRounds: false };

  const final = state.final ? firstBlock(formatFinal(state, { maxLength: 900 }), 0, 'line') : null;
  const used = [...lines, ...(final ? [final] : [])].join('\n').length;
  // 30 characters for the line that says how many teams are missing.
  const room = Math.max(MIN_STANDINGS, Math.min(2600, budget - used - 30));
  const text = [
    ...lines,
    firstBlock(formatStandings(state, { maxLength: room }), 1, 'team'),
    ...(final ? [final] : []),
  ];
  const rounds = formatRounds(state, { maxLength: 1200 });
  const hasRounds = state.rounds.length > 0 && rounds.length === 1 && [...text, rounds[0]].join('\n').length <= budget;
  return { text: [...text, ...(hasRounds ? rounds : [])].join('\n'), hasRounds };
}

/** One encounter with how it stands, and the scores of its games when there are any. */
function encounterText(state: TournamentState, encounter: EncounterState): string {
  const outcome = encounterOutcome(encounter);
  const name = (side: Side): string => {
    const id = side === 'A' ? encounter.teamA : encounter.teamB;
    const text = inlineName(state.teams.find((team) => team.id === id)?.name ?? '?', 40);
    return outcome.decided && outcome.winner === side ? `**${text}**` : text;
  };
  if (encounter.teamB === null) return `${name('A')} has a bye`;
  const by = encounter.forfeit?.by;
  if (outcome.by === 'forfeit' && by) {
    return `${name('A')} – ${name('B')}: ${by === 'both' ? 'both forfeit' : `${name(by)} forfeits`}`;
  }
  const half = outcome.gamesDrawn / 2;
  const standing =
    outcome.reportedGames > 0
      ? `${outcome.gamesA + half}:${outcome.gamesB + half}`
      : encounter.games.length > 0
        ? 'v'
        : '–';
  const scores = encounter.games.flatMap(({ result }) =>
    result?.score ? [`${result.score.a}:${result.score.b}`] : [],
  );
  const notes = [
    ...scores,
    ...(outcome.decided ? [] : [encounter.games.length > outcome.reportedGames ? 'running' : 'to be played']),
  ];
  return `${name('A')} ${standing} ${name('B')}${notes.length > 0 ? ` (${notes.join(', ')})` : ''}`;
}

/**
 * Every encounter so far with its result, newest round first, in fields of at most `budget` characters together: what
 * does not fit any more is named.
 */
export function encounterFields(state: TournamentState, budget: number): Array<{ name: string; value: string }> {
  const stages = [
    ...(state.final ? [{ name: 'Final', ids: [state.final.encounterId] }] : []),
    ...[...state.rounds].reverse().map((round) => ({ name: `Round ${round.number}`, ids: round.encounterIds })),
  ];
  const fields: Array<{ name: string; value: string }> = [];
  let left = budget;
  for (const [index, { name, ids }] of stages.entries()) {
    const values: string[] = [];
    for (const id of ids) {
      const line = encounterText(state, state.encounters[id]);
      const last = values.length - 1;
      if (last >= 0 && values[last].length + line.length < LIST_BUDGET) values[last] += `\n${line}`;
      else values.push(line);
    }
    const size = values.reduce((sum, value) => sum + value.length + name.length + 5, 0);
    if (size > left || fields.length + values.length > MAX_ENCOUNTER_FIELDS) {
      const rest = stages.slice(index).map((stage) => stage.name.toLowerCase());
      fields.push({
        name: 'Earlier results',
        value: safeCut(`No room here for ${rest.reverse().join(', ')}.`, LIST_BUDGET),
      });
      break;
    }
    left -= size;
    values.forEach((value, part) => fields.push({ name: part === 0 ? name : `${name} (${part + 1})`, value }));
  }
  return fields;
}

/** "1. Vex & Lune (@a @b)" for every team, best first: the final ranking, or the standings while it is not final. */
export function rankingLines(state: TournamentState): string[] {
  const players = (teamId: string): string => {
    const team = state.teams.find((candidate) => candidate.id === teamId);
    return team
      ? `**${inlineName(team.name, 60)}** (${team.players.map(mention).join(' ') || 'no players left'})`
      : '?';
  };
  const medals = ['🥇', '🥈', '🥉'];
  const ranking = getFinalRanking(state);
  if (!ranking) return [];
  return ranking.map((entry) => `${medals[entry.rank - 1] ?? `${entry.rank}.`} ${players(entry.teamId)}`);
}

export interface StatusOptions {
  /**
   * The message has the pictures of images.ts: the lists and tables they show are left out of the text, which keeps
   * what a picture cannot do (times in the reader's own zone, links, mentions, what to do next).
   */
  withImages?: boolean;
}

/** Check-in and the first matches; without a grace period (older tournaments) both hang on the start itself. */
function timeLines(meta: ServiceMeta): string[] {
  const live = meta.phase === 'registration' || meta.phase === 'checkin';
  if (graceMinutesOf(meta) === 0 || !live) {
    return meta.phase === 'registration' ? [`**Check-in opens:** ${discordTimeWithRelative(meta.checkinOpensAt)}`] : [];
  }
  const closes = closesAt(meta);
  return [
    meta.phase === 'registration'
      ? `**Check-in:** ${discordTime(meta.checkinOpensAt, 't')} to ${discordTime(closes, 't')} ` +
        `(opens ${discordTime(meta.checkinOpensAt, 'R')})`
      : `**Check-in closes:** ${discordTimeWithRelative(closes)}`,
    `**First matches:** ${discordTime(closes, 't')}, when the teams are drawn`,
  ];
}

/** "at the start", or when the teams are drawn: when somebody without a check-in is out. */
const whenOut = (meta: Pick<ServiceMeta, 'startAt' | 'graceMinutes'>): string =>
  graceMinutesOf(meta) === 0 ? 'at the start' : `when check-in closes at ${discordTime(closesAt(meta), 't')}`;
/** The same where Discord renders no timestamps: footers and pictures. */
export const drawnWhen = (meta: ServiceMeta): string =>
  graceMinutesOf(meta) === 0 ? 'at the start' : 'when check-in closes';

/** The status message of a tournament: one embed and, while players can act, one row of buttons. */
export function renderStatus(
  record: TournamentRecord,
  meta: ServiceMeta,
  now: number,
  run?: RunView,
  options: StatusOptions = {},
): StatusPayload {
  const withImages = options.withImages ?? false;
  if (run && (meta.phase === 'running' || meta.phase === 'completed' || (meta.phase === 'cancelled' && meta.run))) {
    return renderRunStatus(record, meta, now, run, withImages);
  }
  const settings = settingsOf(record);
  const finalSettings = resolveSettings(settingsLevelsOf(record), { stage: 'final' });
  const view = rosterOf(record, meta);
  const { capacity } = view;
  // The start time has come but the tournament has not started yet (the next tick does it).
  const starting = (meta.phase === 'registration' || meta.phase === 'checkin') && !signUpOpen(meta, now);

  const description = [
    settings.rated ? '**Rated**' : '**Unrated** (a test: results do not count for the ratings)',
    `**Start:** ${discordTimeWithRelative(meta.startAt)}`,
    ...timeLines(meta),
    `**Phase:** ${starting ? '⏳ Starting: sign-up and check-in are closed' : PHASE_TEXT[meta.phase]}`,
    meta.phase === 'checkin' ? checkinLine(record, meta) : null,
    meta.phase === 'registration' || meta.phase === 'checkin' ? lastConversionLine(meta, settings.teamSize) : null,
    meta.phase === 'cancelled' && meta.cancellation ? `**Reason:** ${inlineName(meta.cancellation.reason, 300)}` : null,
  ].filter((line): line is string => line !== null);

  const embed = new EmbedBuilder()
    .setTitle(`🏆 ${titleName(record.name)}`)
    .setDescription(description.join('\n'))
    .setColor(COLORS[meta.phase])
    .addFields({ name: 'Format', value: formatText(settings, finalSettings, meta) });

  const live = meta.phase === 'registration' || meta.phase === 'checkin';
  if (live && withImages) {
    embed.addFields({
      name: 'Players',
      value:
        `${capacity.playerCount} enrolled (${plural(capacity.teamCount, 'team')}) · ` +
        `${view.waitlist.length} on the waitlist`,
    });
  } else if (live || meta.phase === 'cancelled') {
    embed.addFields(
      {
        name: `Enrolled (${plural(capacity.playerCount, 'player')}, ${plural(capacity.teamCount, 'team')})`,
        value:
          clipLines(enrolledLines(view.enrolled, settings.teamSize, meta.phase === 'checkin'), 'team') ||
          '*Nobody yet.*',
      },
      {
        name: `Waitlist (${view.waitlist.length})`,
        value:
          clipLines(
            view.waitlist.map(
              (enrolment, index) =>
                `\`${String(index + 1).padStart(2)}\` ${playerText(enrolment, meta.phase === 'checkin')}`,
            ),
            'player',
          ) || '*Empty.*',
      },
    );
  }
  if (live) embed.addFields(...communityFields(record, meta, now));
  if (live) {
    embed.addFields({ name: 'To run', value: missingText(view, settings) });
    if (!withImages) embed.addFields({ name: 'Layout', value: layoutPreviewOf(record, capacity.teamCount) });
    embed.setFooter({
      text: starting
        ? 'The teams are being drafted. Whoever checked in gets a DM.'
        : meta.phase === 'checkin'
          ? `Check in to play: who has not checked in ${drawnWhen(meta)} is out. Late sign-ups go to the end of the list.`
          : (runSettingsOf(settings).premadeTeams && settings.teamSize > 1
              ? `Sign up alone or make a team. ${settings.teamSize > 2 ? 'Teams that are not complete are filled up, and the others are drafted' : 'Who has no complete team is drafted'} ${drawnWhen(meta)}. `
              : `Sign up alone; the teams are drafted ${drawnWhen(meta)}. `) +
            `You can withdraw until ${graceMinutesOf(meta) === 0 ? 'the start' : 'then'}.`,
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
    ...(meta.phase === 'checkin'
      ? [
          new ButtonBuilder()
            .setCustomId(buttonId(record.id, 'checkin'))
            .setLabel('Check in')
            .setStyle(ButtonStyle.Primary)
            .setDisabled(closed),
          new ButtonBuilder()
            .setCustomId(buttonId(record.id, 'uncheck'))
            .setLabel('Undo check-in')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(closed),
        ]
      : []),
    new ButtonBuilder()
      .setCustomId(buttonId(record.id, 'refresh'))
      .setLabel('🔄 Refresh')
      .setStyle(ButtonStyle.Secondary),
  );
  const choices = communityButtons(record, closed);
  return {
    embeds: [embed],
    components: [row, ...(choices.length > 0 ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...choices)] : [])],
  };
}

const lastConversionLine = (meta: ServiceMeta, teamSize: number): string | null => {
  const text = lastConversion(meta, teamSize);
  return text && `🔁 ${text}`;
};

/** What the players decide themselves: the teams they made. Each list has a budget, so that the embed stays small. */
function communityFields(
  record: TournamentRecord,
  meta: ServiceMeta,
  now: number,
): Array<{ name: string; value: string }> {
  const settings = settingsOf(record);
  const { premadeTeams, mapVoting, mapPoolSize, councilElection, councilSeats, councilMinVotes } =
    runSettingsOf(settings);
  const fields: Array<{ name: string; value: string }> = [];
  const teams = premadeTeams && settings.teamSize > 1 ? teamLines(meta, settings.teamSize) : [];
  if (teams.length > 0) fields.push({ name: `Premade teams (${teams.length})`, value: clipLines(teams, 'team', 700) });
  if (mapVoting) {
    const proposing = proposalsOpen(meta, now);
    const lines = rankMaps(meta).map(({ map, votes }) =>
      proposing ? `• ${inlineName(map, 60)}` : `\`${String(votes).padStart(2)}\` ${inlineName(map, 60)}`,
    );
    fields.push({
      name: `Maps (the first ${mapPoolSize} are played)`,
      value: `${mapPhaseText(meta, now)}\n${clipLines(lines, 'map', 400) || '*Nobody has proposed one yet.*'}`,
    });
  }
  if (councilElection) {
    const lines = standings(meta).map(({ playerId, votes }) => `\`${String(votes).padStart(2)}\` ${mention(playerId)}`);
    fields.push({
      name: `Council election (${plural(councilSeats, 'seat')}, ${plural(councilMinVotes, 'vote')} needed${electionOf(meta).closed ? ', closed' : ''})`,
      value:
        lines.length > 0
          ? clipLines(lines, 'candidate', 500)
          : 'Nobody stands. If it stays so, the council does not change.',
    });
  }
  return fields;
}

function communityButtons(record: TournamentRecord, closed: boolean): ButtonBuilder[] {
  const settings = settingsOf(record);
  const { premadeTeams, mapVoting, councilElection } = runSettingsOf(settings);
  const button = (action: string, label: string): ButtonBuilder =>
    new ButtonBuilder()
      .setCustomId(buttonId(record.id, action))
      .setLabel(label)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(closed);
  return [
    ...(premadeTeams && settings.teamSize > 1 ? [button('tm', '👥 Team')] : []),
    ...(mapVoting ? [button('mm', '🗺️ Maps')] : []),
    ...(councilElection ? [button('em', '🗳️ Council')] : []),
  ];
}

/** "Checked in: 5 of 9 (2 teams if it started now)". */
function checkinLine(record: TournamentRecord, meta: ServiceMeta): string {
  const rules = capacityRulesOf(record);
  const outcome = closeCheckIn(meta, rules);
  const checkedIn = outcome.admitted.length + outcome.standby.length;
  const total = checkedIn + outcome.dropped.length;
  return (
    `**Checked in:** ${checkedIn} of ${total} — ${plural(outcome.teamCount, 'team')} if it started now` +
    (outcome.canStart ? '' : ` (**at least ${rules.minTeams} are needed**)`)
  );
}

/** The status message from the start of the play on: the overview and, while it runs, the players' buttons. */
function renderRunStatus(
  record: TournamentRecord,
  meta: ServiceMeta,
  now: number,
  run: RunView,
  withImages: boolean,
): StatusPayload {
  const settings = settingsOf(record);
  const finalSettings = resolveSettings(settingsLevelsOf(record), { stage: 'final' });
  const { state } = run;
  const head = [
    settings.rated ? '**Rated**' : '**Unrated** (a test: results do not count for the ratings)',
    `**Phase:** ${meta.phase === 'running' && state.paused ? '⏸️ Paused by the council' : PHASE_TEXT[meta.phase]}`,
    meta.phase === 'cancelled' && meta.cancellation ? `**Reason:** ${inlineName(meta.cancellation.reason, 300)}` : null,
  ].filter((line): line is string => line !== null);

  const embed = new EmbedBuilder()
    .setTitle(`🏆 ${titleName(record.name)}`)
    .setColor(COLORS[meta.phase])
    .addFields({ name: 'Format', value: formatText(settings, finalSettings, meta) });

  const council = publicLines(state);
  if (council.length > 0) embed.addFields({ name: 'Council', value: clipLines(council, 'decision') });
  if (meta.phase === 'completed') {
    const ranking = rankingLines(state);
    if (ranking.length > 0) embed.addFields({ name: 'Final ranking', value: clipLines(ranking, 'team') });
  }
  if (meta.phase === 'running') {
    const live: string[] = [];
    for (const encounter of Object.values(state.encounters)) {
      const channelId = run.channelOf(encounter.id);
      if (!channelId || encounterOutcome(encounter).decided) continue;
      const name = (teamId: string | null): string =>
        inlineName(state.teams.find((team) => team.id === teamId)?.name ?? '?', 40);
      live.push(`${name(encounter.teamA)} v ${name(encounter.teamB)}: <#${channelId}>`);
    }
    if (live.length > 0) embed.addFields({ name: 'Matches', value: clipLines(live, 'match') });
    const waiting = encountersWaitingForPlayers(state, now)
      .filter((encounter) => run.channelOf(encounter.id) === null)
      .flatMap((encounter) =>
        [encounter.teamA, encounter.teamB]
          .filter((teamId) => isShort(state, teamId))
          .map((teamId) => `**${inlineName(state.teams.find((team) => team.id === teamId)?.name ?? '?', 40)}**`),
      );
    if (waiting.length > 0) {
      embed.addFields({ name: 'Short of a player (the council decides)', value: clipLines(waiting, 'team') });
    }
    if (state.standby.length > 0 && standbyInUse(state)) {
      embed.addFields({
        name: `Standby (${state.standby.length})`,
        value: clipLines(state.standby.map(mention), 'player'),
      });
    }
    embed.setFooter({ text: 'My match: what you have to do now. Withdraw: leave the tournament for good.' });
  }

  // The fields above are lists that say what they leave out; the tables get what is left of the embed.
  const before = [...head, ''].join('\n').length;
  const budget = Math.min(DESCRIPTION_BUDGET, EMBED_BUDGET - embedLength(embed.toJSON())) - before;
  const overview = renderOverview(state, now, withImages, budget);
  embed.setDescription([...head, overview.text].join('\n'));
  if (!overview.hasRounds && state.rounds.length > 0) {
    const used = embedLength(embed.toJSON());
    embed.addFields(encounterFields(state, EMBED_BUDGET - used));
  }

  if (meta.phase !== 'running') return { embeds: [embed], components: [] };
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(buttonId(record.id, 'mymatch')).setLabel('My match').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(buttonId(record.id, 'drop')).setLabel('Withdraw').setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(buttonId(record.id, 'refresh'))
      .setLabel('🔄 Refresh')
      .setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [embed], components: [row] };
}

/** The row under the question "do you really want to withdraw?". */
export function withdrawConfirmRow(tournamentId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buttonId(tournamentId, 'dropyes'))
      .setLabel('Yes, withdraw me')
      .setStyle(ButtonStyle.Danger),
  );
}

/** What a player has to do now, in words, for the "My match" button. */
export function nextActionText(state: TournamentState, playerId: string, now: number, run: RunView): string {
  // A game that is running goes on, whoever left.
  const running = new Set(Object.keys(state.encounters).filter((id) => run.channelOf(id) !== null));
  let action: PlayerAction = nextActionFor(state, playerId, now, running);
  let paused = '';
  if (action.kind === 'paused') {
    // A game that is running is played to its end.
    const next = nextActionFor({ ...state, paused: null }, playerId, now, running);
    if (next.kind === 'play' && run.channelOf(next.encounterId)) {
      action = next;
      paused = ' The tournament is paused by the council: finish this game, then wait for it to go on.';
    }
  }
  const teamName = (teamId: string): string =>
    `**${inlineName(state.teams.find((team) => team.id === teamId)?.name ?? '?', 60)}**`;
  const mates = (teamId: string): string => {
    const others = (state.teams.find((team) => team.id === teamId)?.players ?? []).filter((id) => id !== playerId);
    return others.length > 0 ? ` with ${others.map(mention).join(' ')}` : '';
  };
  switch (action.kind) {
    case 'notEnrolled':
      return 'You are not playing in this tournament.';
    case 'standby':
      if (!standbyInUse(state)) {
        return 'You were on standby. Only the final is left: you do not have to wait any longer and can join queues again.';
      }
      return (
        `You are on standby (place ${state.standby.indexOf(playerId) + 1}): if a player drops out, the ` +
        'council can put you into the team; you get a DM then. Stay around!'
      );
    case 'waitForStart':
      return `You play in ${teamName(action.teamId)}${mates(action.teamId)}. The first round is about to be paired.`;
    case 'withdrawn':
      return `Your team ${teamName(action.teamId)} is out of the tournament.`;
    case 'cancelled':
      return 'The tournament was cancelled.';
    case 'paused':
      return 'The tournament is paused by the council. Wait for it to go on.';
    case 'play': {
      const channelId = run.channelOf(action.encounterId);
      const bestOf = state.encounters[action.encounterId]?.settings.bestOf ?? 1;
      const game = bestOf > 1 ? ` (game ${action.gameNumber} of ${bestOf})` : '';
      return (
        `You play in ${teamName(action.teamId)}${mates(action.teamId)} against ${teamName(action.opponentId)}${game}, ` +
        `as ${action.side === 'A' ? 'Red' : 'Blue'}. ` +
        (channelId
          ? `Your match: <#${channelId}> — ready up there, play, then vote for the winner.`
          : 'Your match channel is being set up; you get the link by DM in a moment.') +
        paused
      );
    }
    case 'waitForRoundStart':
      return (
        `Break. Your next match, ${teamName(action.teamId)} against ${teamName(action.opponentId)}, starts ` +
        `${discordTimeWithRelative(action.startsAt)}.`
      );
    case 'waitForServer':
      return `Your match against ${teamName(action.opponentId)} starts as soon as everybody is free.`;
    case 'waitForPlayer':
      return (
        `Your match against ${teamName(action.opponentId)} waits: ${teamName(action.shortTeamId)} is short of a player, and ` +
        'the council decides who gets the place. If that takes too long, the team forfeits the match.'
      );
    case 'bye':
      return `Your team ${teamName(action.teamId)} has a bye in round ${action.round}: nothing to play, it counts as a win.`;
    case 'waitForNextRound':
      return `Your team ${teamName(action.teamId)} is done for this round. Wait for the next pairing.`;
    case 'finished':
      return action.rank > 0
        ? `Your team ${teamName(action.teamId)} has nothing left to play: place ${action.rank}. Thanks for playing!`
        : `Your team ${teamName(action.teamId)} has nothing left to play. Thanks for playing!`;
  }
}

// --- announcements -----------------------------------------------------------------------------------------------

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);
const channelLink = (channelId: string): string => `<#${channelId}>`;

/** The first post in the LFG channel; `roleId` is pinged when given. */
export function createdAnnouncement(record: TournamentRecord, meta: ServiceMeta, roleId: string | null): string {
  const settings = settingsOf(record);
  return (
    `${roleId ? `<@&${roleId}> ` : ''}🏆 **${inlineName(record.name, 100)}** is open for sign-up` +
    `${settings.rated ? '' : ' (unrated test)'}: ${lowerFirst(sizeText(settings, meta))}, ` +
    `start ${discordTimeWithRelative(meta.startAt)}. Enrol in ${channelLink(meta.channels.weeklyChannelId)}.`
  );
}

/** Everybody is told that the teams have another size. `why`: only what everybody may read. */
export function sizeAnnouncement(
  record: TournamentRecord,
  meta: ServiceMeta,
  effect: SizeEffect,
  why?: string,
): string {
  const { teamSize = effect.from.teamSize } = effect.to;
  const name = `**${inlineName(record.name, 100)}**`;
  if (teamSize === effect.from.teamSize) {
    return `🔁 ${name}: the team size is ${modeOf(meta) === 'auto' ? 'automatic' : 'fixed'} now. ${sizeText(settingsOf(record), meta)}.`;
  }
  const names = (teams: ReadonlyArray<{ name: string }>): string =>
    teams
      .slice(0, 10)
      .map((team) => `**${inlineName(team.name, 40)}**`)
      .join(', ') + (teams.length > 10 ? ` and ${teams.length - 10} more` : '');
  const [dissolved, opened] = [dissolvedBy(meta, effect), openedBy(meta, effect)];
  const lines = [
    `🔁 ${name} is played with **${teamsOfSize(teamSize)}** now (before: ${teamsOfSize(effect.from.teamSize)})` +
      `${why ? `: ${why}` : ''}. Everybody stays signed up.`,
    ...(opened.length > 0
      ? [
          `The premade teams stay together and have room for more: ${names(opened)}. Invite somebody with **Team** on the ` +
            'tournament message; a team that is still short when the teams are drawn is filled up by the draft.',
        ]
      : []),
    ...(dissolved.length > 0
      ? [`Dissolved, because they had more players than a team has now: ${names(dissolved)}.`]
      : []),
  ];
  return safeCut(lines.join('\n'), 2000);
}

/** What the players hear by DM whose premade team another size changes something for. */
export function sizeDms(record: TournamentRecord, meta: ServiceMeta, effect: SizeEffect): Map<string, string> {
  const { teamSize = effect.from.teamSize } = effect.to;
  const texts = new Map<string, string>();
  const [size, name] = [teamsOfSize(teamSize), `**${inlineName(record.name, 100)}**`];
  const called = (team: { name: string }): string => `**${inlineName(team.name, 60)}**`;
  for (const team of openedBy(meta, effect)) {
    const members = membersOf(meta, team.id);
    const free = teamSize - members.length;
    for (const { playerId } of members) {
      texts.set(
        playerId,
        `🔁 ${name} has ${size} now. Your team ${called(team)} stays together and has ` +
          `${plural(free, 'free place')}: ${playerId === team.captain ? 'you' : 'your captain'} can invite somebody with ` +
          `**Team** in <#${meta.channels.weeklyChannelId}>. ` +
          (members.length > 1
            ? 'If it is still short when the teams are drawn, the draft fills it up.'
            : 'If you are still alone when the teams are drawn, you are drafted into a team.'),
      );
    }
  }
  for (const team of allTeams(meta).filter(({ id }) => effect.restored?.includes(id))) {
    for (const { playerId } of membersOf(meta, team.id)) {
      texts.set(playerId, `🔁 ${name} has ${size} again, and you are back in your team ${called(team)}.`);
    }
  }
  for (const { team, members } of effect.broken) {
    const why =
      teamById(meta, team.id) === null
        ? `Your team ${called(team)} had more players and was dissolved`
        : `There is no room for you in ${called(team)} any more`;
    for (const playerId of members) {
      if (!isActive(meta.enrolments[playerId]) || texts.has(playerId)) continue;
      texts.set(
        playerId,
        `🔁 ${name} has ${size} now. ${why}: you are still signed up, on your own. You can make or join another team.`,
      );
    }
  }
  return texts;
}

export function checkinAnnouncement(record: TournamentRecord, meta: ServiceMeta, where: 'weekly' | 'lfg'): string {
  const view = rosterOf(record, meta);
  const settings = settingsOf(record);
  const lines = [
    `🟡 **Check-in is open for ${inlineName(record.name, 100)}.** It starts ${discordTime(meta.startAt, 'R')} ` +
      `(${discordTime(meta.startAt, 't')}).` +
      (graceMinutesOf(meta) === 0
        ? ''
        : ` Check-in closes ${discordTime(closesAt(meta), 't')}: then the teams are drawn and the first matches start.`),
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
      ? `**Check in** in ${channelLink(meta.channels.weeklyChannelId)} to play: who has not checked in ` +
          `${drawnWhen(meta)} is out. You can still sign up there; late sign-ups go to the end of the list.`
      : `**Press Check in on the message above to play**: who has not checked in ${drawnWhen(meta)} is out. ` +
          'You can still sign up; late sign-ups go to the end of the list.',
  );
  return lines.join('\n');
}

/** The bot was down during check-in, so the start was moved: for the weekly channel and the LFG channel, no pings. */
export function postponedAnnouncement(record: TournamentRecord, meta: ServiceMeta, where: 'weekly' | 'lfg'): string {
  return (
    `⏰ **${inlineName(record.name, 100)} starts later**: ${discordTimeWithRelative(meta.startAt)}. The bot was not ` +
    'available during check-in, so everybody gets more time for it. Check-in is open: press **Check in** ' +
    `${where === 'lfg' ? `in ${channelLink(meta.channels.weeklyChannelId)}` : 'on the tournament message'}. Who has ` +
    'checked in already stays checked in.'
  );
}

/** The post at the start of the play: the teams as they were drafted, the standby players and who was dropped. */
export function startedAnnouncement(
  record: TournamentRecord,
  state: TournamentState,
  dropped: readonly string[],
  gone: readonly string[] = [],
  /** What the players decided: the maps and the council. */
  decided: readonly string[] = [],
): string {
  const teams = [...state.teams]
    .sort((a, b) => a.seed - b.seed)
    .map(
      (team) =>
        `\`${String(team.seed).padStart(2)}\` **${inlineName(team.name, 60)}** — ` +
        [...team.players, ...team.formerPlayers].map(mention).join(' '),
    );
  const plan = state.layout?.plan;
  // What everybody has to read comes first and is never cut; of the lists there is as much as fits, in whole lines.
  const head = `▶️ **${inlineName(record.name, 100)} has started** with ${plural(state.teams.length, 'team')}:`;
  const last = [...(plan ? [formatLayoutPreview(plan, state.teams.length)] : []), ...decided];
  let room = MAX_POST - [head, ...last].join('\n').length - 1;
  const others = [
    ['Standby', state.standby],
    ['Not checked in (out)', dropped],
    ['Left the server (out)', gone],
  ] as const;
  const people = others.flatMap(([what, playerIds]) => {
    if (playerIds.length === 0) return [];
    // A list takes a third of the room at most, so that none of them pushes the teams out.
    const line = mentionLine(what, playerIds, Math.floor(room / 3));
    room -= line.length + 1;
    return [line];
  });
  return [head, ...fitLines(teams, room, 'team'), ...people, ...last].join('\n');
}

/** Longest post of the bot; Discord takes 2000 characters. */
const MAX_POST = 1900;

/** "Standby: @a @b +3 more", in at most `max` characters and never with half a mention. */
function mentionLine(what: string, playerIds: readonly string[], max: number): string {
  let shown = playerIds.length;
  const line = (): string =>
    `${what}: ${playerIds.slice(0, shown).map(mention).join(' ')}` +
    `${shown < playerIds.length ? ` +${playerIds.length - shown} more` : ''}`;
  while (shown > 0 && line().length > max) shown--;
  return line();
}

/** As many whole lines as fit into `max` characters, and how many are left out. */
function fitLines(lines: readonly string[], max: number, what: string): string[] {
  let shown = lines.length;
  const all = (): string[] => [
    ...lines.slice(0, shown),
    ...(shown < lines.length ? [`… and ${plural(lines.length - shown, what)} more, see the tournament message.`] : []),
  ];
  while (shown > 0 && all().join('\n').length > max) shown--;
  return all();
}

/** What came out of the votes of the players, for the announcement of the start. */
export function decidedLines(meta: ServiceMeta): string[] {
  const result = meta.election?.result;
  const maps = meta.run?.mapPool;
  // Every map is named, whatever the names are: escaping can double their length, and all of it goes into one post.
  const width = Math.min(60, Math.floor(600 / Math.max(1, maps?.length ?? 0)));
  return [
    ...(maps ? [`🗺️ Maps, by vote: ${maps.map((map) => inlineName(map, width)).join(', ')}`] : []),
    ...(result
      ? [
          result.winners.length > 0
            ? `🗳️ Elected into the council: ${result.winners.map((winner) => mention(winner.playerId)).join(' ')}`
            : `🗳️ ${result.candidates > 0 ? 'No candidate for the council got enough votes' : 'Nobody stood for the council'}: it stays as it is.`,
        ]
      : []),
  ];
}

/** The final ranking, for the weekly channel, the results channel and the LFG channel. */
export function completedAnnouncement(record: TournamentRecord, state: TournamentState, corrected = false): string {
  const ranking = rankingLines(state);
  const head = corrected
    ? `🏁 **Corrected ranking of ${inlineName(record.name, 100)}** (${state.events.at(-1)?.type === 'scoreEntered' ? 'a score was entered' : 'changed by the council'}):`
    : `🏁 **${inlineName(record.name, 100)} is over.**`;
  if (ranking.length === 0) return `${head}\nThere is no ranking.`;
  const shown = ranking.slice(0, 16);
  while (shown.length > 1 && [head, ...shown].join('\n').length > MAX_POST - 30) shown.pop();
  const left = ranking.length - shown.length;
  return [head, ...shown, ...(left > 0 ? [`… +${left} more ${pluralWord(left, 'team')}`] : [])].join('\n');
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

type Times = Pick<ServiceMeta, 'startAt' | 'graceMinutes'>;

export const TEXT = {
  notMember: 'You have to be a member of this server to take part in a tournament.',
  /** The gamemode has `tournament.enabled` off. */
  notEnabled: (gamemode: string): string => `Tournaments are not enabled for ${gamemode}.`,
  /** During the first moments after a restart of the bot. */
  startingUp: '⏳ The bot is starting up, try again in a moment.',
  malformed: 'This button does not belong to a tournament the bot knows.',
  unknownTournament: 'This tournament does not exist (any more).',
  unknownAction: 'The bot does not know this button. It may be from an older version of this message.',
  /** The write was rejected and the store does not show it. It may still arrive, so nothing is claimed. */
  notStored:
    '⚠️ That may not have been saved. Please try again in a moment (doing it twice does no harm); if it keeps failing, tell an administrator.',
  failed: '⚠️ Something went wrong. Please try again in a moment.',
  refreshed: 'The message is up to date.',
  refreshFailed: '⚠️ The message could not be updated right now. The bot tries again by itself within a minute.',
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
    `🕐 The places in **${inlineName(name, 100)}** have changed, and there is no complete team for you any more: you ` +
    `are back ${waitlistText(position, view)}.`,
  checkinOpenDm: (name: string, times: Times, weeklyChannelId: string): string =>
    `🟡 Check-in is open for **${inlineName(name, 100)}** (start ${discordTimeWithRelative(times.startAt)}). ` +
    `Press **Check in** in <#${weeklyChannelId}> to confirm that you are there: who has not checked in ` +
    `${whenOut(times)} is out.`,
  /** An administrator moved the start (or the bot did, because it had been down). */
  startMovedDm: (name: string, times: Times, weeklyChannelId: string, why: string): string =>
    `⏰ **${inlineName(name, 100)}** now starts ${discordTimeWithRelative(times.startAt)}${why}. Check-in is open: press ` +
    `**Check in** in <#${weeklyChannelId}>, who has not checked in ${whenOut(times)} is out. If you have checked in ` +
    'already, you do not have to do it again.',
  /** The council moved the start while the sign-up is open and check-in is not. */
  startMovedLaterDm: (name: string, start: number, checkinOpensAt: number, wasCheckedIn = false): string =>
    `⏰ **${inlineName(name, 100)}** now starts ${discordTimeWithRelative(start)}. Check-in opens ` +
    `${discordTimeWithRelative(checkinOpensAt)}; you get another DM then.` +
    (wasCheckedIn ? ' **You have to check in again**: your check-in was for the old time.' : ''),
  goesOnDm: (name: string, weeklyChannelId: string): string =>
    `▶️ **${inlineName(name, 100)} goes on after all**: the council has taken the cancellation back. See ` +
    `<#${weeklyChannelId}>.`,
  removedByCouncilDm: (name: string): string =>
    `The council has taken you out of **${inlineName(name, 100)}**. If you think this is a mistake, talk to the council.`,
  queueLockedDm: (name: string): string =>
    `The council of **${inlineName(name, 100)}** keeps you out of the queues until the tournament is over. If you think ` +
    'this is a mistake, talk to the council.',
  queueReleasedDm: (name: string): string =>
    `The council of **${inlineName(name, 100)}** has released you: you can join queues although the tournament goes on. ` +
    'Should you still have a match in it, you get the link by DM as usual; from then on you cannot join a queue until ' +
    'it is played.',
  putIntoTeamDm: (name: string, teamName: string): string =>
    `🔁 The council has put you into **${inlineName(teamName, 60)}** in **${inlineName(name, 100)}**. You get the link to ` +
    'your matches by DM; until the tournament is over for you, you cannot join queues.',
  teamOutByCouncilDm: (name: string, teamName: string): string =>
    `Your team **${inlineName(teamName, 60)}** is out of **${inlineName(name, 100)}** by a decision of the council. You ` +
    'can join queues again.',
  teamBackDm: (name: string, teamName: string): string =>
    `Your team **${inlineName(teamName, 60)}** is back in **${inlineName(name, 100)}** by a decision of the council.`,
  checkedIn: (name: string, times: Times): string =>
    `✅ You are checked in for **${inlineName(name, 100)}**. ` +
    (graceMinutesOf(times) === 0
      ? 'Be there at the start; the teams are drafted then.'
      : `Stay around: the teams are drawn at ${discordTime(closesAt(times), 't')}, and the first matches start.`),
  alreadyCheckedIn: (name: string): string => `You are already checked in for **${inlineName(name, 100)}**.`,
  checkedInByCouncilDm: (name: string, times: Times): string =>
    `✅ The council has checked you in for **${inlineName(name, 100)}** ` +
    `(start ${discordTimeWithRelative(times.startAt)}). If you cannot play after all, undo the check-in or withdraw.`,
  checkedOutByCouncilDm: (name: string, times: Times, weeklyChannelId: string): string =>
    `The council has taken back your check-in for **${inlineName(name, 100)}**. You are still signed up: if you are ` +
    `there, press **Check in** in <#${weeklyChannelId}> again, without it you are out ${whenOut(times)}.`,
  checkinUndone: (name: string, times: Times): string =>
    `Your check-in for **${inlineName(name, 100)}** is undone. Without a check-in you are out ${whenOut(times)}.`,
  notCheckedIn: 'You are not checked in.',
  checkinNotOpen: (name: string, opensAt: number): string =>
    `Check-in for **${inlineName(name, 100)}** opens ${discordTimeWithRelative(opensAt)}.`,
  checkinClosed: (name: string): string =>
    `Check-in for **${inlineName(name, 100)}** is closed: it is starting. Tell the council if something went wrong.`,
  checkinOver: (name: string): string => `**${inlineName(name, 100)}** is running; check-in is closed.`,
  checkinNeedsSignUp: 'You are not signed up for this tournament. Press Enrol first, then Check in.',
  notRunning: (name: string): string => `**${inlineName(name, 100)}** is not being played right now.`,
  notParticipant: 'You are not playing in this tournament.',
  withdrawConfirm: (name: string): string =>
    `Do you really want to **withdraw from ${inlineName(name, 100)}**? You cannot come back. Your ` +
    'team is short of a player then: the council decides whether somebody takes your place, and if nobody does in ' +
    'time, **your team forfeits**. A game that is being played goes on: a vote you have cast counts, but you cannot ' +
    'vote any more.',
  droppedStandby: (name: string): string => `You are off the standby list of **${inlineName(name, 100)}**.`,
  droppedShort: (name: string, gameGoesOn: boolean): string =>
    `You have withdrawn from **${inlineName(name, 100)}**. The council decides who takes your place. ` +
    (gameGoesOn
      ? 'The game that is being played goes on without a vote from you (one you have cast counts). You can join queues ' +
        'again when it is over.'
      : 'You can join queues again.'),
  teamShortDm: (name: string, teamName: string): string =>
    `🪑 A player has left your team **${inlineName(teamName, 60)}** in **${inlineName(name, 100)}**. The council decides ` +
    'who takes the place; a game that is being played goes on. Stay around!',
  droppedTeamOut: (name: string): string =>
    `You have withdrawn from **${inlineName(name, 100)}**. Nobody is left in your team, so it is out. ` +
    'You can join queues again.',
  dropOver: 'There is nothing to withdraw from: the tournament is over for you already.',
  startedDm: (name: string, teamName: string, mates: string[]): string =>
    `▶️ **${inlineName(name, 100)}** has started. You play in **${inlineName(teamName, 60)}**` +
    (mates.length > 0 ? ` with ${mates.map(mention).join(' ')}` : '') +
    '. You get the link to each of your matches by DM; until the tournament is over for you, you cannot join queues.',
  standbyDm: (name: string, place: number): string =>
    `▶️ **${inlineName(name, 100)}** has started. You are on **standby** (place ${place}): the checked-in players ` +
    'did not fill another team. If somebody drops out the council can put you into the team; you get a DM then. Until ' +
    'only the final is left you cannot join queues; press Withdraw on the tournament message if you do not want to wait.',
  broughtInDm: (name: string, place: number): string =>
    `🔁 The council has brought you into **${inlineName(name, 100)}**: you are on **standby** (place ${place}). If ` +
    'somebody drops out the council can put you into the team; you get a DM then. Until only the final is left you cannot join queues; press ' +
    'Withdraw on the tournament message if you do not want to wait.',
  droppedNoCheckinDm: (name: string): string =>
    `**${inlineName(name, 100)}** has started without you: you did not check in.`,
  completedDm: (name: string, place: number | null, weeklyChannelId: string): string =>
    `🏁 **${inlineName(name, 100)}** is over` +
    (place !== null ? `: your team finished in place **${place}**` : '') +
    `. The ranking is in <#${weeklyChannelId}>. Thanks for playing! You can join queues again.`,
  tooFewTeams: (teams: number, minTeams: number, teamSize: number): string =>
    `Only ${plural(teams, 'team')} checked in; at least ${plural(minTeams, 'team')} of ${teamSize} ${minTeams === 1 ? 'is' : 'are'} needed.`,
  cancelledDm: (name: string, reason: string): string =>
    `🚫 **${inlineName(name, 100)}**, which you signed up for, has been cancelled.` +
    (reason ? ` Reason: ${inlineName(reason, 300)}` : ''),
};
