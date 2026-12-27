/**
 * The pictures of the status message: which ones a tournament has right now, what goes into them, and when they
 * have to be made again. The drawing itself is src/tournament/image, reached through `TournamentImageRenderer` so
 * that the tests can put something else in its place.
 *
 * An ImageSet has a `key` made of what the pictures show, without the time of the update and without estimates that
 * follow the clock: as long as the key is the same there is nothing to upload. Names of players are not part of the
 * key either (somebody who changes their nickname every minute must not make the bot upload every minute); the next
 * change that matters brings them up to date.
 *
 * Every time in a picture comes from buildTimeLabels(), so it has its zone.
 */
import { createHash } from 'node:crypto';
import { formatLayoutPreview, plainName } from '../format';
import {
  buildTimeLabels,
  buildViewModel,
  planDataFrom,
  RegistrationEntry,
  RegistrationImageData,
  RenderOptions,
  renderPlanImage,
  renderRegistrationImage,
  renderTournamentImage,
  StartTime,
  TimeLabelInput,
  timesFromSchedule,
  tournamentImagesAvailable,
  TournamentPlanData,
} from '../image';
import { planLayout } from '../planning';
import { getPhase } from '../queries';
import { getSchedule } from '../schedule';
import { resolveSettings } from '../settings';
import type { TournamentRecord } from '../storage/types';
import type { TournamentState } from '../types';
import { MAX_NAME_LENGTH } from './limits';
import { closesAt, graceMinutesOf, ServiceMeta } from './meta';
import { drawnWhen, registrationHint, rosterOf, settingsLevelsOf, settingsOf, signUpOpen } from './render';
import { runSettingsOf } from './running';
import { allTeams, MAX_TEAM_NAME, membersOf, teamOfPlayer } from './teams';
import { plural } from '../../utils/text';

/** Draws the pictures. Every method returns null when it cannot (the caller then shows text). */
export interface TournamentImageRenderer {
  available(): boolean;
  registration(data: RegistrationImageData): Promise<Buffer | null>;
  plan(data: TournamentPlanData): Promise<Buffer[] | null>;
  tournament(state: TournamentState, options: RenderOptions): Promise<Buffer[] | null>;
}

/** Drawing blocks the process for 50 to 300 ms per picture: whatever waits gets its turn before the next one. */
const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The real thing: node-canvas, where it is installed. */
export const canvasImages: TournamentImageRenderer = {
  available: tournamentImagesAvailable,
  registration: async (data) => {
    await breathe();
    return renderRegistrationImage(data);
  },
  plan: async (data) => {
    await breathe();
    return renderPlanImage(data);
  },
  tournament: async (state, options) => {
    await breathe();
    return renderTournamentImage(state, options);
  },
};

export interface ImageFile {
  name: string;
  data: Buffer;
}

export interface ImageSet {
  /** What the pictures are about. A change (check-in opens, the tournament starts) is shown at once. */
  kind: 'registration' | 'checkin' | 'overview' | 'completed';
  /** Equal keys: the pictures show the same. */
  key: string;
  /** When the tournament is expected to end, if the picture says so; see ESTIMATE_TOLERANCE_MS. */
  estimate?: number;
  /** Draws them. null (or a rejection) when that does not work. */
  render(): Promise<ImageFile[] | null>;
}

/** The expected end moves with the clock while a round takes longer: a new picture only when it is this far off. */
export const ESTIMATE_TOLERANCE_MS = 10 * 60 * 1000;
/** Discord takes 10 MB per message from a bot. */
const MAX_TOTAL_BYTES = 9 * 1024 * 1024;
/** Discord: at most ten files per message. */
const MAX_FILES = 10;
const MINUTE = 60 * 1000;
/** Characters of a player's name that reach the picture (it cuts by width on its own). */
const PLAYER_NAME_LENGTH = 40;
export const UNKNOWN_PLAYER = 'unknown player';

const keyOf = (shown: unknown): string => createHash('sha1').update(JSON.stringify(shown)).digest('hex');

