import { encounterOutcome, nextGameNumber, sideOf } from './encounter';
import { getPhase } from './queries';
import { applySettingsPatch, resolveSettings } from './settings';
import {
  ApplyResult,
  EncounterState,
  ErrorCode,
  EventId,
  EventType,
  PairedEncounter,
  Stage,
  TournamentConfig,
  TournamentError,
  TournamentEvent,
  TournamentState,
} from './types';

/**
 * The event types an eventReverted may target: everything a council member (or a player, for a withdrawal) does.
 * What the tournament itself produced (teams, layout, pairings, started and reported games) cannot be reverted;
 * a wrong result is corrected with gameOverridden instead.
 */
export const REVERTIBLE_EVENT_TYPES: ReadonlyArray<EventType> = [
  'gameOverridden',
  'scoreSet',
  'encounterForfeited',
  'teamWithdrawn',
  'teamReinstated',
  'playerWithdrawn',
  'playerSubstituted',
  'playerReinstated',
  'placeFilled',
  'standbyAdded',
  'settingsChanged',
  'swissRoundAdded',
  'swissRoundDropped',
  'paused',
  'resumed',
  'tournamentCancelled',
  'noShowRecorded',
  'warningAcknowledged',
  'eventReverted',
];

/**
 * Whether an eventReverted may target this very event: the types above, and a result that the council set itself
 * (a forced result: the start and the report of the game, both with the role 'council'). A result that was played and
 * reported by the bot stays, see gameOverridden.
 */
export const isRevertible = (event: TournamentEvent): boolean =>
  REVERTIBLE_EVENT_TYPES.includes(event.type) ||
  ((event.type === 'gameReported' || event.type === 'gameStarted') && event.role === 'council');

const fail = (code: ErrorCode, message: string): TournamentError => ({ code, message });

type Draft = Omit<TournamentState, 'events'>;

function emptyDraft(config: TournamentConfig): Draft {
  return {
    config: structuredClone(config),
    settings: structuredClone(config.settings ?? {}),
    teams: [],
    standby: [],
    layout: null,
    roundAdjust: 0,
    rounds: [],
    final: null,
    encounters: {},
    paused: null,
    cancelled: null,
    noShows: [],
    acknowledgements: [],
    reverted: [],
    skipped: [],
  };
}

/**
 * A copy of the state that reduce() may change without touching the original. Only what reduce() changes in
 * place is copied (teams, encounters, games and the lists); everything else is shared with the original, which is
 * safe because neither is ever modified: reduce() replaces those parts instead.
 */
function copyForChange(state: Draft): Draft {
  const encounters: Draft['encounters'] = {};
  for (const [id, encounter] of Object.entries(state.encounters)) {
    encounters[id] = { ...encounter, games: encounter.games.map((game) => ({ ...game })) };
  }
  return {
    ...state,
    teams: state.teams.map((team) => ({ ...team, players: [...team.players], formerPlayers: [...team.formerPlayers] })),
    standby: [...state.standby],
    rounds: [...state.rounds],
    encounters,
    noShows: [...state.noShows],
    acknowledgements: [...state.acknowledgements],
    reverted: [...state.reverted],
    skipped: [...state.skipped],
  };
}

/** A tournament without events: nothing but its configuration. */
export function createTournament(config: TournamentConfig): TournamentState {
  return { ...emptyDraft(config), events: [] };
}

function addEncounter(draft: Draft, paired: PairedEncounter, stage: Stage, round: number | null): void {
  const encounter: EncounterState = {
    id: paired.id,
    stage,
    kind: stage === 'final' ? 'final' : 'regular',
    round,
    teamA: paired.teamA,
    teamB: paired.teamB,
    settings: structuredClone(paired.settings),
    games: [],
    forfeit: null,
  };
  draft.encounters[paired.id] = encounter;
}

/**
 * A withdrawn team never has an open encounter. Normally the withdrawal itself forfeits it; this covers the
 * encounters that only open up (or are only paired) after the withdrawal in a replay: a round that was paired
 * while the withdrawal was reverted, or a decided encounter that an override of an old game opens again.
 */
