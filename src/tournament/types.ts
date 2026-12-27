/**
 * Types of the tournament core. Everything here is plain JSON data: no Dates, Maps, Sets or class instances, so a
 * state (or just its event log) can be stored in MongoDB and loaded again.
 */

export type TeamId = string;
export type PlayerId = string;
export type EncounterId = string;
export type EventId = string;

/** Milliseconds since the epoch. Always injected by the caller, the core never reads a clock. */
export type Timestamp = number;

/** Returns a number in [0, 1). The core never calls Math.random. */
export type Rng = () => number;

export type DraftMethod = 'fair' | 'random';
export type Format = 'roundRobin' | 'swiss';
/** 'main' is the round robin / Swiss stage, 'final' the final between its top two. */
export type Stage = 'main' | 'final';
export type EncounterKind = 'regular' | 'final';
export type Side = 'A' | 'B';
/** Result of one game. 'draw' is only possible where the `allowDraws` setting is on. */
export type GameWinner = Side | 'draw';
/**
 * What happens when a game ends level at the time limit.
 * - 'overtime': sudden death / overtime is played outside the core, a report must name a winner.
 * - 'higherSeed': a report without a winner that is flagged as a draw goes to the better seeded team.
 */
export type DrawRule = 'overtime' | 'higherSeed';

/** Opaque for the core, only carried along to whoever runs the matches. */
export interface MapSelection {
  mode: 'random' | 'ban' | 'vote';
  [key: string]: unknown;
}

export interface TournamentSettings {
  teamSize: number;
  minTeams: number;
  /** No limit when absent. */
  maxTeams?: number;
  /** Limited game servers: at most this many encounters at the same time. No limit when absent. */
  maxParallelEncounters?: number;
  mapTimeLimitMinutes: number;
  breakMinutes: number;
  /** Allowance per encounter for ready-up, joining the server and map selection. */
  overheadMinutes: number;
  bestOf: number;
  maxDurationMinutes: number;
  /**
   * Rounds of a Swiss main stage (a round robin has as many as it needs). 'auto': one more than the minimum,
   * ceil(log2(teams)) + 1, reduced to the minimum if the time cap would be exceeded. A number is taken as it is,
   * whatever the cap says (the plan is flagged `overCap` then), limited to one less than a full round robin.
   */
  swissRounds: 'auto' | number;
  draftMethod: DraftMethod;
  mapSelection: MapSelection;
  autoMoveVoice: boolean;
  autoEnrollVoters: boolean;
  /** false for test tournaments: results do not touch the ratings. */
  rated: boolean;
  readyTimeoutSeconds: number;
  drawRule: DrawRule;
  /**
   * Whether a game may be reported as a draw. Off by default: sudden death is part of the game, so a game always
   * has a winner. When on, a drawn game is half a game for each side: a best-of-N goes to the team with more than
   * N/2 game points, and is itself drawn when both are level after all N games; a drawn encounter is half a point
   * for both teams in the standings. Games of the final can never be drawn.
   */
  allowDraws: boolean;
  /** Open bag for settings the core does not interpret. Merged key by key through the levels. */
  extra: Record<string, unknown>;
}

/** A partial change. `null` removes an optional setting (maxTeams, maxParallelEncounters); elsewhere it is ignored. */
export type SettingsPatch = { [K in keyof TournamentSettings]?: TournamentSettings[K] | null };

/** The settings one level (gamemode or tournament) overrides, per scope. */
export interface SettingsOverrides {
  base?: SettingsPatch;
  stage?: Partial<Record<Stage, SettingsPatch>>;
  kind?: Partial<Record<EncounterKind, SettingsPatch>>;
}

export interface SettingsLevels {
  gamemode?: SettingsOverrides;
  tournament?: SettingsOverrides;
}

export interface SettingsScope {
  stage?: Stage;
  kind?: EncounterKind;
}

export type SettingsTarget =
  | { level: 'base' }
  | { level: 'stage'; stage: Stage }
  | { level: 'kind'; kind: EncounterKind };

// ---------------------------------------------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------------------------------------------

export interface LayoutPlan {
  format: Format;
  /** Rounds of the main stage (the final comes on top). */
  rounds: number;
  teamCount: number;
  estimatedMinutes: number;
  capMinutes: number;
  /** true when not even the smallest sensible layout fits the time cap. */
  overCap: boolean;
  breakdown: {
    encountersPerRound: number;
    /** A round is played in this many waves when maxParallelEncounters is smaller than the encounters of a round. */
    wavesPerRound: number;
    roundMinutes: number;
    breakMinutes: number;
    finalMinutes: number;
  };
}