function files(name: string, pages: Buffer[]): ImageFile[] {
  return pages.map((data, index) => ({ name: index === 0 ? `${name}.png` : `${name}-${index + 1}.png`, data }));
}

function checked(all: ImageFile[]): ImageFile[] | null {
  const kept = all.slice(0, MAX_FILES);
  const bytes = kept.reduce((sum, file) => sum + file.data.length, 0);
  return kept.length === 0 || bytes > MAX_TOTAL_BYTES ? null : kept;
}

/** The players of a premade team and, while it is short, how many it has. In front where the names of two may be cut. */
function withCount(names: string, count: number, teamSize: number): string {
  if (count >= teamSize) return names;
  return teamSize > 2 ? `${count} of ${teamSize} · ${names}` : `${names} · ${count} of ${teamSize}`;
}

export interface RegistrationImageInput {
  record: TournamentRecord;
  meta: ServiceMeta;
  now: number;
  renderer: TournamentImageRenderer;
  /** The display names of these players; who cannot be found is left out. */
  namesOf(playerIds: string[]): Promise<ReadonlyMap<string, string>>;
}

/** Before the start: who is signed up, and the bracket that would be played (once there are enough teams). */
export function registrationImages(input: RegistrationImageInput): ImageSet {
  const { record, meta, now, renderer } = input;
  const settings = settingsOf(record);
  const levels = settingsLevelsOf(record);
  const view = rosterOf(record, meta);
  const { teamCount } = view.capacity;
  const plan = planLayout(teamCount, levels).chosen;
  const checkin = meta.phase === 'checkin';
  const open = signUpOpen(meta, now);
  const title = plainName(record.name, MAX_NAME_LENGTH);
  const status = !open ? 'STARTING' : checkin ? 'CHECK-IN OPEN' : 'REGISTRATION OPEN';
  const hint = registrationHint(view, settings, checkin);
  const layoutPreview = plan
    ? formatLayoutPreview(plan, teamCount).replace('->', '·')
    : `At least ${plural(settings.minTeams, 'team')}${settings.teamSize === 1 ? '' : ` of ${settings.teamSize}`} ${settings.minTeams === 1 ? 'is' : 'are'} needed`;

  const premade = settings.teamSize > 1 && runSettingsOf(settings).premadeTeams;
  const teamNameOf = (playerId: string): string => {
    const team = premade ? teamOfPlayer(meta, playerId) : null;
    return team ? plainName(team.name, MAX_TEAM_NAME) : '';
  };
  const row = (enrolment: { playerId: string; checkedInAt?: number }): [string, boolean, string] => [
    enrolment.playerId,
    checkin && enrolment.checkedInAt != null,
    teamNameOf(enrolment.playerId),
  ];
  const enrolled = view.enrolled.map(row);
  const teams = (premade ? allTeams(meta) : []).map((team) => ({
    name: plainName(team.name, MAX_TEAM_NAME),
    members: membersOf(meta, team.id).map(({ playerId }) => playerId),
  }));
  const waitlist = view.waitlist.map(row);
  const time: TimeLabelInput = { timeZone: meta.timezone, now, startAt: meta.startAt };

  return {
    kind: checkin ? 'checkin' : 'registration',
    key: keyOf([
      title,
      status,
      hint,
      layoutPreview,
      enrolled,
      waitlist,
      teams,
      plan && [plan.format, plan.rounds, plan.teamCount],
      meta.startAt,
      ...(graceMinutesOf(meta) > 0 ? [closesAt(meta)] : []),
      checkin ? null : meta.checkinOpensAt,
      meta.timezone,
    ]),
    render: async () => {
      const names = await input.namesOf([...enrolled, ...waitlist].map(([playerId]) => playerId));
      const entry = ([playerId, checkedIn, team]: [string, boolean, string]): RegistrationEntry => ({
        name: plainName(names.get(playerId) ?? UNKNOWN_PLAYER, PLAYER_NAME_LENGTH),
        ...(checkin
          ? { checkedIn, detail: `${checkedIn ? 'checked in' : 'not checked in yet'}${team ? ` · ${team}` : ''}` }
          : team
            ? { detail: `Team ${team}` }
            : {}),
      });
      const footerNote = checkin
        ? `who has not checked in ${drawnWhen(meta)} is out`
        : settings.teamSize > 1
          ? premade
            ? `${settings.teamSize > 2 ? 'short teams are filled' : 'complete teams stay together'}, the rest is drafted ${drawnWhen(meta)}`
            : `teams of ${settings.teamSize} are drafted ${drawnWhen(meta)}`
          : undefined;
      const list = await renderer.registration({
        title,
        status,
        layoutPreview,
        ...(teams.length > 0
          ? {
              teams: teams.map(({ name, members }) => ({
                name,
                detail: withCount(
                  members.map((id) => plainName(names.get(id) ?? UNKNOWN_PLAYER, PLAYER_NAME_LENGTH)).join(' & '),
                  members.length,
                  settings.teamSize,
                ),
              })),
            }
          : {}),
        enrolledTitle: 'ENROLLED PLAYERS',
        enrolled: enrolled.map(entry),
        waitlist: waitlist.map(entry),
        hint,
        ...buildTimeLabels({
          ...time,
          ...(checkin ? {} : { checkinOpensAt: meta.checkinOpensAt }),
          ...(graceMinutesOf(meta) > 0 ? { checkinClosesAt: closesAt(meta) } : {}),
          ...(footerNote ? { footerNote } : {}),
        }).registration,
      });
      if (!list) return null;
      const all = files('sign-ups', [list]);
      if (plan) {
        const bracket = await renderer.plan(
          planDataFrom(plan, {
            title,
            status,
            finalBestOf: resolveSettings(levels, { stage: 'final' }).bestOf,
            labels: buildTimeLabels({
              ...time,
              roundStarts: { 1: { at: closesAt(meta), estimated: false } },
              expectedEnd: closesAt(meta) + plan.estimatedMinutes * MINUTE,
              footerNote: 'the bracket follows the number of teams that are signed up',
            }).labels,
          }),
        );
        // The list alone is better than nothing.
        if (bracket) all.push(...files('planned-bracket', bracket));
      }
      return checked(all);
    },
  };
}