function forfeitIfWithdrawn(draft: Draft, encounter: EncounterState, event: TournamentEvent): void {
  if (encounter.teamB === null || encounter.forfeit || encounterOutcome(encounter).decided) return;
  const isWithdrawn = (id: string): boolean => draft.teams.find((team) => team.id === id)?.withdrawn === true;
  const a = isWithdrawn(encounter.teamA);
  const b = isWithdrawn(encounter.teamB);
  if (!a && !b) return;
  encounter.forfeit = { by: a && b ? 'both' : a ? 'A' : 'B', cause: 'withdrawal', eventId: event.id, at: event.at };
}

/** A place in a team that nobody has: who was to take it cannot, because of a revert that comes later in the log. */
interface OpenPlace {
  teamId: string;
  index: number;
  /** Who was to take it. */
  wanted: string;
  /** Up to this event of the log the revert had not happened yet. */
  until: number;
}

/** What replay() knows and reduce() alone does not. */
interface Replaying {
  index: number;
  open: OpenPlace[];
  /** Whether the place stays open for the council, see `placesStayOpen` of eventReverted. */
  staysOpen(place: OpenPlace): boolean;
  /** Up to which event of the log this player was available, going by the reverts; null: there is no revert after this. */
  untilFor(playerId: string, index: number): number | null;
}

/** Whether they can take a place: they wait for one, or (unless they are to come from standby) have left a team before. */
const isAvailable = (draft: Draft, playerId: string, standbyOnly = false): boolean =>
  !draft.teams.some((team) => team.players.includes(playerId)) &&
  (draft.standby.includes(playerId) ||
    (!standbyOnly && draft.teams.some((team) => team.formerPlayers.includes(playerId))));

function putInto(draft: Draft, team: Draft['teams'][number], index: number, playerId: string): void {
  team.players.splice(index, 0, playerId);
  team.formerPlayers = team.formerPlayers.filter((player) => player !== playerId);
  draft.standby = draft.standby.filter((player) => player !== playerId);
}

/** Takes a player out of a team they are only in because of a revert: the place is open at once. */
function vacate(team: Draft['teams'][number], playerId: string, { index, open }: Replaying): void {
  const place = team.players.indexOf(playerId);
  team.players.splice(place, 1);
  addFormer(team, playerId);
  open.push({ teamId: team.id, index: place, wanted: playerId, until: index });
}

/**
 * Settles the open places whose revert has been reached. The team is short of a player from then on, and the council
 * decides who gets the place. In logs from before that (see `placesStayOpen` of eventReverted) the next standby player
 * takes the place, or the team is withdrawn. Where nothing is left to play the place stays empty. Going by the moment
 * of the revert (not by the moment the player went out, nor by the end of the log) keeps everything that was played,
 * and what comes later in the log changes nothing about it.
 */
function fillOpenPlaces(draft: Draft, replaying: Replaying, event: TournamentEvent): void {
  for (const place of [...replaying.open]) {
    if (place.until > replaying.index) continue;
    if (replaying.staysOpen(place)) {
      replaying.open.splice(replaying.open.indexOf(place), 1);
      continue;
    }
    const phase = getPhase({ ...draft, events: [] });
    if (phase === 'completed' || phase === 'cancelled') continue;
    replaying.open.splice(replaying.open.indexOf(place), 1);
    const team = draft.teams.find((candidate) => candidate.id === place.teamId);
    if (!team || team.withdrawn) continue;
    const [next] = draft.standby;
    if (next !== undefined && phase !== 'final') putInto(draft, team, place.index, next);
    else withdraw(draft, team, event);
  }
}

/** Takes a team out: it forfeits what it is playing right now and is not paired again. */
function withdraw(draft: Draft, team: Draft['teams'][number], event: TournamentEvent & { reason?: string }): void {
  team.withdrawn = true;
  for (const encounter of Object.values(draft.encounters)) {
    const side = sideOf(encounter, team.id);
    if (!side || encounter.teamB === null || encounterOutcome(encounter).decided) continue;
    encounter.forfeit = {
      by: side,
      cause: 'withdrawal',
      eventId: event.id,
      at: event.at,
      ...(event.reason !== undefined ? { reason: event.reason } : {}),
    };
  }
}

