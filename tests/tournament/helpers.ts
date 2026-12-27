import {
  admitToStandby,
  applyEvents,
  CommandContext,
  CommandResult,
  createTournament,
  encountersWaitingForPlayers,
  fillPlace,
  finaliseTeams,
  forfeitEncounter,
  freezeLayout,
  getPhase,
  isShort,
  revertEvent,
  SettingsOverrides,
  TeamInit,
  TournamentConfig,
  TournamentState,
} from '../../src/tournament';

export const T0 = 1_800_000_000_000;
export const MINUTE = 60_000;

export const system = (now: number = T0): CommandContext => ({ now, actor: 'system', role: 'system' });
export const council = (now: number = T0, actor: string = 'council-1'): CommandContext => ({
  now,
  actor,
  role: 'council',
});
export const player = (id: string, now: number = T0): CommandContext => ({ now, actor: id, role: 'player' });

/** Teams T1..Tn (T1 is seed 1) with players T1a, T1b, ... */
export function makeTeams(count: number, teamSize: number = 2): TeamInit[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `T${i + 1}`,
    name: `Team ${i + 1}`,
    players: Array.from({ length: teamSize }, (__, p) => `T${i + 1}${String.fromCharCode(97 + p)}`),
    rating: 100 - i,
    seed: i + 1,
  }));
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** Applies the events of a command that must succeed. The states are frozen, so any mutation would throw. */
export function run(state: TournamentState, result: CommandResult): TournamentState {
  if (!result.ok) throw new Error(`command rejected: ${result.error.code} ${result.error.message}`);
  const applied = applyEvents(state, result.events);
  if (!applied.ok) throw new Error(`events rejected: ${applied.error.code} ${applied.error.message}`);
  return deepFreeze(applied.state);
}

/** An undo as it is in logs from before the council decided about every open place, see placesStayOpen. */
export function oldRevert(state: TournamentState, eventId: string): CommandResult {
  const result = revertEvent(state, { eventId }, council());
  if (!result.ok) return result;
  return {
    ok: true,
    events: result.events.map((event) => {
      if (event.type !== 'eventReverted') return event;
      const { placesStayOpen: _new, ...old } = event;
      return old;
    }),
  };
}

export function errorCode(result: CommandResult): string | null {
  return result.ok ? null : result.error.code;
}

export function makeConfig(settings: SettingsOverrides = {}, seed: number = 1): TournamentConfig {
  return { id: 'weekly', name: 'Weekly', seed, settings };
}

/** A tournament with `count` teams, teams finalised and layout frozen. */
export function started(count: number, settings: SettingsOverrides = {}, seed: number = 1): TournamentState {
  let state = deepFreeze(createTournament(makeConfig(settings, seed)));
  state = run(state, finaliseTeams(state, { teams: makeTeams(count), standby: ['sub1', 'sub2'] }, system()));
  return run(state, freezeLayout(state, system()));
}

/** What becomes of the encounters that wait for a player: the council fills the place, or they are forfeited. */
export function settleShort(state: TournamentState, substitute: string, fill: boolean): CommandResult {
  const [encounter] = encountersWaitingForPlayers(state);
  const team = [encounter?.teamA, encounter?.teamB].find((id) => isShort(state, id ?? null));
  if (!encounter || !team) throw new Error(`nothing to do in phase ${getPhase(state)}`);
  if (fill && getPhase(state) === 'rounds') {
    const admitted = admitToStandby(state, { playerId: substitute }, council());
    if (!admitted.ok) return admitted;
    const applied = applyEvents(state, admitted.events);
    if (!applied.ok) return applied;
    const filled = fillPlace(applied.state, { teamId: team, playerId: substitute }, council());
    return filled.ok ? { ok: true, events: [...admitted.events, ...filled.events] } : filled;
  }
  return forfeitEncounter(state, { encounterId: encounter.id, by: encounter.teamA === team ? 'A' : 'B' }, council());
}
