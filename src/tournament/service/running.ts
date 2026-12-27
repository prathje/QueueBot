/**
 * The pure parts of running a tournament: who is in when check-in closes, how teams and channels are named, which
 * maps a game is played on, and the settings the Discord layer reads out of the core's `extra` bag. No Discord, no
 * store, no clock.
 */
import type { GamemodeConfig } from '../../types';
import { MAX_TEAM_NAME_LENGTH } from '../commands';
import { draftTeams } from '../draft';
import { plainName } from '../format';
import { getPhase, nextActionFor } from '../queries';
import { createRng, mixSeed } from '../rng';
import type { TournamentRecord } from '../storage/types';
import type { EncounterState, TeamInit, TournamentSettings, TournamentState } from '../types';
import { activeEnrolments, CapacityRules, KeptTeam, placesOf, Roster } from './enrolment';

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
  /** A game decided in less than this many minutes is flagged in the council channel. 0 flags none. */
  suspiciousGameMinutes: number;
  /** A team is withdrawn after this many missed ready-ups, see missedReadyUps. */
  maxMissedReadyUps: number;
  /** The encounter of a team with an open place waits this long for the council, see short_teams.ts. */
  shortTeamWaitMinutes: number;
  /** The players can enter the score of a game for this long after its result, while its channel is there. 0: not at all. */
  scoreEntryMinutes: number;
  /** No score is higher than this, whoever enters it. null: there is no maximum but MAX_SCORE. */
  maxGameScore: number | null;
  /** The start is postponed when the players had less than this many minutes of check-in (the bot was down). */
  minCheckinMinutes: number;
  /** Players can form teams before the start; off: everybody is drafted. */
  premadeTeams: boolean;
  /** The players propose the maps and vote on them; off: the pool of the queue. */
  mapVoting: boolean;
  /** So many of the maps with the most votes are played. */
  mapPoolSize: number;
  /** With fewer maps that have votes the pool of the queue is played. */
  minVotedMaps: number;
  /** The players elect members of the council. */
  councilElection: boolean;
  councilSeats: number;
  /** A candidate needs this many votes for a seat. */
  councilMinVotes: number;
}

export const DEFAULT_RUN_SETTINGS: Readonly<RunSettings> = Object.freeze({
  onReadyTimeout: 'forfeit',
  voteGraceMinutes: 5,
  suspiciousGameMinutes: 3,
  maxMissedReadyUps: 2,
  shortTeamWaitMinutes: 5,
  scoreEntryMinutes: 2,
  maxGameScore: null,
  minCheckinMinutes: 10,
  premadeTeams: true,
  mapVoting: true,
  mapPoolSize: 5,
  minVotedMaps: 3,
  councilElection: true,
  councilSeats: 3,
  councilMinVotes: 3,
});

export const MAX_MAP_POOL = 15;
export const MAX_COUNCIL_SEATS = 9;
export const MAX_COUNCIL_MIN_VOTES = 50;
/** Four digits: what the form takes and the tables and pictures have room for, also without a `maxGameScore`. */
export const MAX_SCORE = 9999;

/** The most minutes a setting can ask for: a day. */
const MAX_MINUTES = 24 * 60;

type MinuteSetting =
  | 'voteGraceMinutes'
  | 'suspiciousGameMinutes'
  | 'minCheckinMinutes'
  | 'shortTeamWaitMinutes'
  | 'scoreEntryMinutes';