function checkPairing(draft: Draft, paired: PairedEncounter, seenTeams: Set<string>): TournamentError | null {
  if (draft.encounters[paired.id]) return fail('invalidInput', `encounter ${paired.id} already exists`);
  for (const teamId of [paired.teamA, paired.teamB]) {
    if (teamId === null) continue;
    if (!draft.teams.some((team) => team.id === teamId)) return fail('unknownTeam', `unknown team ${teamId}`);
    if (seenTeams.has(teamId)) return fail('invalidInput', `team ${teamId} is paired twice`);
    seenTeams.add(teamId);
  }
  return null;
}

/**
 * Applies one event to the draft, or says why it does not apply (the draft is untouched then).
 *
 * This is deliberately more lenient than the commands: it only refuses what makes no sense structurally (unknown
 * ids, numbers out of sequence). Rules such as "no report for a decided encounter" are enforced by the commands
 * when an event is created. That way a log stays replayable when an earlier event is reverted, and games that
 * were reported are never dropped.
 */
function reduce(draft: Draft, event: TournamentEvent, replaying?: Replaying): TournamentError | null {
  const findTeam = (id: string) => draft.teams.find((team) => team.id === id);

  switch (event.type) {
    case 'teamsFinalised': {
      if (draft.layout) return fail('wrongPhase', 'the layout is frozen, the teams can no longer be replaced');
      const teamIds = new Set(event.teams.map((team) => team.id));
      const players = event.teams.flatMap((team) => team.players);
      if (teamIds.size !== event.teams.length) return fail('invalidInput', 'duplicate team id');
      if (new Set(players).size !== players.length) return fail('invalidInput', 'a player is in two teams');
      draft.teams = [...event.teams]
        .sort((a, b) => a.seed - b.seed)
        .map((team) => ({
          id: team.id,
          name: team.name,
          players: [...team.players],
          formerPlayers: [],
          rating: team.rating,
          seed: team.seed,
          premade: team.premade ?? false,
          withdrawn: false,
        }));
      draft.standby = event.standby.filter((player) => !players.includes(player));
      if (event.settings) draft.settings = applySettingsPatch(draft.settings, { level: 'base' }, event.settings);
      return null;
    }

    case 'layoutFrozen': {
      if (draft.teams.length === 0) return fail('wrongPhase', 'the teams are not finalised');
      if (draft.layout) return fail('wrongPhase', 'the layout is already frozen');
      if (event.teamOrder.some((id) => !findTeam(id))) return fail('unknownTeam', 'unknown team in the layout');
      draft.layout = { plan: structuredClone(event.plan), teamOrder: [...event.teamOrder] };
      // A round robin schedule has no place for a team that was out when it was made: such a team stays out,
      // whatever happens to its withdrawal later (the log may hold a revert of it).
      if (event.plan.format === 'roundRobin') {
        for (const team of draft.teams) if (!event.teamOrder.includes(team.id)) team.withdrawn = true;
      }
      return null;
    }

    case 'roundPaired': {
      if (!draft.layout) return fail('wrongPhase', 'the layout is not frozen');
      if (draft.final) return fail('wrongPhase', 'the final is already paired');
      if (event.round !== draft.rounds.length + 1) {
        return fail('outOfSequence', `round ${event.round} cannot follow round ${draft.rounds.length}`);
      }
      const seen = new Set<string>();
      const ids = new Set<string>();
      for (const paired of event.encounters) {
        const error = checkPairing(draft, paired, seen);
        if (error) return error;
        if (ids.has(paired.id)) return fail('invalidInput', `encounter ${paired.id} is listed twice`);
        ids.add(paired.id);
      }
      for (const paired of event.encounters) {
        addEncounter(draft, paired, 'main', event.round);
        forfeitIfWithdrawn(draft, draft.encounters[paired.id], event);
      }
      draft.rounds.push({
        number: event.round,
        encounterIds: event.encounters.map((paired) => paired.id),
        pairedAt: event.at,
        scheduledStart: event.scheduledStart,
      });
      return null;
    }

    case 'finalPaired': {
      if (!draft.layout) return fail('wrongPhase', 'the layout is not frozen');
      if (draft.final) return fail('wrongPhase', 'the final is already paired');
      if (event.encounter.teamB === null) return fail('invalidInput', 'a final needs two teams');
      const error = checkPairing(draft, event.encounter, new Set());
      if (error) return error;
      addEncounter(draft, event.encounter, 'final', null);
      forfeitIfWithdrawn(draft, draft.encounters[event.encounter.id], event);
      draft.final = { encounterId: event.encounter.id, pairedAt: event.at, scheduledStart: event.scheduledStart };
      return null;
    }

    case 'finalUnpaired': {
      const encounter = draft.final ? draft.encounters[draft.final.encounterId] : undefined;
      if (!encounter || encounter.id !== event.encounterId) return fail('unknownEncounter', 'this final is not paired');
      // A final that has started stands.
      if (encounter.games.length > 0 || encounter.forfeit || draft.final?.startedAt !== undefined) {
        return fail('encounterDecided', 'the final has started and cannot be taken back');
      }
      delete draft.encounters[encounter.id];
      draft.final = null;
      return null;
    }

    case 'finalStarted':
      if (draft.final?.encounterId !== event.encounterId) return fail('unknownEncounter', 'this final is not paired');
      if (draft.final.startedAt === undefined) draft.final = { ...draft.final, startedAt: event.at };
      return null;

    case 'gameStarted':
    case 'gameReported': {
      const encounter = draft.encounters[event.encounterId];
      if (!encounter) return fail('unknownEncounter', `unknown encounter ${event.encounterId}`);
      if (encounter.teamB === null) return fail('encounterIsBye', 'a bye has no games');
      if (event.gameNumber > encounter.settings.bestOf || event.gameNumber < 1) {
        return fail('invalidGameNumber', `a best-of-${encounter.settings.bestOf} has no game ${event.gameNumber}`);
      }
      if (event.gameNumber !== nextGameNumber(encounter)) {
        return fail('gameOutOfOrder', `game ${nextGameNumber(encounter)} is next, not game ${event.gameNumber}`);
      }
      const started = encounter.games[event.gameNumber - 1];
      if (event.type === 'gameStarted') {
        if (started) return fail('gameOutOfOrder', `game ${event.gameNumber} was already started`);
        encounter.games.push({
          number: event.gameNumber,
          startedAt: event.at,
          settings: structuredClone(event.settings),
          ...(event.matchId !== undefined ? { matchId: event.matchId } : {}),
        });
        return null;
      }
      const result = {
        winner: event.winner,
        ...(event.score ? { score: { ...event.score } } : {}),
        ...(event.drawAtTimeLimit ? { drawAtTimeLimit: true } : {}),
        reportedAt: event.at,
      };
      if (started) started.result = result;
      else encounter.games.push({ number: event.gameNumber, result });
      return null;
    }

    case 'gameOverridden': {
      const encounter = draft.encounters[event.encounterId];
      if (!encounter) return fail('unknownEncounter', `unknown encounter ${event.encounterId}`);
      const game = encounter.games[event.gameNumber - 1];
      if (!game?.result) return fail('gameNotReported', `game ${event.gameNumber} has no result to override`);
      game.result = {
        winner: event.winner,
        ...(event.score ? { score: { ...event.score } } : {}),
        reportedAt: game.result.reportedAt,
        overriddenBy: event.id,
      };
      forfeitIfWithdrawn(draft, encounter, event);
      return null;
    }

    case 'scoreEntered': {
      const game = draft.encounters[event.encounterId]?.games[event.gameNumber - 1];
      // It belongs to a result: when that is taken back, or the council decides it otherwise, it is gone with it.
      if (!game?.result || game.result.overriddenBy || game.result.scoreSetBy || game.result.scoreDisputed) return null;
      const { score: _score, scoreBy: _by, ...result } = game.result;
      game.result = event.score
        ? { ...result, score: { ...event.score }, scoreBy: { playerId: event.actor, side: event.side } }
        : { ...result, scoreDisputed: true };
      return null;
    }

    case 'scoreSet': {
      const game = draft.encounters[event.encounterId]?.games[event.gameNumber - 1];
      if (!game?.result) return fail('gameNotReported', `game ${event.gameNumber} has no result`);
      if (game.result.winner !== event.winner) {
        return fail('scoreContradictsWinner', 'the score was set for another winner than the game has');
      }
      const { score: _score, scoreBy: _by, scoreDisputed: _disputed, ...result } = game.result;
      game.result = { ...result, ...(event.score ? { score: { ...event.score } } : {}), scoreSetBy: event.id };
      return null;
    }

    case 'encounterForfeited': {
      const encounter = draft.encounters[event.encounterId];
      if (!encounter) return fail('unknownEncounter', `unknown encounter ${event.encounterId}`);
      if (encounter.teamB === null) return fail('encounterIsBye', 'a bye cannot be forfeited');
      if (encounter.forfeit) return fail('alreadyForfeited', 'the encounter is already forfeited');
      encounter.forfeit = {
        by: event.by,
        cause: 'council',
        eventId: event.id,
        at: event.at,
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
      };
      return null;
    }

    case 'teamWithdrawn': {
      const team = findTeam(event.teamId);
      if (!team) return fail('unknownTeam', `unknown team ${event.teamId}`);
      if (team.withdrawn) return fail('alreadyWithdrawn', 'the team is already withdrawn');
      if (event.shortOf !== undefined && !team.formerPlayers.includes(event.shortOf)) {
        return fail('playerNotInTeam', `player ${event.shortOf} was not in team ${team.id}, which is complete`);
      }
      withdraw(draft, team, event);
      return null;
    }

    case 'teamReinstated': {
      const team = findTeam(event.teamId);
      if (!team) return fail('unknownTeam', `unknown team ${event.teamId}`);
      if (!team.withdrawn) return fail('notWithdrawn', 'the team is not withdrawn');
      if (team.players.length === 0) return fail('teamEmpty', 'the team has no players');
      if (draft.layout?.plan.format === 'roundRobin' && !draft.layout.teamOrder.includes(team.id)) {
        return fail('notInSchedule', 'the round robin schedule was made without this team');
      }
      team.withdrawn = false;
      return null;
    }

    case 'playerWithdrawn': {
      if (draft.standby.includes(event.playerId)) {
        draft.standby = draft.standby.filter((player) => player !== event.playerId);
        return null;
      }
      const team = draft.teams.find((candidate) => candidate.players.includes(event.playerId));
      if (!team) return fail('unknownPlayer', `player ${event.playerId} is not part of the tournament`);
      if (replaying && event.from !== undefined && event.from !== team.id && !team.withdrawn) {
        vacate(team, event.playerId, replaying);
        return null;
      }
      team.players = team.players.filter((player) => player !== event.playerId);
      addFormer(team, event.playerId);
      // A team without players cannot play: when the last one leaves, the team is out.
      if (team.players.length === 0 && !team.withdrawn) withdraw(draft, team, event);
      return null;
    }

    case 'playerSubstituted': {
      const team = findTeam(event.teamId);
      if (!team) return fail('unknownTeam', `unknown team ${event.teamId}`);
      const available = isAvailable(draft, event.in, event.standby);
      const until = available ? null : (replaying?.untilFor(event.in, replaying.index) ?? null);
      const index = team.players.indexOf(event.out);
      if (index === -1) {
        // How they got into this team was taken back. They are out all the same, wherever they are.
        const waited = draft.standby.includes(event.out);
        draft.standby = draft.standby.filter((player) => player !== event.out);
        const other = draft.teams.find((candidate) => candidate.players.includes(event.out));
        if (other && replaying) vacate(other, event.out, replaying);
        // The place they were to have here is still open: it goes to whoever got it from them.
        const place = replaying?.open.find((open) => open.teamId === team.id && open.wanted === event.out);
        if (place && replaying) {
          if (available) {
            putInto(draft, team, place.index, event.in);
            replaying.open.splice(replaying.open.indexOf(place), 1);
          } else {
            place.wanted = event.in;
            place.until = Math.max(place.until, until ?? 0);
          }
        }
        return waited || other || place
          ? null
          : fail('playerNotInTeam', `player ${event.out} is not in team ${team.id}`);
      }
      if (!available && (until === null || !replaying)) {
        return draft.teams.some((candidate) => candidate.players.includes(event.in))
          ? fail('playerAlreadyInTeam', `player ${event.in} already plays in a team`)
          : fail('unknownPlayer', `player ${event.in} is not part of the tournament`);
      }
      team.players.splice(index, 1);
      if (available) putInto(draft, team, index, event.in);
      // How they became available was taken back since. That does not bring back the one who is out.
      else replaying!.open.push({ teamId: team.id, index, wanted: event.in, until: until! });
      addFormer(team, event.out);
      return null;
    }

    case 'playerReinstated': {
      const team = findTeam(event.teamId);
      if (!team) return fail('unknownTeam', `unknown team ${event.teamId}`);
      const index = team.formerPlayers.indexOf(event.playerId);
      if (index === -1) return fail('playerNotInTeam', `player ${event.playerId} was never in team ${team.id}`);
      if (draft.teams.some((candidate) => candidate.players.includes(event.playerId))) {
        return fail('playerAlreadyInTeam', `player ${event.playerId} already plays in a team`);
      }
      // The team size is fixed once the teams are made, so the settings as they are now are the right ones.
      const { teamSize } = resolveSettings({ gamemode: draft.config.gamemodeSettings, tournament: draft.settings });
      if (team.players.length >= teamSize) return fail('teamFull', `team ${team.id} is complete`);
      team.players.push(event.playerId);
      team.formerPlayers.splice(index, 1);
      draft.standby = draft.standby.filter((player) => player !== event.playerId);
      // They may have come back into a place that is still open.
      if (replaying) {
        const places = replaying.open.filter((open) => open.teamId === team.id);
        if (places.length > teamSize - team.players.length) replaying.open.splice(replaying.open.indexOf(places[0]), 1);
      }
      return null;
    }

    case 'placeFilled': {
      const team = findTeam(event.teamId);
      if (!team) return fail('unknownTeam', `unknown team ${event.teamId}`);
      if (draft.teams.some((candidate) => candidate.players.includes(event.playerId))) {
        return fail('playerAlreadyInTeam', `player ${event.playerId} already plays in a team`);
      }
      const { teamSize } = resolveSettings({ gamemode: draft.config.gamemodeSettings, tournament: draft.settings });
      if (team.players.length >= teamSize) return fail('teamFull', `team ${team.id} is complete`);
      if (!isAvailable(draft, event.playerId, true)) {
        const until = replaying?.untilFor(event.playerId, replaying.index) ?? null;
        // How they came to be on standby was taken back since: they had the place up to then, now it is open again.
        if (!replaying || until === null || until <= replaying.index) {
          return fail('unknownPlayer', `player ${event.playerId} is not on standby`);
        }
        if (team.players.length + replaying.open.filter((open) => open.teamId === team.id).length >= teamSize) {
          return fail('teamFull', `team ${team.id} is complete`);
        }
        replaying.open.push({ teamId: team.id, index: team.players.length, wanted: event.playerId, until });
        return null;
      }
      putInto(draft, team, team.players.length, event.playerId);
      if (replaying) {
        const places = replaying.open.filter((open) => open.teamId === team.id);
        if (places.length > teamSize - team.players.length) replaying.open.splice(replaying.open.indexOf(places[0]), 1);
      }
      return null;
    }

    case 'standbyAdded':
      if (!draft.layout && draft.teams.length === 0) return fail('wrongPhase', 'the teams are not made yet');
      if (draft.standby.includes(event.playerId))
        return fail('playerAlreadyInTeam', 'the player is on standby already');
      if (draft.teams.some((candidate) => candidate.players.includes(event.playerId))) {
        return fail('playerAlreadyInTeam', `player ${event.playerId} already plays in a team`);
      }
      draft.standby = [...draft.standby, event.playerId];
      return null;

    case 'settingsChanged':
      draft.settings = applySettingsPatch(draft.settings, event.target, structuredClone(event.patch));
      return null;

    case 'swissRoundAdded':
    case 'swissRoundDropped':
      if (!draft.layout) return fail('wrongPhase', 'the layout is not frozen');
      if (draft.layout.plan.format !== 'swiss') return fail('notSwiss', 'only Swiss has a variable number of rounds');
      draft.roundAdjust += event.type === 'swissRoundAdded' ? 1 : -1;
      return null;

    case 'paused':
      if (draft.paused) return fail('paused', 'the tournament is already paused');
      draft.paused = { at: event.at, ...(event.reason !== undefined ? { reason: event.reason } : {}) };
      return null;

    case 'resumed':
      if (!draft.paused) return fail('notPaused', 'the tournament is not paused');
      draft.paused = null;
      return null;

    case 'tournamentCancelled':
      // What comes after it in the log still applies (nothing is unplayed); the tournament just stays cancelled
      // until this event is reverted.
      if (draft.cancelled) return fail('cancelled', 'the tournament is already cancelled');
      draft.cancelled = {
        at: event.at,
        eventId: event.id,
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
      };
      return null;

    case 'noShowRecorded':
      draft.noShows.push({
        eventId: event.id,
        at: event.at,
        kind: event.kind,
        ...(event.teamId !== undefined ? { teamId: event.teamId } : {}),
        ...(event.playerId !== undefined ? { playerId: event.playerId } : {}),
        ...(event.encounterId !== undefined ? { encounterId: event.encounterId } : {}),
        ...(event.note !== undefined ? { note: event.note } : {}),
      });
      return null;

    case 'warningAcknowledged':
      draft.acknowledgements.push({
        eventId: event.id,
        at: event.at,
        warning: event.warning,
        finalists: [...event.finalists],
        topTwo: [...event.topTwo],
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
      });
      return null;

    case 'eventReverted':
      // Handled by replay(): a revert changes which earlier events count.
      return null;
  }
}

