/**
 * The service-level data of a tournament: what the Discord layer has to know across restarts and what the pure
 * core does not hold. It is the `meta` object of the TournamentStore, replaced as a whole under the store's
 * optimistic `metaVersion` (see TournamentService.mutate).
 *
 * The layout is versioned in `v`. Rules for changing it:
 *  - a new OPTIONAL top-level key (the later stages add e.g. `checkin`, `draft`, `encounters`, `polls`) needs no
 *    new version: `parseMeta` keeps keys it does not know, so an older layout simply does not have the key;
 *  - changing the meaning or shape of an existing key needs `v + 1` and a step in MIGRATIONS that turns the old
 *    layout into the new one. Migrations run when a tournament is loaded, the result is written with the next
 *    change of the meta;
 *  - a `v` this code does not know (written by a newer bot) is refused: the tournament is left alone.
 */
import type { TournamentMeta } from '../storage/types';
import type { SettingsOverrides } from '../types';
import type { CouncilEffect } from './effects';
import type { Enrolment, Roster } from './enrolment';
import type { Election } from './election';
import type { MapVote } from './map_vote';
import type { SimsMeta } from './sims';
import type { SizeMeta } from './team_size';
import type { PremadeTeam, TeamsMeta } from './teams';
import { DEFAULT_TIMEZONE } from './time';

export const META_VERSION = 1;

/**
 * registration -> checkin -> running -> completed | cancelled (cancelled is reachable from every phase before
 * completed). When check-in closes (see closesAt) the tournament is running, or cancelled for too few teams.
 */
export type ServicePhase = 'registration' | 'checkin' | 'running' | 'completed' | 'cancelled';

export const SERVICE_PHASES: readonly ServicePhase[] = ['registration', 'checkin', 'running', 'completed', 'cancelled'];

/** Ids of the channels a tournament uses. After creation the bot finds them by these ids only. */
export interface TournamentChannelIds {
  /** `<gamemodeId>-weekly`: the status message and the announcements. */
  weeklyChannelId: string;
  /** `<gamemodeId>-weekly-council`: who sees it is the council. */
  councilChannelId: string;
  loungeVoiceId: string;
  councilVoiceId: string;
  /** `<gamemodeId>-lfg`, null for a gamemode without a ping role. */
  lfgChannelId: string | null;
  /** The temporary category for the match channels of this tournament (stage 2), null while there is none. */
  matchCategoryId: string | null;
  /** More of those, while a round has more matches than fit into one category (Discord: 50 channels). */
  extraMatchCategoryIds?: string[];
}

/** Every match category of the tournament, in the order they were created. */
export const matchCategoryIds = (channels: TournamentChannelIds): string[] => [
  ...(channels.matchCategoryId ? [channels.matchCategoryId] : []),
  ...(channels.extraMatchCategoryIds ?? []),
];

/**
 * How long the players really could check in, see TournamentService.realCheckinMs. Absent before check-in opens (and
 * in a tournament whose check-in was opened by a bot that did not record it: that one is never postponed).
 */
export interface CheckinRecord {
  /** When the bot opened check-in, which is later than `checkinOpensAt` when it was down at that time. */
  openedAt: number;
  /** The last time the bot is known to have been there while check-in was open (written once a minute). */
  seenAt: number;
  /** How long it was away since `openedAt`. */
  downMs: number;
  /** An administrator chose to start after this many minutes: no more check-in than that is owed to the players. */
  shortenedTo?: number;
  /** Since when the matches of the voters cannot be counted; about this start only if not from before closesAt(). */
  countFailedAt?: number;
  /** How often the start was postponed because the bot had been down, see MAX_POSTPONEMENTS. */
  postponements?: number;
}

/**
 * One announcement, per channel it goes to: the id of the posted message, or null when the channel does not exist
 * (nothing to post). A key that is absent has not been posted yet: the tick posts it.
 */
export interface AnnouncementState {
  weeklyMessageId?: string | null;
  lfgMessageId?: string | null;
  /** The gamemode's results channel (the final ranking goes there too). */
  resultsMessageId?: string | null;
}

export type AnnouncementKind =
  | 'created'
  | 'checkin'
  | 'postponed1'
  | 'postponed2'
  | 'started'
  | 'completed'
  | 'cancelled';

/**
 * What the Discord layer keeps about a tournament that is being played (stage 2). Everything about the play itself
 * (teams, rounds, results, no-shows) is in the core's event log; this is only what Discord needs on top. Live
 * matches are deliberately not in here: a restart ends them all, and the runner creates new ones from the log.
 */