/** The run settings out of `settings.extra`; anything missing or unusable is the default. */
export function runSettingsOf(settings: Pick<TournamentSettings, 'extra'>): RunSettings {
  const extra = settings.extra ?? {};
  const rule = extra.onReadyTimeout;
  const minutes = (key: MinuteSetting): number => {
    const value = extra[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_MINUTES
      ? value
      : DEFAULT_RUN_SETTINGS[key];
  };
  const missed = extra.maxMissedReadyUps;
  const flag = (key: 'premadeTeams' | 'mapVoting' | 'councilElection'): boolean => {
    const value = extra[key];
    return typeof value === 'boolean' ? value : DEFAULT_RUN_SETTINGS[key];
  };
  const count = <K extends 'mapPoolSize' | 'minVotedMaps' | 'councilSeats' | 'councilMinVotes' | 'maxGameScore'>(
    key: K,
    most: number,
  ): number | RunSettings[K] => {
    const value = extra[key];
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= most
      ? value
      : DEFAULT_RUN_SETTINGS[key];
  };
  return {
    onReadyTimeout: rule === 'council' || rule === 'forfeit' ? rule : DEFAULT_RUN_SETTINGS.onReadyTimeout,
    voteGraceMinutes: minutes('voteGraceMinutes'),
    suspiciousGameMinutes: minutes('suspiciousGameMinutes'),
    maxMissedReadyUps:
      typeof missed === 'number' && Number.isInteger(missed) && missed >= 1
        ? missed
        : DEFAULT_RUN_SETTINGS.maxMissedReadyUps,
    shortTeamWaitMinutes: minutes('shortTeamWaitMinutes'),
    scoreEntryMinutes: minutes('scoreEntryMinutes'),
    maxGameScore: count('maxGameScore', MAX_SCORE),
    minCheckinMinutes: minutes('minCheckinMinutes'),
    premadeTeams: flag('premadeTeams'),
    mapVoting: flag('mapVoting'),
    mapPoolSize: count('mapPoolSize', MAX_MAP_POOL),
    minVotedMaps: count('minVotedMaps', MAX_MAP_POOL),
    councilElection: flag('councilElection'),
    councilSeats: count('councilSeats', MAX_COUNCIL_SEATS),
    councilMinVotes: count('councilMinVotes', MAX_COUNCIL_MIN_VOTES),
  };
}

/** A result is in the log a moment after its match has ended; what closes with the channel is closed by then. */
const SCORE_WINDOW_TOLERANCE_MS = 1000;

/**
 * Until when the players of the main stage can enter scores: the final is not paired before. From the log alone, so it
 * ends by itself, also when the match channels are gone (after a restart). 0: there is nothing to wait for.
 */
export function scoresOpenUntil(state: TournamentState): number {
  const ends = Object.values(state.encounters).flatMap((encounter) => {
    if (encounter.stage !== 'main') return [];
    return encounter.games.flatMap(({ matchId, result, settings }) => {
      const minutes = runSettingsOf(settings ?? encounter.settings).scoreEntryMinutes;
      if (!matchId || !result || minutes === 0) return [];
      return [result.reportedAt + minutes * 60_000 - SCORE_WINDOW_TOLERANCE_MS];
    });
  });
  return Math.max(0, ...ends);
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
  /** Checked in, but not a member of the server any more: dropped, a no-show. */
  gone: string[];
  /** The premade teams that stay together, with their players who are here; the draft fills up those that are short. */
  teams: KeptTeam[];
  teamCount: number;
  /** Whether there are enough teams to play. */
  canStart: boolean;
}

/**
 * Who plays when check-in closes. Only who checked in counts, in sign-up order whether they were on the list or
 * the waitlist: the first complete teams' worth of them is admitted (at most `maxTeams` teams), the rest is on
 * standby (see placesOf for the premade teams). Everybody else who was signed up is dropped, and so is who `left` the server since they checked in.
 */
export function closeCheckIn(
  roster: Roster,
  rules: CapacityRules,
  left: ReadonlySet<string> = new Set(),
): CheckInOutcome {
  const active = activeEnrolments(roster);
  const confirmed = active.filter((enrolment) => enrolment.checkedInAt != null).map((enrolment) => enrolment.playerId);
  const present = active.filter((enrolment) => enrolment.checkedInAt != null && !left.has(enrolment.playerId));
  const dropped = active.filter((enrolment) => enrolment.checkedInAt == null).map((enrolment) => enrolment.playerId);
  const { admitted, teams } = placesOf(present, rules);
  const teamCount = admitted.length / Math.max(1, rules.teamSize);
  return {
    admitted: admitted.map((enrolment) => enrolment.playerId),
    standby: present.filter((enrolment) => !admitted.includes(enrolment)).map((enrolment) => enrolment.playerId),
    teams,
    dropped,
    gone: confirmed.filter((playerId) => left.has(playerId)),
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
  /** Premade teams that stay together, filled up if they are short; their players are among `players`. */
  premade?: ReadonlyArray<{ id: string; name: string; players: readonly string[] }>;
}

/** Mixed into the tournament seed so that the draft does not share its random numbers with the pairings. */
const DRAFT_SALT = 0x0d4af7;

/**
 * The teams of a tournament: premade ones as they are (or filled up, under their own name), the other players drafted
 * with the core's `draftTeams` ('fair' by rating or 'random'), deterministic from the seed, named after their players. Two teams never get the same name.
 *
 * Seeding: all teams stand in one list, by the sum of the ratings of their players, whether they were drafted or not. A
 * strong premade team is therefore a high seed and meets the other high seeds as late as they meet each other; it has
 * no advantage over a drafted team of the same strength, and no handicap. The draft makes the drafted teams even among
 * themselves, not against the premade ones. Without ratings (a random draft) the seeds are drawn for all of them.
 */
export function buildTeams(request: DraftRequest): TeamInit[] {
  const premade = request.premade ?? [];
  const together = new Set(premade.flatMap((team) => team.players));
  const player = (id: string) => ({ id, ordinal: request.ordinals.get(id) ?? null });
  const drafted = draftTeams({
    premadeTeams: premade.map(({ id, name, players }) => ({ id, name, players: players.map(player) })),
    freeAgents: request.players.filter((id) => !together.has(id)).map(player),
    teamSize: request.settings.teamSize,
    method: request.settings.draftMethod,
    rng: createRng(mixSeed(request.seed, DRAFT_SALT)),
    ...(request.defaultOrdinal !== undefined ? { defaultOrdinal: request.defaultOrdinal } : {}),
  });
  // Premade teams first: they keep their names, and a drafted team that would have the same gets a number.
  const taken = new Set<string>();
  const unique = (base: string): string => {
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) {
      const suffix = ` (${n})`;
      name = cutUnits(base, MAX_TEAM_NAME_LENGTH - suffix.length) + suffix;
    }
    taken.add(name.toLowerCase());
    return name;
  };
  const chosen = new Map(premade.map(({ id, name }) => [id, unique(name)]));
  return drafted.teams.map((team) => {
    const names = team.players.map((id) => request.names.get(id) ?? '');
    return { ...team, name: chosen.get(team.id) ?? unique(teamNameOf(names, team.name)) };
  });
}

/** Everybody who takes part right now: the players of the teams that are still in, and the standby players. */
export function participantsOf(state: TournamentState): string[] {
  return [...state.teams.filter((team) => !team.withdrawn).flatMap((team) => team.players), ...state.standby];
}

/**
 * Whether the standby players wait for a place. Only while the main stage is played: nobody is held back for the final.
 * The council can still put one of them into a team then.
 */
export function standbyInUse(state: TournamentState): boolean {
  const phase = getPhase(state);
  return phase !== 'final' && phase !== 'completed' && phase !== 'cancelled';
}

/** Whether this player still has something to play (or to wait for) in the tournament. */
export function hasSomethingLeft(state: TournamentState, playerId: string): boolean {
  if (state.standby.includes(playerId)) return standbyInUse(state);
  const action = nextActionFor(state, playerId).kind;
  return action !== 'finished' && action !== 'withdrawn' && action !== 'notEnrolled' && action !== 'cancelled';
}

/**
 * Who is kept out of the queues: the participants who still have something to play or to wait for. During the final
 * that is only the finalists. When the main stage opens again (the council took a result back) it is everybody again.
 */
export function queueBlockedOf(state: TournamentState): string[] {
  return participantsOf(state).filter((playerId) => hasSomethingLeft(state, playerId));
}

/**
 * Whether the votes of a match can still decide it. Strictly more than half of ALL players have to agree (see
 * evaluateVotes); who left during the game keeps the vote they cast but casts no other.
 */
export function canStillBeDecided(
  votes: { team1: readonly string[]; team2: readonly string[] },
  players: readonly string[],
  retired: readonly string[],
): boolean {
  const free = players.filter((id) => !retired.includes(id)).length;
  const most = [votes.team1, votes.team2].map((side) => free + side.filter((id) => retired.includes(id)).length);
  return Math.max(...most) > players.length / 2;
}

/** "7 min 12 s", "45 s". */
export function gameDurationText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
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

/** Every map of the gamemode, those of the queue with the same team size first. The players can propose these. */
export function knownMapsOf(gamemode: Pick<GamemodeConfig, 'queues'>, teamSize: number): string[] {
  const all = gamemode.queues.flatMap((queue) => queue.mapPool);
  // A name longer than a menu can carry could not be picked.
  return [...new Set([...mapPoolFor(gamemode, teamSize), ...all])].filter((map) => map !== '' && map.length <= 100);
}

/**
 * The maps a tournament game is played on unless the players chose others: the pool of the gamemode's queue with the same team size; without such a
 * queue the union of all the gamemode's pools, in the order of the queues.
 */
export function mapPoolFor(gamemode: Pick<GamemodeConfig, 'queues'>, teamSize: number): string[] {
  const sameSize = gamemode.queues.find((queue) => queue.playerCount === teamSize * 2);
  const pool = sameSize ? sameSize.mapPool : gamemode.queues.flatMap((queue) => queue.mapPool);
  return [...new Set(pool)];
}