export interface OverviewImageInput {
  record: TournamentRecord;
  meta: ServiceMeta;
  state: TournamentState;
  now: number;
  renderer: TournamentImageRenderer;
}

/** From the start on: the bracket with its results, the standings and the final. */
export function overviewImages(input: OverviewImageInput): ImageSet {
  const { meta, state, now, renderer } = input;
  const over = getPhase(state) === 'completed';
  const schedule = getSchedule(state, now);
  const times = schedule ? timesFromSchedule(schedule) : {};
  const time: TimeLabelInput = {
    timeZone: meta.timezone,
    now,
    startAt: graceMinutesOf(meta) > 0 ? meta.startAt : (meta.run?.startedAt ?? meta.startAt),
    ...times,
  };

  const fixed = (start: StartTime | undefined): start is StartTime =>
    start !== undefined && (typeof start === 'number' || !start.estimated);
  const { footer: _footer, ...fixedLabels } = buildTimeLabels({
    ...time,
    roundStarts: Object.fromEntries(Object.entries(times.roundStarts ?? {}).filter(([, start]) => fixed(start))),
    finalStart: fixed(times.finalStart) ? times.finalStart : undefined,
    expectedEnd: undefined,
  }).labels;

  return {
    kind: over ? 'completed' : 'overview',
    key: keyOf(buildViewModel(state, { now, labels: fixedLabels })),
    ...(schedule && !over ? { estimate: schedule.estimatedEnd } : {}),
    render: async () => {
      const pages = await renderer.tournament(state, { now, labels: buildTimeLabels(time).labels });
      return pages && checked(files('tournament', pages));
    },
  };
}