/** How many players each team has, with the places that are only open until a revert is reached. */
const strengths = (draft: Draft, open: readonly OpenPlace[] = []): Map<string, number> =>
  new Map(
    draft.teams.map((team) => [team.id, team.players.length + open.filter((place) => place.teamId === team.id).length]),
  );

/** Keeps `shortSince` of the teams: `before` is how many players they had before this event. */
function noteShortTeams(
  draft: Draft,
  before: ReadonlyMap<string, number>,
  event: TournamentEvent,
  open: readonly OpenPlace[] = [],
): void {
  for (const [teamId, now] of strengths(draft, open)) {
    const was = before.get(teamId);
    if (was === undefined || was === now) continue;
    const team = draft.teams.find((candidate) => candidate.id === teamId)!;
    if (now < was) team.shortSince = { eventId: event.id, at: event.at };
    else if (team.shortSince) {
      const { teamSize } = resolveSettings({ gamemode: draft.config.gamemodeSettings, tournament: draft.settings });
      if (now >= teamSize) delete team.shortSince;
    }
  }
}

function addFormer(team: { formerPlayers: string[] }, playerId: string): void {
  if (!team.formerPlayers.includes(playerId)) team.formerPlayers.push(playerId);
}

function checkRevert(events: readonly TournamentEvent[], index: number): TournamentError | null {
  const event = events[index];
  if (event.type !== 'eventReverted') return null;
  const targetIndex = events.findIndex((candidate) => candidate.id === event.targetId);
  if (targetIndex === -1 || targetIndex >= index) return fail('unknownEvent', `unknown event ${event.targetId}`);
  if (!isRevertible(events[targetIndex])) {
    return fail('notRevertible', `a ${events[targetIndex].type} event cannot be reverted`);
  }
  return null;
}

