/**
 * The pure parts of running a tournament: who is in when check-in closes, how teams and channels are named, which
 * maps a game is played on, and the settings the Discord layer reads out of the core's `extra` bag. No Discord, no
 * store, no clock.
 */
import type { GamemodeConfig } from '../../types';
import { MAX_TEAM_NAME_LENGTH } from '../commands';
import { draftTeams } from '../draft';
import { plainName } from '../format';
import { createRng, mixSeed } from '../rng';
import type { TournamentRecord } from '../storage/types';
import type { EncounterState, TeamInit, TournamentSettings, TournamentState } from '../types';
import { activeEnrolments, CapacityRules, Roster } from './enrolment';

// --- settings of the Discord layer -------------------------------------------------------------------------------

/**
 * What happens when a tournament game is not readied up in time: 'forfeit' (the team with players who were not
 * ready forfeits the encounter, both teams if both have some) or 'council' (the game waits and the council decides).
 */
export type ReadyTimeoutRule = 'forfeit' | 'council';

/** The settings the core does not interpret; they live in `settings.extra`. */
export interface RunSettings {
  onReadyTimeout: ReadyTimeoutRule;
  /** Minutes after the map time limit before the council is told that a game has no result. */
  voteGraceMinutes: number;
}

export const DEFAULT_RUN_SETTINGS: Readonly<RunSettings> = Object.freeze({
  onReadyTimeout: 'forfeit',
  voteGraceMinutes: 15,
});

/** Longest grace a setting can ask for: a day. */
const MAX_VOTE_GRACE_MINUTES = 24 * 60;

/** The run settings out of `settings.extra`; anything missing or unusable is the default. */
export function runSettingsOf(settings: Pick<TournamentSettings, 'extra'>): RunSettings {
  const extra = settings.extra ?? {};
  const rule = extra.onReadyTimeout;
  const grace = extra.voteGraceMinutes;
  return {
    onReadyTimeout: rule === 'council' || rule === 'forfeit' ? rule : DEFAULT_RUN_SETTINGS.onReadyTimeout,
    voteGraceMinutes:
      typeof grace === 'number' && Number.isFinite(grace) && grace >= 0 && grace <= MAX_VOTE_GRACE_MINUTES
        ? grace
        : DEFAULT_RUN_SETTINGS.voteGraceMinutes,
  };
}

/** How long a game may run without a result before the council is told: the map time limit plus the grace. */
export function voteTimeoutMsOf(settings: TournamentSettings): number {
  const minutes = Math.max(1, settings.mapTimeLimitMinutes + runSettingsOf(settings).voteGraceMinutes);
  return Math.round(minutes * 60_000);
}

export function readyTimeoutMsOf(settings: TournamentSettings): number {
  return Math.max(1000, Math.round(settings.readyTimeoutSeconds * 1000));
}

/**
 * The text cut to at most `max` UTF-16 units (what Discord and the core's limits count), never in the middle of a
 * character outside the basic plane.
 */
export function cutUnits(text: string, max: number): string {
  let result = '';
  for (const character of text) {
    if (result.length + character.length > max) break;
    result += character;
  }
  return result;
}

// --- check-in ----------------------------------------------------------------------------------------------------

export interface CheckInOutcome {
  /** Checked in and part of a complete team, in list order: these are drafted. */
  admitted: string[];
  /** Checked in but without a complete team: standby substitutes, in list order. */
  standby: string[];
  /** Signed up (list or waitlist) but not checked in: dropped, a no-show. */
  dropped: string[];
  teamCount: number;
  /** Whether there are enough teams to play. */
  canStart: boolean;
}

/**
 * Who plays when check-in closes. Only who checked in counts, in sign-up order whether they were on the list or
 * the waitlist: the first complete teams' worth of them is admitted (at most `maxTeams` teams), the rest is on
 * standby. Everybody else who was signed up is dropped.
 */
export function closeCheckIn(roster: Roster, rules: CapacityRules): CheckInOutcome {
  const active = activeEnrolments(roster);
  const checkedIn = active.filter((enrolment) => enrolment.checkedInAt != null).map((enrolment) => enrolment.playerId);
  const dropped = active.filter((enrolment) => enrolment.checkedInAt == null).map((enrolment) => enrolment.playerId);
  const teamSize = Math.max(1, rules.teamSize);
  const teamCount = Math.min(Math.floor(checkedIn.length / teamSize), rules.maxTeams ?? Number.POSITIVE_INFINITY);
  const admitted = checkedIn.slice(0, teamCount * teamSize);
  return {
    admitted,
    standby: checkedIn.slice(admitted.length),
    dropped,
    teamCount,
    canStart: teamCount >= rules.minTeams,
  };
}

// --- teams -------------------------------------------------------------------------------------------------------

/** Longest part a single player contributes to a team name. */
const PLAYER_NAME_WIDTH = 24;

/**
 * The name of a team made of these players' display names: "Vex", "Vex & Lune", "Vex, Lune & Moth". Every name is
 * made safe for a table and a channel name (plainName), and the whole is cut to the core's limit.
 */
export function teamNameOf(playerNames: readonly string[], fallback: string): string {
  const names = playerNames.map((name) => plainName(name, PLAYER_NAME_WIDTH)).filter((name) => name !== '?');
  if (names.length === 0) return fallback;
  const joined = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
  return cutUnits(joined, MAX_TEAM_NAME_LENGTH);
}

