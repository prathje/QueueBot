/**
 * Teams with an open place. Nobody but the council puts a player into a team, so such a team waits, but the evening does
 * not wait with it for ever. Pure: which encounters wait, until when, and what that costs the team.
 *
 * The rule: the first encounter that is due while the place is open waits `shortTeamWaitMinutes` for the council and is
 * then forfeited. The time is given once for each open place: whatever the team has to play after that is forfeited when
 * it is due, until the place is filled. Such a forfeit counts as a missed ready-up, and after `maxMissedReadyUps` of them
 * the team is out. A pause, an undo, a game the council starts again and a restart of the bot give the whole time again.
 */
import { currentSettings, encountersWaitingForPlayers, isShort, scheduledStartOf } from '../queries';
import type { EncounterState, TeamState, TournamentState } from '../types';
import { runSettingsOf } from './running';

/** The note of the no-show of a team whose place was still open. */
export const PLACE_OPEN = 'a place in the team was still open when the time was up';
/** The note of the no-show of a player who was still in another match: it does not count against them. */
export const BUSY = 'still in another match when the game was due';

export const shortTeamsOf = (state: TournamentState): TeamState[] =>
  state.teams.filter((team) => isShort(state, team.id));

export interface WaitingEncounter {
  encounter: EncounterState;
  /** The teams with an open place, and when each of them forfeits; null: not at all, the council decides. */
  teams: Array<{ team: TeamState; deadline: number | null }>;
}

/** The last time something gave the council a new chance: it undid something, or the tournament went on. */
function freshStart(state: TournamentState): number {
  let at = 0;
  for (const event of state.events) {
    if (event.type === 'resumed' || event.type === 'eventReverted' || event.type === 'teamReinstated') at = event.at;
  }
  return at;
}

/** The forfeits a team has got since this place is open. */
const forfeitsOf = (state: TournamentState, team: TeamState): number =>
  state.noShows.filter(
    ({ teamId, note, at }) => teamId === team.id && note === PLACE_OPEN && at >= (team.shortSince?.at ?? 0),
  ).length;

/**
 * The encounters that are due and wait for a player. `watchingSince`: no wait began before this (the bot was not there,
 * or the council has just ended a game to have it played again).
 */
export function waitingEncounters(state: TournamentState, now: number, watchingSince = 0): WaitingEncounter[] {
  const { onReadyTimeout, shortTeamWaitMinutes } = runSettingsOf(currentSettings(state));
  const fresh = Math.max(freshStart(state), watchingSince);
  return encountersWaitingForPlayers(state, now).map((encounter) => ({
    encounter,
    teams: shortTeamsOf(state)
      .filter((team) => team.id === encounter.teamA || team.id === encounter.teamB)
      .map((team) => {
        const start = scheduledStartOf(state, encounter);
        const lastGame = Math.max(0, ...encounter.games.map((game) => game.result?.reportedAt ?? 0));
        const since = Math.max(start, team.shortSince?.at ?? 0, lastGame, fresh);
        const waited = forfeitsOf(state, team) > 0 && fresh <= lastForfeit(state, team);
        return {
          team,
          deadline: onReadyTimeout === 'council' ? null : waited ? start : since + shortTeamWaitMinutes * 60_000,
        };
      }),
  }));
}

const lastForfeit = (state: TournamentState, team: TeamState): number =>
  Math.max(
    0,
    ...state.noShows.flatMap(({ teamId, note, at }) => (teamId === team.id && note === PLACE_OPEN ? [at] : [])),
  );

/**
 * How many ready-ups a team has missed, for `maxMissedReadyUps`: those of the players who are still in it (who left or
 * was replaced took theirs with them), and the encounters it forfeited for the place that is open now. Ready-ups, not
 * players: two absent players in one match are one.
 */
export function missedReadyUps(state: TournamentState, teamId: string): number {
  const team = state.teams.find((candidate) => candidate.id === teamId);
  if (!team) return 0;
  const counted = state.noShows.filter(
    (noShow) =>
      noShow.kind === 'missedReadyUp' &&
      noShow.teamId === teamId &&
      noShow.note !== BUSY &&
      (noShow.playerId !== undefined
        ? team.players.includes(noShow.playerId)
        : noShow.note === PLACE_OPEN && team.shortSince !== undefined && noShow.at >= team.shortSince.at),
  );
  return new Set(counted.map((noShow) => noShow.encounterId)).size;
}
