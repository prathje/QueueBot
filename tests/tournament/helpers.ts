import {
  applyEvents,
  CommandContext,
  CommandResult,
  createTournament,
  finaliseTeams,
  freezeLayout,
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