export interface DraftRequest {
  /** The tournament's seed: the same players and ratings always give the same teams. */
  seed: number;
  settings: Pick<TournamentSettings, 'teamSize' | 'draftMethod'>;
  /** The admitted players in list order. */
  players: readonly string[];
  /** Rating ordinal per player; a player without one is a newcomer (`defaultOrdinal`). */
  ordinals: ReadonlyMap<string, number>;
  defaultOrdinal?: number;
  /** Display name per player, for the team names. */
  names: ReadonlyMap<string, string>;
}

/** Mixed into the tournament seed so that the draft does not share its random numbers with the pairings. */
const DRAFT_SALT = 0x0d4af7;

/**
 * The teams of a tournament of free agents: drafted with the core's `draftTeams` ('fair' by rating or 'random'),
 * deterministic from the seed, named after their players. Two teams never get the same name.
 *
 * Stage 4 (premade teams) passes them as `premadeTeams` here; everything after it takes teams as they come.
 */
export function buildTeams(request: DraftRequest): TeamInit[] {
  const drafted = draftTeams({
    premadeTeams: [],
    freeAgents: request.players.map((id) => ({ id, ordinal: request.ordinals.get(id) ?? null })),
    teamSize: request.settings.teamSize,
    method: request.settings.draftMethod,
    rng: createRng(mixSeed(request.seed, DRAFT_SALT)),
    ...(request.defaultOrdinal !== undefined ? { defaultOrdinal: request.defaultOrdinal } : {}),
  });
  const taken = new Set<string>();
  return drafted.teams.map((team) => {
    const base = teamNameOf(
      team.players.map((id) => request.names.get(id) ?? ''),
      team.name,
    );
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) {
      const suffix = ` (${n})`;
      name = cutUnits(base, MAX_TEAM_NAME_LENGTH - suffix.length) + suffix;
    }
    taken.add(name.toLowerCase());
    return { ...team, name };
  });
}

/** Everybody who takes part right now: the players of the teams that are still in, and the standby players. */
export function participantsOf(state: TournamentState): string[] {
  return [...state.teams.filter((team) => !team.withdrawn).flatMap((team) => team.players), ...state.standby];
}

// --- naming the matches ------------------------------------------------------------------------------------------

/** Where an encounter sits in the tournament: round 2 match 3, or the final. */
export interface EncounterPlace {
  /** null for the final. */
  round: number | null;
  /** 1-based number of the match within its round; 1 for the final. */
  match: number;
}

export function placeOf(state: TournamentState, encounter: EncounterState): EncounterPlace {
  if (encounter.round === null) return { round: null, match: 1 };
  const index = state.rounds[encounter.round - 1]?.encounterIds.indexOf(encounter.id) ?? -1;
  return { round: encounter.round, match: index < 0 ? 1 : index + 1 };
}

/** "Round 2 · Match 3" / "Final". */
export function placeText(place: EncounterPlace): string {
  return place.round === null ? 'Final' : `Round ${place.round} · Match ${place.match}`;
}

/** The short name of a tournament in channel names: "gCTF #12" for a weekly, the start of the name otherwise. */
export function shortTournamentName(
  record: Pick<TournamentRecord, 'name' | 'kind' | 'number'>,
  shortName: string,
): string {
  if (record.kind === 'weekly' && record.number !== undefined) return `${shortName} #${record.number}`;
  return plainName(record.name, 20);
}

export interface MatchNames {
  /** Title of the match embed: "Test Cup · Round 1 · Match 2 · Game 2/3". */
  title: string;
  /** `<slug>-r<round>-m<n>` or `<slug>-final`. */
  textChannel: string;
  /** "<short> R<round> M<n> <team name>" for team A and team B. */
  voiceChannels: [string, string];
}

const cut = cutUnits;

export function matchNamesOf(input: {
  record: Pick<TournamentRecord, 'name' | 'slug' | 'kind' | 'number'>;
  shortName: string;
  place: EncounterPlace;
  teamNames: [string, string];
  gameNumber: number;
  bestOf: number;
}): MatchNames {
  const { record, place, teamNames, gameNumber, bestOf } = input;
  const short = shortTournamentName(record, input.shortName);
  const where = place.round === null ? 'Final' : `R${place.round} M${place.match}`;
  const suffix = place.round === null ? 'final' : `r${place.round}-m${place.match}`;
  const game = bestOf > 1 ? ` · Game ${gameNumber}/${bestOf}` : '';
  return {
    title: cut(`${plainName(record.name, 60)} · ${placeText(place)}${game}`, 250),
    textChannel: `${cut(record.slug, 60)}-${suffix}`,
    voiceChannels: [
      cut(`${short} ${where} ${plainName(teamNames[0], 40)}`, 100),
      cut(`${short} ${where} ${plainName(teamNames[1], 40)}`, 100),
    ],
  };
}

// --- maps --------------------------------------------------------------------------------------------------------

/**
 * The maps a tournament game is played on: the pool of the gamemode's queue with the same team size; without such a
 * queue the union of all the gamemode's pools, in the order of the queues.
 */
export function mapPoolFor(gamemode: Pick<GamemodeConfig, 'queues'>, teamSize: number): string[] {
  const sameSize = gamemode.queues.find((queue) => queue.playerCount === teamSize * 2);
  const pool = sameSize ? sameSize.mapPool : gamemode.queues.flatMap((queue) => queue.mapPool);
  return [...new Set(pool)];
}
