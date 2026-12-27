import { encounterOutcome, nextGameNumber } from './encounter';
import { pairSwissRound, Pairing, roundRobinSchedule } from './pairing';
import { planLayout, roundRobinRounds } from './planning';
import {
  activeTeams,
  allEncounters,
  currentSettings,
  expectedFinalists,
  finalUntouched,
  formatOf,
  getPhase,
  getStandings,
  getWarnings,
  openEncounters,
  resultsPrint,
  settingsLevels,
  totalRounds,
} from './queries';
import { isRevertible, replay } from './reducer';
import { createRng, mixSeed } from './rng';
import { applySettingsPatch, validateSettingsPatch } from './settings';
import {
  CommandContext,
  CommandResult,
  EncounterId,
  EncounterState,
  ErrorCode,
  EventBody,
  EventId,
  GameScore,
  GameWinner,
  NoShowKind,
  PairedEncounter,
  PlayerId,
  SettingsPatch,
  SettingsTarget,
  Side,
  TeamId,
  TeamInit,
  Timestamp,
  TournamentEvent,
  TournamentSettings,
  TournamentState,
  WarningKind,
} from './types';
import { plural } from '../utils/text';

/*
 * Commands: the only way events should come into being. Each one checks the request against the current state
 * and returns the events to append (none when nothing changes) or a typed rejection. They never throw and never
 * modify the state; apply the returned events with applyEvents().
 *
 * Roles: 'council' may do everything. 'system' (the bot itself) runs the tournament: teams, layout, pairings,
 * games, no-shows. 'player' may only withdraw the own team or oneself.
 *
 * Once the council has cancelled the tournament, every command is refused with 'cancelled' except revertEvent
 * (reverting the cancellation continues the tournament where it was).
 */

const reject = (code: ErrorCode, message: string): CommandResult => ({ ok: false, error: { code, message } });
const NOTHING: CommandResult = { ok: true, events: [] };

/** Scores above this are refused: no game has them, and sums of absurd numbers break the standings. */
export const MAX_GAME_SCORE = 1_000_000;
/** Longest reason or note a command accepts; they are stored in the log for good. */
export const MAX_REASON_LENGTH = 1000;
export const MAX_TEAM_NAME_LENGTH = 100;

function emit(state: TournamentState, ctx: CommandContext, ...bodies: EventBody[]): CommandResult {
  // A cancelled tournament takes nothing but the revert that brings it back (or any other revert).
  if (state.cancelled && bodies.some((body) => body.type !== 'eventReverted')) {
    return reject('cancelled', 'the tournament was cancelled');
  }
  if (!Number.isFinite(ctx.now)) return reject('invalidInput', 'the time of a command must be a number');
  for (const body of bodies) {
    const text = 'reason' in body ? body.reason : 'note' in body ? body.note : undefined;
    if (text !== undefined && (typeof text !== 'string' || text.length > MAX_REASON_LENGTH)) {
      return reject('invalidInput', `a reason or note can have at most ${MAX_REASON_LENGTH} characters`);
    }
  }
  const events = bodies.map(
    (body, index) =>
      ({
        id: `e${state.events.length + index + 1}`,
        at: ctx.now,
        actor: ctx.actor,
        role: ctx.role,
        ...body,
      }) as TournamentEvent,
  );
  return { ok: true, events };
}

const isCouncil = (ctx: CommandContext): boolean => ctx.role === 'council';
const isOrganiser = (ctx: CommandContext): boolean => ctx.role === 'council' || ctx.role === 'system';
const COUNCIL_ONLY = reject('notAllowed', 'only the council can do this');
const ORGANISER_ONLY = reject('notAllowed', 'only the council or the bot can do this');

const sameScore = (a: GameScore | undefined, b: GameScore | undefined): boolean =>
  (a === undefined && b === undefined) || (a !== undefined && b !== undefined && a.a === b.a && a.b === b.b);

function checkScore(score: GameScore | undefined, winner: GameWinner, draw: boolean): CommandResult | null {
  if (score === undefined) return null;
  const valid = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value >= 0;
  if (!valid(score.a) || !valid(score.b)) return reject('invalidInput', 'scores must be whole numbers from 0');
  if (score.a > MAX_GAME_SCORE || score.b > MAX_GAME_SCORE) {
    return reject('invalidInput', `scores above ${MAX_GAME_SCORE} are not accepted`);
  }
  if (score.a === score.b) {
    return draw ? null : reject('scoreContradictsWinner', 'a level score needs the draw-at-time-limit flag');
  }
  if (winner === 'draw') return reject('scoreContradictsWinner', 'a drawn game has a level score');
  if (score.a > score.b !== (winner === 'A')) {
    return reject('scoreContradictsWinner', 'the winner has the lower score');
  }
  return null;
}

/** A game can only be drawn where the settings allow it, and never in the final: a final needs a winner. */
function checkDraw(encounter: EncounterState, settings: TournamentSettings): CommandResult | null {
  if (encounter.kind === 'final') return reject('drawNotAllowed', 'a game of the final cannot be drawn');
  if (!settings.allowDraws) return reject('drawNotAllowed', 'draws are not allowed (setting allowDraws)');
  return null;
}

/** The settings a game of this encounter gets if it starts now: the current ones, with the encounter's bestOf. */
export function gameSettings(state: TournamentState, encounter: EncounterState): TournamentSettings {
  const current = currentSettings(state, { stage: encounter.stage, kind: encounter.kind });
  return { ...current, bestOf: encounter.settings.bestOf, teamSize: encounter.settings.teamSize };
}

// ---------------------------------------------------------------------------------------------------------------
// Running the tournament
// ---------------------------------------------------------------------------------------------------------------