export interface LayoutCandidate {
  format: Format;
  rounds: number;
  estimatedMinutes: number;
  fitsCap: boolean;
  chosen: boolean;
  /** Why it was chosen or rejected, in plain words. */
  reason: string;
}

export interface LayoutResult {
  /** null when there are fewer teams than minTeams. */
  chosen: LayoutPlan | null;
  candidates: LayoutCandidate[];
  /** Set when `chosen` is null. */
  reason?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------------------------

export interface TournamentConfig {
  id: string;
  name: string;
  /** Seed of everything random the core does itself (sides of a Swiss pairing). */
  seed: number;
  /** Defaults of the gamemode. */
  gamemodeSettings?: SettingsOverrides;
  /** What the tournament starts with on top of the gamemode; changed later through settingsChanged events. */
  settings?: SettingsOverrides;
}

export interface TeamInit {
  id: TeamId;
  name: string;
  players: PlayerId[];
  /** Combined rating the seeding was done with. Informational. */
  rating: number;
  /** 1 is the strongest team. Seeds must be 1..n. */
  seed: number;
  premade?: boolean;
}

export interface TeamState {
  id: TeamId;
  name: string;
  players: PlayerId[];
  /** Players that were substituted out or withdrew. */
  formerPlayers: PlayerId[];
  rating: number;
  seed: number;
  premade: boolean;
  withdrawn: boolean;
  /** The event since which a player is missing. Absent: complete, or it never lost one. */
  shortSince?: { eventId: EventId; at: Timestamp };
}

export interface FrozenLayout {
  plan: LayoutPlan;
  /** The active teams at the freeze, by seed. The round robin schedule is derived from this order. */
  teamOrder: TeamId[];
}

export interface GameScore {
  a: number;
  b: number;
}

export interface GameResult {
  winner: GameWinner;
  score?: GameScore;
  drawAtTimeLimit?: boolean;
  reportedAt: Timestamp;
  /** Id of the gameOverridden event the current result comes from, if it was corrected. */
  overriddenBy?: EventId;
  /** Who entered the score, when a player did. The council's own word has none. */
  scoreBy?: { playerId: PlayerId; side: Side };
  /** The teams entered different scores: there is none unless the council sets it. */
  scoreDisputed?: true;
  /** Id of the scoreSet event that says what the score is (or that there is none). Players enter none after that. */
  scoreSetBy?: EventId;
}

export interface GameState {
  number: number;
  startedAt?: Timestamp;
  /** The settings this game actually ran with (map time limit, map selection, ...). */
  settings?: TournamentSettings;
  /** Id of the match that plays this game, if the caller passed one. */
  matchId?: string;
  result?: GameResult;
}

export interface ForfeitState {
  /** Who forfeits. 'both': nobody wins. */
  by: Side | 'both';
  cause: 'council' | 'withdrawal';
  eventId: EventId;
  at: Timestamp;
  reason?: string;
}

export interface EncounterState {
  id: EncounterId;
  stage: Stage;
  kind: EncounterKind;
  /** 1-based round of the main stage, null for the final. */
  round: number | null;
  teamA: TeamId;
  /** null: teamA has a bye. */
  teamB: TeamId | null;
  /** The settings the encounter was started with. bestOf never changes afterwards. */
  settings: TournamentSettings;
  games: GameState[];
  forfeit: ForfeitState | null;
}

export interface RoundState {
  number: number;
  encounterIds: EncounterId[];
  pairedAt: Timestamp;
  /** Not before this time (the break after the previous round). */
  scheduledStart: Timestamp;
}

export interface FinalState {
  encounterId: EncounterId;
  pairedAt: Timestamp;
  scheduledStart: Timestamp;
  /** Its first match was there: it stands from then on. Unknown (absent) in logs of an older bot. */
  startedAt?: Timestamp;
}

export type NoShowKind = 'missedCheckIn' | 'missedReadyUp' | 'midEventDrop' | 'other';

export interface NoShowRecord {
  eventId: EventId;
  at: Timestamp;
  kind: NoShowKind;
  teamId?: TeamId;
  playerId?: PlayerId;
  encounterId?: EncounterId;
  note?: string;
}

/** What a warning is about. So far only the final: it was played by teams that are not the top two any more. */
export type WarningKind = 'finalNotTopTwo';

/** The council has seen a warning and lets things stand. It covers exactly the situation it was given for. */
export interface Acknowledgement {
  eventId: EventId;
  at: Timestamp;
  warning: WarningKind;
  finalists: TeamId[];
  topTwo: TeamId[];
  reason?: string;
}

export type Phase =
  /** Teams are not finalised yet (enrolment and check-in happen outside the core). */
  | 'registration'
  /** Teams are drafted and seeded, the layout is still a preview. */
  | 'seeded'
  /**
   * Layout frozen, rounds of the main stage are being played. Also when an encounter of the main stage is open
   * again after the final was paired or played (a revert or an override reopened it).
   */
  | 'rounds'
  | 'final'
  | 'completed'
  /** Ended by the council without a ranking (cancelTournament). Reverting the cancellation brings it back. */
  | 'cancelled';

export interface SkippedEvent {
  eventId: EventId;
  code: string;
}

export interface TournamentState {
  config: TournamentConfig;
  /** Tournament level overrides as they are now. */
  settings: SettingsOverrides;
  /** By seed. */
  teams: TeamState[];
  /** Players without a team: substitutes. */
  standby: PlayerId[];
  layout: FrozenLayout | null;
  /** Swiss rounds added minus dropped after the freeze. */
  roundAdjust: number;
  rounds: RoundState[];
  final: FinalState | null;
  encounters: Record<EncounterId, EncounterState>;
  paused: { at: Timestamp; reason?: string } | null;
  /** Set while the tournament is cancelled. */
  cancelled: { at: Timestamp; eventId: EventId; reason?: string } | null;
  noShows: NoShowRecord[];
  /** Warnings the council has acknowledged, see getWarnings(). */
  acknowledgements: Acknowledgement[];
  /** Ids of events that are currently reverted. */
  reverted: EventId[];
  /** Events that no longer apply because an event they built on was reverted. They are kept in the log. */
  skipped: SkippedEvent[];
  /** The full log, including reverted events. The state is a pure function of config and this log. */
  events: TournamentEvent[];
}

// ---------------------------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------------------------

export type ActorRole = 'system' | 'council' | 'player';

export interface EventBase {
  id: EventId;
  at: Timestamp;
  /** Player id, council member id or 'system'. */
  actor: string;
  role: ActorRole;
  /**
   * The decision this event belongs to, when one decision needed several events (a player is replaced, and the no-show
   * is recorded): the id of its leading event. Whoever takes the decision back reverts all of them. The core only
   * carries it along.
   */
  group?: EventId;
  /** What the council wants everybody to read about this decision; `reason` is for the council. Only carried along. */
  publicNote?: string;
}

export interface PairedEncounter {
  id: EncounterId;
  teamA: TeamId;
  teamB: TeamId | null;
  settings: TournamentSettings;
}

export type EventBody =
  /** `settings`: what was decided about the size of the teams since the tournament was created. */
  | { type: 'teamsFinalised'; teams: TeamInit[]; standby: PlayerId[]; settings?: SettingsPatch }
  | { type: 'layoutFrozen'; plan: LayoutPlan; teamOrder: TeamId[] }
  | { type: 'roundPaired'; round: number; encounters: PairedEncounter[]; scheduledStart: Timestamp }
  | { type: 'finalPaired'; encounter: PairedEncounter; scheduledStart: Timestamp }
  /** The final is taken back before it started, because the main stage changed. It is paired again later. */
  | { type: 'finalUnpaired'; encounterId: EncounterId; reason?: string }
  /** The final has its first match. It is not taken back any more, whatever happens in the main stage. */
  | { type: 'finalStarted'; encounterId: EncounterId }
  | {
      type: 'gameStarted';
      encounterId: EncounterId;
      gameNumber: number;
      settings: TournamentSettings;
      matchId?: string;
    }
  | {
      type: 'gameReported';
      encounterId: EncounterId;
      gameNumber: number;
      winner: GameWinner;
      score?: GameScore;
      drawAtTimeLimit?: boolean;
      /** Why the council set it. */
      reason?: string;
    }
  | {
      type: 'gameOverridden';
      encounterId: EncounterId;
      gameNumber: number;
      winner: GameWinner;
      score?: GameScore;
      reason?: string;
    }
  /**
   * A player entered the score of a game whose winner is known (the actor; `side` is their team). null: another one
   * than the other team did, so there is none. Not a decision of the council, and nothing it takes back by an undo:
   * it sets or removes the score with scoreSet.
   */
  | { type: 'scoreEntered'; encounterId: EncounterId; gameNumber: number; side: Side; score: GameScore | null }
  /**
   * The council sets the score of a game, or removes it (null). Never says who won: `winner` is who had won when it was
   * set, and it does not apply to a game that somebody else has won. (Older logs have a gameOverridden for this.)
   */
  | {
      type: 'scoreSet';
      encounterId: EncounterId;
      gameNumber: number;
      winner: GameWinner;
      score: GameScore | null;
      reason?: string;
    }
  | { type: 'encounterForfeited'; encounterId: EncounterId; by: Side | 'both'; reason?: string }
  /** `shortOf`: only because this player left the team. It means nothing should it turn out that they were not in it. */
  | { type: 'teamWithdrawn'; teamId: TeamId; shortOf?: PlayerId; reason?: string }
  | { type: 'teamReinstated'; teamId: TeamId; reason?: string }
  /**
   * `from`: the team they left, null for none that was playing (they were on standby, or their team was out). What
   * became of that team was decided with it. Should it turn out that they were in another one, their place there is
   * filled like any other, see fillOpenPlaces.
   */
  | { type: 'playerWithdrawn'; playerId: PlayerId; from?: TeamId | null; reason?: string }
  /** `standby`: `in` was a standby player, and not somebody whom the council brought back out of a team they had left. */
  | { type: 'playerSubstituted'; teamId: TeamId; out: PlayerId; in: PlayerId; standby?: true; reason?: string }
  /** A former player of the team (withdrawn or substituted out) is back in it. */
  | { type: 'playerReinstated'; teamId: TeamId; playerId: PlayerId; reason?: string }
  /** A standby player gets a place that somebody has left. Nothing but the council does this. */
  | { type: 'placeFilled'; teamId: TeamId; playerId: PlayerId; reason?: string }
  /** Somebody who is in no team waits for a place, at the end of the standby list. */
  | { type: 'standbyAdded'; playerId: PlayerId; reason?: string }
  | { type: 'settingsChanged'; target: SettingsTarget; patch: SettingsPatch; reason?: string }
  | { type: 'swissRoundAdded'; reason?: string }
  | { type: 'swissRoundDropped'; reason?: string }
  | { type: 'paused'; reason?: string }
  | { type: 'resumed'; reason?: string }
  | { type: 'tournamentCancelled'; reason?: string }
  | {
      type: 'noShowRecorded';
      kind: NoShowKind;
      teamId?: TeamId;
      playerId?: PlayerId;
      encounterId?: EncounterId;
      note?: string;
    }
  | { type: 'warningAcknowledged'; warning: WarningKind; finalists: TeamId[]; topTwo: TeamId[]; reason?: string }
  /**
   * `placesStayOpen`: a place in a team that opens with this stays open until the council fills it. Without it (in logs
   * from before substitutions were left to the council) the next standby player gets it, or the team is out.
   */
  | { type: 'eventReverted'; targetId: EventId; placesStayOpen?: true; reason?: string };

export type TournamentEvent = EventBase & EventBody;
export type EventType = EventBody['type'];
export type EventOf<T extends EventType> = EventBase & Extract<EventBody, { type: T }>;

// ---------------------------------------------------------------------------------------------------------------
// Errors and results
// ---------------------------------------------------------------------------------------------------------------

export type ErrorCode =
  | 'notAllowed'
  | 'invalidInput'
  | 'invalidSettings'
  | 'settingLocked'
  | 'wrongPhase'
  | 'paused'
  | 'notPaused'
  | 'notEnoughTeams'
  | 'tooManyTeams'
  | 'unknownTeam'
  | 'unknownPlayer'
  | 'unknownEncounter'
  | 'unknownEvent'
  | 'duplicateEventId'
  | 'encounterIsBye'
  | 'encounterDecided'
  | 'alreadyForfeited'
  | 'gameOutOfOrder'
  | 'invalidGameNumber'
  | 'gameNotReported'
  | 'conflictingResult'
  | 'wrongMatch'
  | 'winnerRequired'
  | 'drawNotAllowed'
  | 'scoreContradictsWinner'
  | 'scoreSettled'
  | 'alreadyWithdrawn'
  | 'notWithdrawn'
  | 'notInSchedule'
  | 'playerNotInTeam'
  | 'playerAlreadyInTeam'
  | 'teamFull'
  | 'teamEmpty'
  | 'cancelled'
  | 'notSwiss'
  | 'roundLimit'
  | 'notRevertible'
  | 'alreadyReverted'
  | 'noWarning'
  | 'outOfSequence';

export interface TournamentError {
  code: ErrorCode;
  message: string;
}

/**
 * What a command returns: the events to append (possibly none, when the command changes nothing, e.g. a repeated
 * report), or a typed rejection. Commands never throw and never touch the state.
 */
export type CommandResult = { ok: true; events: TournamentEvent[] } | { ok: false; error: TournamentError };

export type ApplyResult = { ok: true; state: TournamentState } | { ok: false; error: TournamentError };

/** Who issues a command and when. */
export interface CommandContext {
  now: Timestamp;
  actor: string;
  role: ActorRole;
}