export interface RunMeta {
  startedAt: number;
  /** Display name of each participant when the teams were made. Texts use these: a rename does not rewrite them. */
  names: Record<string, string>;
  /**
   * The rounds that were announced in the weekly channel, by key (`r<round>`, or the id of the final's encounter):
   * the id of the post, or null when it could not be posted. A round is announced once.
   */
  announced: Record<string, string | null>;
  /** The maps the players chose. Absent: the pool of the queue. */
  mapPool?: string[];
  /** For which open place (the event since which it is open) of a team the council was asked who gets it, by team. */
  askedFor?: Record<string, string>;
  /** Set when the tournament is over: the finishing work (announcements, DMs, clean-up) is done once. */
  completion?: { at: number; playersNotified?: boolean };
}

export interface Cancellation {
  at: number;
  /** User id of the administrator, or 'system'. */
  by: string;
  reason: string;
  /** Whether the enrolled players have been told by DM. */
  playersNotified?: boolean;
  /** The phase it was in, for when the cancellation is undone. */
  from?: ServicePhase;
}

/** When a tournament starts, as the council can move it. */
export interface StartTimes {
  startAt: number;
  checkinOpensAt: number;
  checkinMinutes: number;
}

/**
 * A decision about something that is not in the core's log (before the start there are no teams yet, and a match is
 * nothing the core knows). Kept with what it takes to undo it.
 */
export interface CouncilAction {
  /** `m1`, `m2`, ...: the ids of the log's events start with `e`. */
  id: string;
  at: number;
  /** User id, or 'system' for what the bot decided. */
  by: string;
  type: 'removed' | 'readmitted' | 'startMoved' | 'restarted' | 'effect' | 'undo';
  reason?: string;
  /** What everybody may read about it. */
  publicNote?: string;
  /** removed / readmitted: the player, and their sign-up as it was before (null: they had none). */
  playerId?: string;
  enrolment?: Enrolment | null;
  /** removed: the premade team the player was in. */
  team?: PremadeTeam;
  /** effect, or the undo of one: what it did to what the players decide themselves. */
  effect?: CouncilEffect;
  /** startMoved. */
  before?: StartTimes;
  after?: StartTimes;
  /** A move of the start (or its undo) that closed check-in: who had checked in, for when it is undone. */
  checkins?: Record<string, number>;
  /** ... and what the players had voted for (map_vote.ts), which ends with check-in. */
  mapVotes?: Record<string, string[]>;
  /** An undo: who got back into a premade team with it. */
  joined?: string[];
  /** restarted: the game. */
  title?: string;
  /** undo: the action it takes back. */
  target?: string;
  /** The id of the undo that took this action back; absent while it stands. */
  undoneBy?: string;
}

/** What the council channel of a tournament holds, and the decisions outside the core's log (council.ts). */
export interface CouncilMeta {
  consoleMessageId?: string | null;
  /** So many events of the log were looked at for the audit posts. */
  audited?: number;
  /** The post about each decision, by its id; `undone` is what the post says. id null: there is none (any more). */
  posts?: Record<string, { id: string | null; undone?: boolean }>;
  actions?: CouncilAction[];
  /** Who had access to the council channel at the last look: `member:<id>` / `role:<id>`. */
  members?: string[];
  /** The council was told that players cannot be moved between voice channels. */
  voiceAlerted?: boolean;
  /** The final ranking was announced (and told by DM) once; a corrected one is announced as such. */
  completedBefore?: boolean;
}