/**
 * Check-in is closed: these are the teams (premade and drafted, seeded 1..n) and the standby players. Can be
 * repeated until the layout is frozen. `settings`: how large the teams are (and what goes with it), if that was decided
 * after the tournament was created.
 */
export function finaliseTeams(
  state: TournamentState,
  input: { teams: TeamInit[]; standby?: PlayerId[]; settings?: SettingsPatch },
  ctx: CommandContext,
): CommandResult {
  if (!isOrganiser(ctx)) return ORGANISER_ONLY;
  if (state.layout) return reject('wrongPhase', 'the layout is frozen, the teams can no longer be replaced');
  const issues = input.settings ? validateSettingsPatch(input.settings) : [];
  if (issues.length > 0) return reject('invalidInput', issues.join('; '));
  const { settings: patch } = input;
  const settings = currentSettings(
    patch ? { ...state, settings: applySettingsPatch(state.settings, { level: 'base' }, patch) } : state,
  );
  const { teams } = input;
  if (teams.length === 0) return reject('invalidInput', 'no teams');
  if (settings.maxTeams !== undefined && teams.length > settings.maxTeams) {
    return reject('tooManyTeams', `${plural(teams.length, 'team')}, at most ${settings.maxTeams} are allowed`);
  }
  if (new Set(teams.map((team) => team.id)).size !== teams.length) return reject('invalidInput', 'duplicate team id');
  const players = teams.flatMap((team) => team.players);
  if (new Set(players).size !== players.length) return reject('invalidInput', 'a player is in two teams');
  if (teams.some((team) => team.players.length !== settings.teamSize)) {
    return reject('invalidInput', `every team needs exactly ${plural(settings.teamSize, 'player')}`);
  }
  if (teams.some((team) => typeof team.name !== 'string' || team.name.length > MAX_TEAM_NAME_LENGTH)) {
    return reject('invalidInput', `a team name can have at most ${MAX_TEAM_NAME_LENGTH} characters`);
  }
  const seeds = teams.map((team) => team.seed).sort((a, b) => a - b);
  if (seeds.some((seed, index) => seed !== index + 1)) return reject('invalidInput', 'seeds must be 1..n');
  const standby = [...new Set(input.standby ?? [])].filter((player) => !players.includes(player));
  return emit(state, ctx, { type: 'teamsFinalised', teams, standby, ...(patch ? { settings: patch } : {}) });
}

/** Fixes format and number of rounds for the teams that are active now. Needs at least minTeams of them. */
export function freezeLayout(state: TournamentState, ctx: CommandContext): CommandResult {
  if (!isOrganiser(ctx)) return ORGANISER_ONLY;
  if (getPhase(state) !== 'seeded') return reject('wrongPhase', 'the layout can only be frozen once, after the teams');
  const teams = activeTeams(state);
  const result = planLayout(teams.length, settingsLevels(state));
  if (!result.chosen) return reject('notEnoughTeams', result.reason ?? 'not enough teams');
  return emit(state, ctx, { type: 'layoutFrozen', plan: result.chosen, teamOrder: teams.map((team) => team.id) });
}

function pairNextRound(state: TournamentState): Pairing[] {
  const round = state.rounds.length + 1;
  const withdrawn = new Set(state.teams.filter((team) => team.withdrawn).map((team) => team.id));

  if (formatOf(state) === 'roundRobin') {
    // The schedule is fixed by the seeding at the freeze. Whoever would meet a withdrawn team gets a bye.
    const scheduled = roundRobinSchedule(state.layout!.teamOrder)[round - 1] ?? [];
    const pairings: Pairing[] = [];
    for (const pairing of scheduled) {
      const a = withdrawn.has(pairing.teamA) ? null : pairing.teamA;
      const b = pairing.teamB === null || withdrawn.has(pairing.teamB) ? null : pairing.teamB;
      if (a !== null && b !== null) pairings.push({ teamA: a, teamB: b });
      else if (a !== null || b !== null) pairings.push({ teamA: (a ?? b) as TeamId, teamB: null });
    }
    return [...pairings.filter((p) => p.teamB !== null), ...pairings.filter((p) => p.teamB === null)];
  }

  const byes = new Map<TeamId, number>();
  const played: Array<[TeamId, TeamId]> = [];
  for (const encounter of allEncounters(state)) {
    if (encounter.teamB === null) byes.set(encounter.teamA, (byes.get(encounter.teamA) ?? 0) + 1);
    else played.push([encounter.teamA, encounter.teamB]);
  }
  const ranked = getStandings(state)
    .filter((row) => !row.withdrawn)
    .map((row) => ({ id: row.teamId, points: row.points, byes: byes.get(row.teamId) ?? 0 }));
  return pairSwissRound({ ranked, played, rng: createRng(mixSeed(state.config.seed, round)) }).pairings;
}

/**
 * Moves the tournament on if it can: pairs the next round when every encounter so far has a result, and the
 * final (first v second of the standings) after the last round. Returns no events when there is nothing to do
 * yet. Call it after every change; the pairings are stored in the event, so a round is never paired twice.
 *
 * It also keeps the final in line with the main stage as long as the final has not started: if an encounter of
 * the main stage is open again (or a dropped Swiss round is back), the final is taken back and paired again once
 * the main stage is done; if a corrected result changed the top two, the final is paired again right away. A score
 * alone never does that: a final that is paired stands whatever scores come in. A
 * final that has started (startFinal) is never touched, see getWarnings().
 *
 * A round after the first is scheduled one break after `ctx.now`.
 *
 * `finalNotBefore`: the players can enter scores until then, so the final is not paired for the first time before. The
 * break goes on meanwhile: what was waited of it is not waited again.
 */