/** See Replaying.untilFor. */
function availability(
  events: readonly TournamentEvent[],
  invalid: ReadonlyMap<number, ErrorCode>,
): Replaying['untilFor'] {
  const roots = new Map<EventId, TournamentEvent>();
  /** Per player: the reverts (also of reverts) of what is about them. */
  const reverts = new Map<string, number[]>();
  const all: number[] = [];
  /** The reverts since the last other event. One that takes back the one right before it leaves no trace. */
  let recent: Array<{ id: EventId; forget: () => void }> = [];
  const add = (list: number[], index: number): (() => void) => {
    list.push(index);
    return () => void list.splice(list.indexOf(index), 1);
  };
  events.forEach((event, index) => {
    if (invalid.has(index)) return;
    const root = event.type === 'eventReverted' ? roots.get(event.targetId) : event;
    if (!root) return;
    roots.set(event.id, root);
    if (event.type !== 'eventReverted') {
      recent = [];
      return;
    }
    if (recent[recent.length - 1]?.id === event.targetId) {
      recent.pop()!.forget();
      return;
    }
    const about = [
      ...('playerId' in root && root.playerId ? [root.playerId] : []),
      ...(root.type === 'playerSubstituted' ? [root.in, root.out] : []),
    ];
    for (const playerId of about) if (!reverts.has(playerId)) reverts.set(playerId, []);
    const undo = [all, ...about.map((playerId) => reverts.get(playerId)!)].map((list) => add(list, index));
    recent.push({ id: event.id, forget: () => undo.forEach((forget) => forget()) });
  });
  // Without one that is about them: the first after the event. It stays the same however long the log gets.
  return (playerId, index) =>
    reverts.get(playerId)?.slice(-1)[0] ?? all.find((revert) => revert > index) ?? all[all.length - 1] ?? null;
}