export interface ServiceMetaV1 extends Roster {
  v: 1;
  phase: ServicePhase;
  /**
   * The advertised start: the time in every text, and what the poll was about. Players can still check in for
   * `graceMinutes` after it. Absolute times in epoch milliseconds. The tick compares them with the clock; no timer is
   * the truth.
   */
  startAt: number;
  /**
   * How long after `startAt` check-in closes, the teams are drawn and the first matches start. Absent in a tournament
   * from before there was such a time: there it is 0, everything happens at `startAt`.
   */
  graceMinutes?: number;
  /** The reminders that were sent, with the moment each was due, see reminders.ts. */
  reminded?: Record<string, number>;
  /** When the start was moved the last time. */
  timesSetAt?: number;
  /** When check-in opens: `startAt - checkinMinutes`. Stored so that it can be moved on its own. */
  checkinOpensAt: number;
  checkinMinutes: number;
  /**
   * How long before a start check-in opens, as the tournament was created. `checkinMinutes` is what it came to: more
   * or less than this when the start was moved while check-in was open. Absent in older ones: as `checkinMinutes`.
   */
  plannedCheckinMinutes?: number;
  /** The time zone the start was typed in; used to show wall-clock times in the debug summary. */
  timezone: string;
  /** User id of the administrator who created it, or 'system' for the weekly cycle. */
  createdBy: string;
  channels: TournamentChannelIds;
  /** The status message in the weekly channel, null until it is posted. */
  statusMessageId: string | null;
  announcements: Partial<Record<AnnouncementKind, AnnouncementState>>;
  cancellation?: Cancellation;
  /** Whether the players who are signed up were told by DM that check-in is open. */
  checkinNotified?: boolean;
  /** Present once check-in has opened. */
  checkin?: CheckinRecord;
  /** Present from the start of the play, see RunMeta. */
  run?: RunMeta;
  /**
   * The tournament's own settings with the changes of the council: a copy of what the core's log says, for everything
   * that works on the record alone (settingsLevelsOf). Absent until something was changed.
   */
  settings?: SettingsOverrides;
  /** What the council had decided about who may vote when it was created, see eligibility.ts. */
  voteRule?: number | null;
  /** See CouncilMeta. */
  council?: CouncilMeta;
  /** The premade teams, see teams.ts. Absent until somebody makes one. */
  premade?: TeamsMeta;
  /** What was decided about the size of the teams before the start, see team_size.ts. Absent: as in the settings. */
  size?: SizeMeta;
  /** The maps the players propose and vote for, see map_vote.ts. */
  mapVote?: MapVote;
  /** The council election, see election.ts. */
  election?: Election;
  /** Simulated players, see sims.ts. Absent in every tournament that never had any. */
  sims?: SimsMeta;
  // enrolments, nextSeq: see Roster.
}

export type ServiceMeta = ServiceMetaV1;

export const graceMinutesOf = (meta: Pick<ServiceMeta, 'graceMinutes'>): number => meta.graceMinutes ?? 0;

/** THE deadline before the play: sign-up and check-in close, the teams are drawn and the first matches start. */
export const closesAt = (meta: Pick<ServiceMeta, 'startAt' | 'graceMinutes'>): number =>
  meta.startAt + graceMinutesOf(meta) * 60_000;

export class MetaVersionError extends Error {
  constructor(readonly found: unknown) {
    super(`tournament meta has layout version ${JSON.stringify(found)}, this bot knows up to ${META_VERSION}`);
    this.name = 'MetaVersionError';
  }
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export const isSizeMeta = (value: unknown): value is SizeMeta =>
  isObject(value) &&
  (value.teamSize === undefined || (Number.isInteger(value.teamSize) && (value.teamSize as number) >= 1)) &&
  (value.mapSelection === undefined || (isObject(value.mapSelection) && typeof value.mapSelection.mode === 'string')) &&
  (value.last === undefined || isObject(value.last));

/**
 * `MIGRATIONS[n]` turns layout n into layout n + 1.
 *
 * 0 is a meta without `v`: what a tournament has that was created without the service (by a script, or by a test
 * of the store). It gets an empty roster and no Discord ids; its times have to be there already.
 */
export const MIGRATIONS: Record<number, (meta: Json) => Json> = {
  0: (meta) => {
    const startAt = isTime(meta.startAt) ? meta.startAt : 0;
    const checkinMinutes = isTime(meta.checkinMinutes) ? meta.checkinMinutes : 30;
    return {
      ...meta,
      v: 1,
      phase: typeof meta.phase === 'string' ? meta.phase : 'registration',
      startAt,
      checkinMinutes,
      checkinOpensAt: isTime(meta.checkinOpensAt) ? meta.checkinOpensAt : startAt - checkinMinutes * 60_000,
      timezone: typeof meta.timezone === 'string' ? meta.timezone : DEFAULT_TIMEZONE,
      createdBy: typeof meta.createdBy === 'string' ? meta.createdBy : 'system',
      enrolments: isObject(meta.enrolments) ? meta.enrolments : {},
      nextSeq: isTime(meta.nextSeq) ? meta.nextSeq : 0,
      channels: isObject(meta.channels) ? meta.channels : {},
      statusMessageId: typeof meta.statusMessageId === 'string' ? meta.statusMessageId : null,
      announcements: isObject(meta.announcements) ? meta.announcements : {},
    };
  },
};

function fail(what: string): never {
  throw new TypeError(`tournament meta is damaged: ${what}`);
}

/**
 * The stored meta as the current layout: migrated if it is older, checked, and a copy (changing it does not change
 * what was passed in). Keys this version does not know are kept. Throws MetaVersionError for a newer layout and a
 * TypeError for one that is damaged.
 */
export function parseMeta(stored: TournamentMeta): ServiceMeta {
  if (!isObject(stored)) fail('not an object');
  let meta = JSON.parse(JSON.stringify(stored)) as Json;
  let version = meta.v === undefined ? 0 : meta.v;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > META_VERSION) {
    throw new MetaVersionError(meta.v);
  }
  while (version < META_VERSION) {
    meta = MIGRATIONS[version](meta);
    version++;
  }