export function advance(
  state: TournamentState,
  ctx: CommandContext,
  options: { finalNotBefore?: Timestamp } = {},
): CommandResult {
  if (!isOrganiser(ctx)) return ORGANISER_ONLY;
  const phase = getPhase(state);
  if (phase !== 'rounds' && phase !== 'final') return NOTHING;
  const minute = 60_000;
  const pairFinal = (teamA: TeamId, teamB: TeamId, waited = 0): EventBody => {
    const settings = currentSettings(state, { stage: 'final' });
    // A final that is paired again gets a new id, so nothing recorded for the old pairing can land on it.
    const earlier = state.events.filter((event) => event.type === 'finalPaired').length;
    const id = earlier === 0 ? `${state.config.id}:final` : `${state.config.id}:final-${earlier + 1}`;
    return {
      type: 'finalPaired',
      encounter: { id, teamA, teamB, settings },
      scheduledStart: ctx.now + Math.max(0, settings.breakMinutes * minute - waited),
    };
  };

  if (state.final) {
    if (!finalUntouched(state)) return NOTHING;
    const unpair: EventBody = { type: 'finalUnpaired', encounterId: state.final.encounterId };
    if (phase === 'rounds') {
      if (state.paused) return reject('paused', 'the tournament is paused');
      return emit(state, ctx, { ...unpair, reason: 'the main stage is open again' });
    }
    const expected = expectedFinalists(state);
    const final = state.encounters[state.final.encounterId];
    if (!expected || (expected.includes(final.teamA) && expected.includes(final.teamB as TeamId))) return NOTHING;
    if (!resultChangedTopTwo(state, [final.teamA, final.teamB as TeamId])) return NOTHING;
    if (state.paused) return reject('paused', 'the tournament is paused');
    return emit(state, ctx, { ...unpair, reason: 'the top two changed' }, pairFinal(expected[0], expected[1]));
  }

  if (state.paused) return reject('paused', 'the tournament is paused');
  if (openEncounters(state).length > 0) return NOTHING;
  if (activeTeams(state).length < 2) return NOTHING;

  if (state.rounds.length < totalRounds(state)) {
    const round = state.rounds.length + 1;
    const settings = currentSettings(state, { stage: 'main' });
    const encounters: PairedEncounter[] = pairNextRound(state).map((pairing, index) => ({
      id: `${state.config.id}:r${round}m${index + 1}`,
      teamA: pairing.teamA,
      teamB: pairing.teamB,
      settings,
    }));
    const scheduledStart = round === 1 ? ctx.now : ctx.now + settings.breakMinutes * minute;
    return emit(state, ctx, { type: 'roundPaired', round, encounters, scheduledStart });
  }

  const expected = expectedFinalists(state);
  if (!expected) return NOTHING;
  const { finalNotBefore } = options;
  if (finalNotBefore === undefined) return emit(state, ctx, pairFinal(expected[0], expected[1]));
  if (ctx.now < finalNotBefore) return NOTHING;
  const waited = Math.max(0, finalNotBefore - mainStageClosedAt(state));
  return emit(state, ctx, pairFinal(expected[0], expected[1], waited));
}

/** When the last encounter of the main stage was decided. */
function mainStageClosedAt(state: TournamentState): Timestamp {
  const main = allEncounters(state).filter((encounter) => encounter.stage === 'main');
  return Math.max(
    0,
    ...main.flatMap(({ games, forfeit }) => [forfeit?.at ?? 0, ...games.map(({ result }) => result?.reportedAt ?? 0)]),
  );
}

/**
 * Whether the teams of the (paired) final stopped being the top two because of a result, and not of a score: by the last
 * event since the pairing that changed a result and with it the top two. Looks at the log as it was at each event.
 */
function resultChangedTopTwo(state: TournamentState, finalists: [TeamId, TeamId]): boolean {
  const pairedAt = state.events.map((event) => event.type).lastIndexOf('finalPaired');
  const isFinal = (teams: [TeamId, TeamId] | null): boolean =>
    teams !== null && teams.every((id) => finalists.includes(id));
  const key = (teams: [TeamId, TeamId] | null): string => [...(teams ?? [])].sort().join();
  let after = replay(state.config, state.events);
  for (let index = state.events.length - 1; index > pairedAt; index--) {
    const before = replay(state.config, state.events.slice(0, index));
    const [was, is] = [expectedFinalists(before), expectedFinalists(after)];
    if (key(was) !== key(is) && resultsPrint(before) !== resultsPrint(after)) return !isFinal(is);
    after = before;
  }
  return false;
}

/**
 * The final has its match: from now on it stands, whatever happens in the main stage (see finalUntouched). Repeating it
 * changes nothing.
 */
export function startFinal(state: TournamentState, ctx: CommandContext): CommandResult {
  if (!isOrganiser(ctx)) return ORGANISER_ONLY;
  if (!state.final || state.final.startedAt !== undefined) return NOTHING;
  return emit(state, ctx, { type: 'finalStarted', encounterId: state.final.encounterId });
}

/**
 * A game of an encounter starts (its match was created). Records the settings the game runs with. Optional:
 * reportGame starts the game itself if this was not called. Repeating it changes nothing.
 */