/**
 * The state for a configuration and an event log. Never throws.
 *
 * 1. Reverts are resolved first, from the end of the log: an eventReverted that is not itself reverted switches
 *    its target off. Reverting a revert therefore switches the original event back on.
 * 2. The remaining events are applied in order. An event that no longer applies (because something it built on
 *    is reverted now) is skipped and listed in `skipped`; it applies again as soon as its basis is back.
 *    One exception: who was replaced in a team is out even if whoever was to replace them is not available any more.
 *    From the revert on, their place is open (see fillOpenPlaces).
 *
 * The result only depends on the arguments, so replaying a stored log after a restart gives the same state.
 */
export function replay(config: TournamentConfig, events: readonly TournamentEvent[]): TournamentState {
  const draft = emptyDraft(config);

  const seenIds = new Set<EventId>();
  const invalid = new Map<number, ErrorCode>();
  events.forEach((event, index) => {
    if (seenIds.has(event.id)) invalid.set(index, 'duplicateEventId');
    seenIds.add(event.id);
    const error = invalid.has(index) ? null : checkRevert(events, index);
    if (error) invalid.set(index, error.code);
  });

  const off = new Set<EventId>();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type === 'eventReverted' && !invalid.has(index) && !off.has(event.id)) off.add(event.targetId);
  }

  const untilFor = availability(events, invalid);
  const replaying: Replaying = {
    index: 0,
    open: [],
    untilFor,
    staysOpen: ({ wanted, until }) => {
      const revert = events[until]?.type === 'eventReverted' ? until : untilFor(wanted, until);
      const event = revert === null ? undefined : events[revert];
      return event?.type === 'eventReverted' && event.placesStayOpen === true;
    },
  };
  events.forEach((event, index) => {
    replaying.index = index;
    const before = strengths(draft, replaying.open);
    const invalidCode = invalid.get(index);
    if (invalidCode) {
      draft.skipped.push({ eventId: event.id, code: invalidCode });
    } else if (off.has(event.id)) {
      draft.reverted.push(event.id);
    } else {
      const error = reduce(draft, event, replaying);
      if (error) draft.skipped.push({ eventId: event.id, code: error.code });
    }
    if (replaying.open.length > 0) fillOpenPlaces(draft, replaying, event);
    noteShortTeams(draft, before, event, replaying.open);
  });

  return { ...draft, events: events.map((event) => structuredClone(event)) };
}