  if (!SERVICE_PHASES.includes(meta.phase as ServicePhase)) fail(`phase ${JSON.stringify(meta.phase)}`);
  if (!isTime(meta.startAt)) fail('startAt');
  if (!isTime(meta.checkinOpensAt)) fail('checkinOpensAt');
  if (!isTime(meta.checkinMinutes)) fail('checkinMinutes');
  if (!isObject(meta.enrolments)) fail('enrolments');
  if (!isTime(meta.nextSeq)) fail('nextSeq');
  if (!isObject(meta.channels)) fail('channels');
  if (!isObject(meta.announcements)) fail('announcements');
  for (const [playerId, enrolment] of Object.entries(meta.enrolments)) {
    if (!isObject(enrolment) || enrolment.playerId !== playerId || typeof enrolment.status !== 'string') {
      fail(`enrolment of ${playerId}`);
    }
  }
  const channels = meta.channels;
  meta.channels = {
    ...channels,
    lfgChannelId: typeof channels.lfgChannelId === 'string' ? channels.lfgChannelId : null,
    matchCategoryId: typeof channels.matchCategoryId === 'string' ? channels.matchCategoryId : null,
  };
  // Not needed for anything a tournament cannot go on without: what is damaged is dropped.
  if (meta.settings !== undefined && !isObject(meta.settings)) delete meta.settings;
  if (meta.council !== undefined && !isObject(meta.council)) delete meta.council;
  if (meta.premade !== undefined && !(isObject(meta.premade) && isObject(meta.premade.teams))) delete meta.premade;
  if (meta.mapVote !== undefined && !(isObject(meta.mapVote) && Array.isArray(meta.mapVote.proposals))) {
    delete meta.mapVote;
  }
  if (meta.election !== undefined && !(isObject(meta.election) && isObject(meta.election.candidates))) {
    delete meta.election;
  }
  if (meta.size !== undefined && !isSizeMeta(meta.size)) delete meta.size;
  if (meta.sims !== undefined && !(isObject(meta.sims) && isTime(meta.sims.gameSeconds))) delete meta.sims;
  if (meta.reminded !== undefined && !isObject(meta.reminded)) delete meta.reminded;
  if (meta.plannedCheckinMinutes !== undefined && !isTime(meta.plannedCheckinMinutes)) {
    delete meta.plannedCheckinMinutes;
  }
  if (meta.graceMinutes !== undefined && !(isTime(meta.graceMinutes) && meta.graceMinutes >= 0)) {
    delete meta.graceMinutes;
  }
  if (typeof meta.statusMessageId !== 'string') meta.statusMessageId = null;
  if (typeof meta.timezone !== 'string') meta.timezone = DEFAULT_TIMEZONE;
  if (typeof meta.createdBy !== 'string') meta.createdBy = 'system';
  return meta as unknown as ServiceMeta;
}

export interface NewMetaInput {
  startAt: number;
  checkinMinutes: number;
  /** Left out: 0, see ServiceMetaV1.graceMinutes. */
  graceMinutes?: number;
  timezone: string;
  createdBy: string;
  channels: TournamentChannelIds;
}

/** The meta of a tournament that has just been created: registration is open, nobody is signed up. */
export function newMeta(input: NewMetaInput): ServiceMeta {
  return {
    v: 1,
    phase: 'registration',
    startAt: input.startAt,
    checkinOpensAt: input.startAt - input.checkinMinutes * 60_000,
    checkinMinutes: input.checkinMinutes,
    plannedCheckinMinutes: input.checkinMinutes,
    ...(input.graceMinutes !== undefined ? { graceMinutes: input.graceMinutes } : {}),
    timezone: input.timezone,
    createdBy: input.createdBy,
    channels: { ...input.channels },
    statusMessageId: null,
    announcements: {},
    enrolments: {},
    nextSeq: 0,
  };
}

/** What the store takes. */
export const toStoredMeta = (meta: ServiceMeta): TournamentMeta => meta as unknown as TournamentMeta;

export const enrolmentOf = (meta: ServiceMeta, playerId: string): Enrolment | undefined =>
  Object.prototype.hasOwnProperty.call(meta.enrolments, playerId) ? meta.enrolments[playerId] : undefined;