export function startGame(
  state: TournamentState,
  input: { encounterId: EncounterId; gameNumber?: number; matchId?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isOrganiser(ctx)) return ORGANISER_ONLY;
  const encounter = state.encounters[input.encounterId];
  if (!encounter) return reject('unknownEncounter', `unknown encounter ${input.encounterId}`);
  if (encounter.teamB === null) return reject('encounterIsBye', 'a bye has no games');
  const next = nextGameNumber(encounter);
  const gameNumber = input.gameNumber ?? next;
  if (gameNumber === next && encounter.games[gameNumber - 1]) return NOTHING;
  if (encounterOutcome(encounter).decided) return reject('encounterDecided', 'the encounter already has a result');
  if (state.paused) return reject('paused', 'the tournament is paused');
  if (gameNumber !== next) return reject('gameOutOfOrder', `game ${next} is next, not game ${gameNumber}`);
  return emit(state, ctx, {
    type: 'gameStarted',
    encounterId: encounter.id,
    gameNumber,
    settings: gameSettings(state, encounter),
    ...(input.matchId !== undefined ? { matchId: input.matchId } : {}),
  });
}

export interface ReportGameInput {
  encounterId: EncounterId;
  /** 1-based game within the encounter. */
  gameNumber: number;
  /**
   * 'draw' needs the `allowDraws` setting and is never possible in the final. May only be left out for a draw at
   * the time limit under the 'higherSeed' rule.
   */
  winner?: GameWinner;
  /** Caps of team A and team B. */
  score?: GameScore;
  /** The game was level at the time limit (and `winner` is who won the overtime, if one was played). */
  drawAtTimeLimit?: boolean;
  /**
   * Id of the match that was played, if the caller has one (the same id startGame got). With it a report cannot
   * be counted twice or for the wrong game: the report goes to the game that match played, whatever `gameNumber`
   * says, and it is refused ('wrongMatch') for another encounter or for a game that another match plays.
   */
  matchId?: string;
}

/**
 * The result of one game. Reporting the same result again changes nothing; a different result for a game that
 * already has one is rejected (the council uses overrideGame). Games must be reported in order, and not for an
 * encounter that is decided.
 *
 * Pass the `matchId` whenever there is one: a retry that works out the game number anew (and so would report the
 * same match as the next game) is then recognised as the report it repeats.
 */
export function reportGame(state: TournamentState, input: ReportGameInput, ctx: CommandContext): CommandResult {
  if (!isOrganiser(ctx)) return ORGANISER_ONLY;
  const encounter = state.encounters[input.encounterId];
  if (!encounter) return reject('unknownEncounter', `unknown encounter ${input.encounterId}`);
  if (encounter.teamB === null) return reject('encounterIsBye', 'a bye has no games');
  let { gameNumber } = input;
  if (input.matchId !== undefined) {
    for (const other of Object.values(state.encounters)) {
      const played = other.games.find((game) => game.matchId === input.matchId);
      if (!played) continue;
      if (other.id !== encounter.id) {
        return reject('wrongMatch', `match ${input.matchId} plays game ${played.number} of ${other.id}`);
      }
      gameNumber = played.number;
    }
    const claimed = encounter.games[gameNumber - 1]?.matchId;
    if (claimed !== undefined && claimed !== input.matchId) {
      return reject('wrongMatch', `game ${gameNumber} is played by match ${claimed}`);
    }
  }
  if (!Number.isInteger(gameNumber) || gameNumber < 1 || gameNumber > encounter.settings.bestOf) {
    return reject('invalidGameNumber', `a best-of-${encounter.settings.bestOf} has no game ${gameNumber}`);
  }
  const started = encounter.games[gameNumber - 1];
  const settings = started?.settings ?? gameSettings(state, encounter);

  let winner = input.winner;
  if (winner === 'draw') {
    const refused = checkDraw(encounter, settings);
    if (refused) return refused;
  } else if (winner !== 'A' && winner !== 'B') {
    if (winner !== undefined) return reject('invalidInput', "the winner must be 'A', 'B' or 'draw'");
    if (!input.drawAtTimeLimit || settings.drawRule !== 'higherSeed') {
      return reject('winnerRequired', 'a report must name the winner (overtime is played outside)');
    }
    const seedOf = (id: TeamId): number => state.teams.find((team) => team.id === id)?.seed ?? 0;
    winner = seedOf(encounter.teamA) < seedOf(encounter.teamB) ? 'A' : 'B';
  }
  const scoreError = checkScore(input.score, winner, input.drawAtTimeLimit === true || winner === 'draw');
  if (scoreError) return scoreError;

  if (started?.result) {
    const same =
      started.result.winner === winner && (input.score === undefined || sameScore(started.result.score, input.score));
    return same ? NOTHING : reject('conflictingResult', `game ${gameNumber} already has a different result`);
  }
  if (encounterOutcome(encounter).decided) return reject('encounterDecided', 'the encounter already has a result');
  const next = nextGameNumber(encounter);
  if (gameNumber !== next) return reject('gameOutOfOrder', `game ${next} is next, not game ${gameNumber}`);

  const reported: EventBody = {
    type: 'gameReported',
    encounterId: encounter.id,
    gameNumber,
    winner,
    ...(input.score ? { score: { a: input.score.a, b: input.score.b } } : {}),
    ...(input.drawAtTimeLimit ? { drawAtTimeLimit: true } : {}),
  };
  if (started) return emit(state, ctx, reported);
  const startedNow: EventBody = {
    type: 'gameStarted',
    encounterId: encounter.id,
    gameNumber,
    settings,
    ...(input.matchId !== undefined ? { matchId: input.matchId } : {}),
  };
  return emit(state, ctx, startedNow, reported);
}