/**
 * Appends one event. Returns the new state, or a typed error when the event does not apply; the given state is
 * never modified. An eventReverted replays the whole log, everything else is applied on top of the state.
 */
export function applyEvent(state: TournamentState, event: TournamentEvent): ApplyResult {
  if (state.events.some((existing) => existing.id === event.id)) {
    return { ok: false, error: fail('duplicateEventId', `event ${event.id} is already in the log`) };
  }
  if (event.type === 'eventReverted') {
    const events = [...state.events, event];
    const error = checkRevert(events, events.length - 1);
    if (error) return { ok: false, error };
    if (state.reverted.includes(event.targetId)) {
      return { ok: false, error: fail('alreadyReverted', `event ${event.targetId} is already reverted`) };
    }
    return { ok: true, state: replay(state.config, events) };
  }
  const { events, ...rest } = state;
  const draft = copyForChange(rest);
  const before = strengths(draft);
  const error = reduce(draft, event);
  if (error) return { ok: false, error };
  noteShortTeams(draft, before, event);
  return { ok: true, state: { ...draft, events: [...events, structuredClone(event)] } };
}

/** Appends several events, all or nothing. */
export function applyEvents(state: TournamentState, events: readonly TournamentEvent[]): ApplyResult {
  let current = state;
  for (const event of events) {
    const result = applyEvent(current, event);
    if (!result.ok) return result;
    current = result.state;
  }
  return { ok: true, state: current };
}