/** Records a no-show of a team or a player. For the record only: it has no effect on the tournament. */
export function recordNoShow(
  state: TournamentState,
  input: { kind: NoShowKind; teamId?: TeamId; playerId?: PlayerId; encounterId?: EncounterId; note?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isOrganiser(ctx)) return ORGANISER_ONLY;
  if (input.teamId === undefined && input.playerId === undefined) {
    return reject('invalidInput', 'a no-show needs a team or a player');
  }
  if (!['missedCheckIn', 'missedReadyUp', 'midEventDrop', 'other'].includes(input.kind)) {
    return reject('invalidInput', `unknown kind of no-show '${input.kind}'`);
  }
  if (input.teamId !== undefined && !state.teams.some((team) => team.id === input.teamId)) {
    return reject('unknownTeam', `unknown team ${input.teamId}`);
  }
  if (input.encounterId !== undefined && !state.encounters[input.encounterId]) {
    return reject('unknownEncounter', `unknown encounter ${input.encounterId}`);
  }
  return emit(state, ctx, {
    type: 'noShowRecorded',
    kind: input.kind,
    ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
    ...(input.playerId !== undefined ? { playerId: input.playerId } : {}),
    ...(input.encounterId !== undefined ? { encounterId: input.encounterId } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Players and council
// ---------------------------------------------------------------------------------------------------------------

const withReason = (reason: string | undefined): { reason?: string } => (reason !== undefined ? { reason } : {});

const OVER = 'the tournament is over; only the council can still change something';

/**
 * Withdraws a team: by the council, or by one of its players. The team forfeits the encounter it is in and is
 * not paired again.
 *
 * A player can no longer do this once the tournament is complete (the ranking is final for the players; the
 * council still can, e.g. to disqualify a team). In a round robin the results of a team that leaves early are
 * replaced for everybody (see computeStandings); a team that leaves after its last game keeps its results, so
 * leaving late cannot be used to change who is in the final.
 */
export function withdrawTeam(
  state: TournamentState,
  input: { teamId: TeamId; shortOf?: PlayerId; reason?: string },
  ctx: CommandContext,
): CommandResult {
  const team = state.teams.find((candidate) => candidate.id === input.teamId);
  if (!team) return reject('unknownTeam', `unknown team ${input.teamId}`);
  if (!isCouncil(ctx) && !(ctx.role === 'player' && team.players.includes(ctx.actor))) {
    return reject('notAllowed', 'only the council or a player of the team can withdraw it');
  }
  if (ctx.role === 'player' && getPhase(state) === 'completed') return reject('wrongPhase', OVER);
  if (team.withdrawn) return reject('alreadyWithdrawn', 'the team is already withdrawn');
  return emit(state, ctx, {
    type: 'teamWithdrawn',
    teamId: team.id,
    ...(input.shortOf !== undefined ? { shortOf: input.shortOf } : {}),
    ...withReason(input.reason),
  });
}

/** A round robin schedule is made once, at the freeze, for the teams that are in at that moment. */
function outsideSchedule(state: TournamentState, teamId: TeamId): boolean {
  return state.layout?.plan.format === 'roundRobin' && !state.layout.teamOrder.includes(teamId);
}
const NOT_IN_SCHEDULE =
  'the team was out when the round robin schedule was made and has no place in it; ' +
  'a withdrawal before the start can only be taken back before the layout is frozen';

/**
 * Brings a withdrawn team back from now on: it is paired again from the next round. What it forfeited stays
 * forfeited (to undo a withdrawal that was a mistake, revert the withdrawal instead).
 *
 * Before the layout is frozen this simply restores the team. Afterwards a Swiss tournament takes a team back at
 * any time; a round robin only one that is part of its schedule, i.e. that was in when the layout was frozen
 * ('notInSchedule' otherwise).
 */
export function reinstateTeam(
  state: TournamentState,
  input: { teamId: TeamId; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  const team = state.teams.find((candidate) => candidate.id === input.teamId);
  if (!team) return reject('unknownTeam', `unknown team ${input.teamId}`);
  if (!team.withdrawn) return reject('notWithdrawn', 'the team is not withdrawn');
  if (team.players.length === 0) {
    return reject('teamEmpty', 'the team has no players; bring one back first (reinstatePlayer)');
  }
  if (outsideSchedule(state, team.id)) return reject('notInSchedule', NOT_IN_SCHEDULE);
  return emit(state, ctx, { type: 'teamReinstated', teamId: team.id, ...withReason(input.reason) });
}

/**
 * Removes a player from the team (or from standby): by the council, or by the player. The team plays on as long
 * as it has a player left; when the last one leaves, the team is withdrawn with everything that entails (it
 * forfeits its open encounter and is not paired again). Reverting the withdrawal of the player undoes that too;
 * otherwise the council brings a player back (reinstatePlayer) and then the team (reinstateTeam).
 */
export function withdrawPlayer(
  state: TournamentState,
  input: { playerId: PlayerId; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx) && !(ctx.role === 'player' && ctx.actor === input.playerId)) {
    return reject('notAllowed', 'only the council or the player can do this');
  }
  const team = state.teams.find((candidate) => candidate.players.includes(input.playerId));
  if (!team && !state.standby.includes(input.playerId)) {
    return reject('unknownPlayer', `player ${input.playerId} is not part of the tournament`);
  }
  if (ctx.role === 'player' && getPhase(state) === 'completed') return reject('wrongPhase', OVER);
  return emit(state, ctx, {
    type: 'playerWithdrawn',
    playerId: input.playerId,
    from: team && !team.withdrawn ? team.id : null,
    ...withReason(input.reason),
  });
}

/** Replaces a player of a team by a standby player, or by one who left a team before. */
export function substitutePlayer(
  state: TournamentState,
  input: { teamId: TeamId; out: PlayerId; in: PlayerId; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  const team = state.teams.find((candidate) => candidate.id === input.teamId);
  if (!team) return reject('unknownTeam', `unknown team ${input.teamId}`);
  if (!team.players.includes(input.out)) return reject('playerNotInTeam', `player ${input.out} is not in the team`);
  if (state.teams.some((candidate) => candidate.players.includes(input.in))) {
    return reject('playerAlreadyInTeam', `player ${input.in} already plays in a team`);
  }
  if (!state.standby.includes(input.in) && !state.teams.some((other) => other.formerPlayers.includes(input.in))) {
    return reject('unknownPlayer', `player ${input.in} is not on standby; bring them in first`);
  }
  return emit(state, ctx, {
    type: 'playerSubstituted',
    teamId: team.id,
    out: input.out,
    in: input.in,
    ...(state.standby.includes(input.in) ? { standby: true as const } : {}),
    ...withReason(input.reason),
  });
}

/**
 * Brings a player back into a team they were part of (they withdrew or were substituted out), as long as the team
 * has a free place and the player is not in another team by now. A withdrawal from standby is undone by reverting
 * it instead. `teamId` is only needed when the player was in more than one team.
 */
export function reinstatePlayer(
  state: TournamentState,
  input: { playerId: PlayerId; teamId?: TeamId; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  if (state.teams.some((team) => team.players.includes(input.playerId))) {
    return reject('playerAlreadyInTeam', `player ${input.playerId} already plays in a team`);
  }
  const former = state.teams.filter((team) => team.formerPlayers.includes(input.playerId));
  if (input.teamId !== undefined && !state.teams.some((team) => team.id === input.teamId)) {
    return reject('unknownTeam', `unknown team ${input.teamId}`);
  }
  if (former.length === 0) return reject('unknownPlayer', `player ${input.playerId} was not in a team`);
  const team = input.teamId === undefined ? former[0] : former.find((candidate) => candidate.id === input.teamId);
  if (!team) return reject('playerNotInTeam', `player ${input.playerId} was never in team ${input.teamId}`);
  if (input.teamId === undefined && former.length > 1) {
    return reject('invalidInput', `player ${input.playerId} was in several teams, say which one`);
  }
  if (team.players.length >= currentSettings(state).teamSize) {
    return reject('teamFull', 'the team is complete; substitute the player in instead');
  }
  return emit(state, ctx, {
    type: 'playerReinstated',
    teamId: team.id,
    playerId: input.playerId,
    ...withReason(input.reason),
  });
}

/** Gives a standby player the place that somebody has left. */
export function fillPlace(
  state: TournamentState,
  input: { teamId: TeamId; playerId: PlayerId; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  const team = state.teams.find((candidate) => candidate.id === input.teamId);
  if (!team) return reject('unknownTeam', `unknown team ${input.teamId}`);
  if (state.teams.some((candidate) => candidate.players.includes(input.playerId))) {
    return reject('playerAlreadyInTeam', `player ${input.playerId} already plays in a team`);
  }
  if (!state.standby.includes(input.playerId)) {
    return reject('unknownPlayer', `player ${input.playerId} is not on standby; bring them in first`);
  }
  if (team.players.length >= currentSettings(state).teamSize) {
    return reject('teamFull', 'the team is complete; substitute the player in instead');
  }
  return emit(state, ctx, {
    type: 'placeFilled',
    teamId: team.id,
    playerId: input.playerId,
    ...withReason(input.reason),
  });
}

/**
 * Puts somebody who is not part of the tournament (any more) at the end of the standby list, e.g. a player who was
 * taken off the sign-up list before the start by mistake. Only while a standby player can still be needed.
 */
export function admitToStandby(
  state: TournamentState,
  input: { playerId: PlayerId; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  if (state.teams.length === 0) return reject('wrongPhase', 'the teams are not made yet');
  const phase = getPhase(state);
  if (phase === 'final' || phase === 'completed') {
    return reject('wrongPhase', 'standby players are not needed any more: only the final is left, or it is played');
  }
  if (
    state.standby.includes(input.playerId) ||
    state.teams.some((candidate) => candidate.players.includes(input.playerId))
  ) {
    return reject('playerAlreadyInTeam', `player ${input.playerId} is part of the tournament already`);
  }
  return emit(state, ctx, { type: 'standbyAdded', playerId: input.playerId, ...withReason(input.reason) });
}

/** One team (or both) forfeits an encounter. Also possible after it was decided by games. */
export function forfeitEncounter(
  state: TournamentState,
  input: { encounterId: EncounterId; by: Side | 'both'; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  const encounter = state.encounters[input.encounterId];
  if (!encounter) return reject('unknownEncounter', `unknown encounter ${input.encounterId}`);
  if (encounter.teamB === null) return reject('encounterIsBye', 'a bye cannot be forfeited');
  if (input.by !== 'A' && input.by !== 'B' && input.by !== 'both') return reject('invalidInput', 'who forfeits?');
  if (encounter.forfeit) return reject('alreadyForfeited', 'the encounter is already forfeited');
  return emit(state, ctx, {
    type: 'encounterForfeited',
    encounterId: encounter.id,
    by: input.by,
    ...withReason(input.reason),
  });
}

/** Corrects the result of a game that was reported, however long ago. Standings and later pairings follow. */
export function overrideGame(
  state: TournamentState,
  input: { encounterId: EncounterId; gameNumber: number; winner: GameWinner; score?: GameScore; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  const encounter = state.encounters[input.encounterId];
  if (!encounter) return reject('unknownEncounter', `unknown encounter ${input.encounterId}`);
  const current = encounter.games[input.gameNumber - 1]?.result;
  if (!current) return reject('gameNotReported', `game ${input.gameNumber} has no result to override`);
  if (input.winner === 'draw') {
    const game = encounter.games[input.gameNumber - 1];
    const refused = checkDraw(encounter, game.settings ?? gameSettings(state, encounter));
    if (refused) return refused;
  } else if (input.winner !== 'A' && input.winner !== 'B') {
    return reject('invalidInput', "the winner must be 'A', 'B' or 'draw'");
  }
  const scoreError = checkScore(input.score, input.winner, input.winner === 'draw');
  if (scoreError) return scoreError;
  if (current.winner === input.winner && sameScore(current.score, input.score) && !current.scoreDisputed)
    return NOTHING;
  return emit(state, ctx, {
    type: 'gameOverridden',
    encounterId: encounter.id,
    gameNumber: input.gameNumber,
    winner: input.winner,
    ...(input.score ? { score: { a: input.score.a, b: input.score.b } } : {}),
    ...withReason(input.reason),
  });
}

/**
 * The council sets the score of a game that has a result, or removes it (`score` null). Who won stays: that is only
 * changed by overrideGame, and when it is changed later this score is gone with the result it was set for.
 */
export function setScore(
  state: TournamentState,
  input: { encounterId: EncounterId; gameNumber: number; score: GameScore | null; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  const encounter = state.encounters[input.encounterId];
  if (!encounter) return reject('unknownEncounter', `unknown encounter ${input.encounterId}`);
  const current = encounter.games[input.gameNumber - 1]?.result;
  if (!current) return reject('gameNotReported', `game ${input.gameNumber} has no result yet`);
  const { score } = input;
  const scoreError = checkScore(score ?? undefined, current.winner, current.winner === 'draw');
  if (scoreError) return scoreError;
  if (sameScore(current.score, score ?? undefined) && !current.scoreDisputed) return NOTHING;
  return emit(state, ctx, {
    type: 'scoreSet',
    encounterId: encounter.id,
    gameNumber: input.gameNumber,
    winner: current.winner,
    score: score ? { a: score.a, b: score.b } : null,
    ...withReason(input.reason),
  });
}

/**
 * A player of the game (`side` is their team) enters its score; the caller vouches for who they are. The first one
 * stands, whoever of the two teams it comes from. When somebody of the other team enters a different one there is no
 * score any more, and only the council sets one. Never changes who won.
 */
export function enterScore(
  state: TournamentState,
  input: { encounterId: EncounterId; gameNumber: number; side: Side; score: GameScore },
  ctx: CommandContext,
): CommandResult {
  const encounter = state.encounters[input.encounterId];
  if (!encounter) return reject('unknownEncounter', `unknown encounter ${input.encounterId}`);
  const current = encounter.games[input.gameNumber - 1]?.result;
  if (!current) return reject('gameNotReported', `game ${input.gameNumber} has no result yet`);
  if (state.cancelled) return reject('wrongPhase', 'the tournament is cancelled');
  const scoreError = checkScore(input.score, current.winner, current.winner === 'draw');
  if (scoreError) return scoreError;
  if (current.scoreDisputed) return reject('scoreSettled', 'the teams entered different scores, the council decides');
  if (current.overriddenBy || current.scoreSetBy) {
    return reject('scoreSettled', 'the council has decided this game');
  }
  const { score, scoreBy } = current;
  if (sameScore(score, input.score)) return NOTHING;
  if (score && scoreBy?.side !== input.side && scoreBy) {
    return emit(state, ctx, {
      type: 'scoreEntered',
      encounterId: encounter.id,
      gameNumber: input.gameNumber,
      side: input.side,
      score: null,
    });
  }
  if (score) return reject('scoreSettled', 'the score is entered already');
  return emit(state, ctx, {
    type: 'scoreEntered',
    encounterId: encounter.id,
    gameNumber: input.gameNumber,
    side: input.side,
    score: { a: input.score.a, b: input.score.b },
  });
}

/**
 * Changes settings of the tournament (`target` base), of a stage or of an encounter kind.
 *
 * Before the layout is frozen the change simply shows in previewLayout(). Afterwards it applies to what starts
 * from then on: bestOf and the other encounter settings from the next round (or the final), game settings such
 * as the map time limit from the next game. Encounters and games keep the settings they were started with. The
 * number of rounds does not follow automatically after the freeze; use addSwissRound / dropSwissRound.
 */
export function changeSettings(
  state: TournamentState,
  input: { target?: SettingsTarget; patch: SettingsPatch; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  const target = input.target ?? { level: 'base' };
  const knownTarget =
    target.level === 'base' ||
    (target.level === 'stage' && (target.stage === 'main' || target.stage === 'final')) ||
    (target.level === 'kind' && (target.kind === 'regular' || target.kind === 'final'));
  if (!knownTarget) return reject('invalidInput', 'settings can be changed for the tournament, a stage or a kind');
  const issues = validateSettingsPatch(input.patch);
  if (issues.length > 0) return reject('invalidSettings', issues.join('; '));
  if (Object.values(input.patch).every((value) => value === undefined))
    return reject('invalidInput', 'nothing to change');
  if (input.patch.teamSize !== undefined && state.teams.length > 0) {
    return reject('settingLocked', 'the team size cannot change once the teams are made');
  }
  const after = applySettingsPatch(state.settings, target, input.patch);
  if (JSON.stringify(after) === JSON.stringify(state.settings)) return NOTHING;
  return emit(state, ctx, { type: 'settingsChanged', target, patch: input.patch, ...withReason(input.reason) });
}

function checkSwissChange(state: TournamentState, ctx: CommandContext): CommandResult | null {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  if (getPhase(state) !== 'rounds') return reject('wrongPhase', 'rounds can only change while the rounds are played');
  if (formatOf(state) !== 'swiss') return reject('notSwiss', 'only Swiss has a variable number of rounds');
  return null;
}

/** One more Swiss round, up to the number of rounds of a full round robin. */
export function addSwissRound(state: TournamentState, input: { reason?: string }, ctx: CommandContext): CommandResult {
  const error = checkSwissChange(state, ctx);
  if (error) return error;
  if (totalRounds(state) + 1 > roundRobinRounds(state.layout!.plan.teamCount)) {
    return reject('roundLimit', 'more rounds than a full round robin are not possible');
  }
  return emit(state, ctx, { type: 'swissRoundAdded', ...withReason(input.reason) });
}

/** One Swiss round less. A round that was already paired cannot be dropped. */
export function dropSwissRound(state: TournamentState, input: { reason?: string }, ctx: CommandContext): CommandResult {
  const error = checkSwissChange(state, ctx);
  if (error) return error;
  if (totalRounds(state) - 1 < Math.max(1, state.rounds.length)) {
    return reject('roundLimit', 'the remaining rounds are already paired');
  }
  return emit(state, ctx, { type: 'swissRoundDropped', ...withReason(input.reason) });
}

/** Nothing new starts while paused (no round, no game); games that are running can still be reported. */
export function pause(state: TournamentState, input: { reason?: string }, ctx: CommandContext): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  if (state.paused) return reject('paused', 'the tournament is already paused');
  return emit(state, ctx, { type: 'paused', ...withReason(input.reason) });
}

export function resume(state: TournamentState, input: { reason?: string }, ctx: CommandContext): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  if (!state.paused) return reject('notPaused', 'the tournament is not paused');
  return emit(state, ctx, { type: 'resumed', ...withReason(input.reason) });
}

/**
 * Ends the tournament without a ranking, at any time: nothing is played or paired any more, and every command but
 * revertEvent is refused. Everything that happened stays in the log; reverting the cancellation continues the
 * tournament exactly where it was.
 */
export function cancelTournament(
  state: TournamentState,
  input: { reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  return emit(state, ctx, { type: 'tournamentCancelled', ...withReason(input.reason) });
}

/**
 * The council has seen a warning of getWarnings() and lets things stand. The acknowledgement covers exactly the
 * situation as it is now: if the standings change again, the warning is back.
 */
export function acknowledgeWarning(
  state: TournamentState,
  input: { kind?: WarningKind; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  const warning = getWarnings(state).find(
    (candidate) => !candidate.acknowledged && (input.kind === undefined || candidate.kind === input.kind),
  );
  if (!warning) return reject('noWarning', 'there is no warning to acknowledge');
  return emit(state, ctx, {
    type: 'warningAcknowledged',
    warning: warning.kind,
    finalists: warning.finalists,
    topTwo: warning.topTwo,
    ...withReason(input.reason),
  });
}

/**
 * Takes back a council action (or a withdrawal), whoever did it: the state becomes what it would be had the
 * event never happened, except that nothing is unplayed. Reported games stay, pairings of rounds that were paired
 * stay; standings and the pairings still to come follow from the new state. An encounter that was only decided
 * by the reverted event (a forfeit, a withdrawal) is open again and has to be played: the tournament is in the
 * 'rounds' phase again until it is, even after the final (see getPhase and getWarnings).
 *
 * A revert is an event itself and can be reverted, which brings the original event back.
 *
 * A result the council set itself (instead of the players' votes) can be taken back as long as no later game of the
 * encounter was played: the game is then open again. Its start is reverted with it, so that another match can play it.
 */
export function revertEvent(
  state: TournamentState,
  input: { eventId: EventId; reason?: string },
  ctx: CommandContext,
): CommandResult {
  if (!isCouncil(ctx)) return COUNCIL_ONLY;
  const target = state.events.find((event) => event.id === input.eventId);
  if (!target) return reject('unknownEvent', `unknown event ${input.eventId}`);
  if (!isRevertible(target)) {
    return reject('notRevertible', `a ${target.type} event cannot be reverted`);
  }
  if (state.reverted.includes(target.id)) return reject('alreadyReverted', 'the event is already reverted');
  if (target.type === 'gameReported' || target.type === 'gameStarted') {
    const { encounterId, gameNumber } = target;
    if ((state.encounters[encounterId]?.games.length ?? 0) > gameNumber) {
      return reject('notRevertible', 'a later game of this encounter was played; change the result instead');
    }
    const pair = state.events.filter(
      (event) =>
        (event.type === 'gameReported' || event.type === 'gameStarted') &&
        event.encounterId === encounterId &&
        event.gameNumber === gameNumber &&
        event.role === 'council' &&
        event.at === target.at &&
        event.id !== target.id &&
        !state.reverted.includes(event.id),
    );
    return emit(
      state,
      ctx,
      ...[target, ...pair].map(
        (event): EventBody => ({
          type: 'eventReverted',
          targetId: event.id,
          placesStayOpen: true,
          ...withReason(input.reason),
        }),
      ),
    );
  }
  // Whatever chain of reverts this is, in the end it switches one event on or off. If that is the withdrawal of
  // a team the round robin schedule was made without, it could not change anything any more.
  let base = target as TournamentEvent;
  while (base.type === 'eventReverted') {
    const targetId = base.targetId;
    const next = state.events.find((event) => event.id === targetId);
    if (!next) break;
    base = next;
  }
  if ((base.type === 'teamWithdrawn' || base.type === 'teamReinstated') && outsideSchedule(state, base.teamId)) {
    return reject('notInSchedule', NOT_IN_SCHEDULE);
  }
  return emit(state, ctx, {
    type: 'eventReverted',
    targetId: target.id,
    placesStayOpen: true,
    ...withReason(input.reason),
  });
}
