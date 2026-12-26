import {
  EncounterKind,
  SettingsLevels,
  SettingsOverrides,
  SettingsPatch,
  SettingsScope,
  SettingsTarget,
  Stage,
  TournamentSettings,
} from './types';

export const DEFAULT_SETTINGS: TournamentSettings = {
  teamSize: 2,
  minTeams: 4,
  mapTimeLimitMinutes: 10,
  breakMinutes: 5,
  overheadMinutes: 4,
  bestOf: 1,
  maxDurationMinutes: 150,
  swissRounds: 'auto',
  draftMethod: 'fair',
  mapSelection: { mode: 'random' },
  autoMoveVoice: true,
  autoEnrollVoters: false,
  rated: true,
  readyTimeoutSeconds: 180,
  drawRule: 'overtime',
  allowDraws: false,
  extra: {},
};

/** Built-in overrides below every other level: the final is a best-of-3. */
export const BUILTIN_OVERRIDES: SettingsOverrides = { kind: { final: { bestOf: 3 } } };

const OPTIONAL_KEYS: ReadonlyArray<keyof TournamentSettings> = ['maxTeams', 'maxParallelEncounters'];

function mergePatch(settings: TournamentSettings, patch: SettingsPatch | undefined): TournamentSettings {
  if (!patch) return settings;
  const result: Record<string, unknown> = { ...settings };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      if (OPTIONAL_KEYS.includes(key as keyof TournamentSettings)) delete result[key];
      continue;
    }
    if (key === 'extra') {
      result.extra = { ...settings.extra, ...(value as Record<string, unknown>) };
    } else if (key === 'mapSelection') {
      result.mapSelection = { ...(value as object) };
    } else {
      result[key] = value;
    }
  }
  return result as unknown as TournamentSettings;
}

/**
 * The settings that apply to an encounter of the given stage and kind.
 *
 * Order, each step overriding the one before: built-in defaults -> gamemode -> tournament -> stage -> encounter
 * kind. A level (gamemode, tournament) can itself say something about a stage or a kind; the more specific scope
 * always wins over the more general one, and within the same scope the tournament wins over the gamemode. So a
 * gamemode that sets `bestOf: 1` does not turn the final (built-in best-of-3) into a best-of-1, while
 * `kind.final.bestOf` at any level does.
 */
export function resolveSettings(levels: SettingsLevels = {}, scope: SettingsScope = {}): TournamentSettings {
  const stage: Stage = scope.stage ?? 'main';
  const kind: EncounterKind = scope.kind ?? (stage === 'final' ? 'final' : 'regular');
  const layers: SettingsOverrides[] = [BUILTIN_OVERRIDES, levels.gamemode ?? {}, levels.tournament ?? {}];

  let result: TournamentSettings = {
    ...DEFAULT_SETTINGS,
    mapSelection: { ...DEFAULT_SETTINGS.mapSelection },
    extra: {},
  };
  for (const layer of layers) result = mergePatch(result, layer.base);
  for (const layer of layers) result = mergePatch(result, layer.stage?.[stage]);
  for (const layer of layers) result = mergePatch(result, layer.kind?.[kind]);
  return result;
}

/** Returns new overrides with the patch merged into the targeted scope. Does not modify its input. */
export function applySettingsPatch(
  overrides: SettingsOverrides,
  target: SettingsTarget,
  patch: SettingsPatch,
): SettingsOverrides {
  const merge = (current: SettingsPatch | undefined): SettingsPatch => {
    const merged: SettingsPatch = { ...(current ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (key === 'extra' && value !== null) {
        merged.extra = { ...(current?.extra ?? {}), ...(value as Record<string, unknown>) };
      } else {
        (merged as Record<string, unknown>)[key] = value;
      }
    }
    return merged;
  };
  if (target.level === 'base') return { ...overrides, base: merge(overrides.base) };
  if (target.level === 'stage') {
    return {
      ...overrides,
      stage: { ...(overrides.stage ?? {}), [target.stage]: merge(overrides.stage?.[target.stage]) },
    };
  }
  return { ...overrides, kind: { ...(overrides.kind ?? {}), [target.kind]: merge(overrides.kind?.[target.kind]) } };
}

const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Problems of a patch, in plain words. Empty when it is fine. */
export function validateSettingsPatch(patch: SettingsPatch): string[] {
  const issues: string[] = [];
  const known = new Set<string>([...Object.keys(DEFAULT_SETTINGS), ...OPTIONAL_KEYS]);
  for (const [key, value] of Object.entries(patch)) {
    if (!known.has(key)) {
      issues.push(`unknown setting '${key}' (use 'extra' for custom values)`);
      continue;
    }
    if (value === undefined || value === null) continue;
    switch (key as keyof TournamentSettings) {
      case 'teamSize':
      case 'maxParallelEncounters':
        if (!isInt(value) || value < 1) issues.push(`${key} must be a whole number of at least 1`);
        break;
      case 'minTeams':
      case 'maxTeams':
        if (!isInt(value) || value < 2) issues.push(`${key} must be a whole number of at least 2`);
        break;
      case 'bestOf':
        if (!isInt(value) || value < 1 || value % 2 === 0) issues.push('bestOf must be an odd whole number');
        break;
      case 'mapTimeLimitMinutes':
      case 'maxDurationMinutes':
        if (!isNumber(value) || value <= 0) issues.push(`${key} must be a positive number`);
        break;
      case 'swissRounds':
        if (value !== 'auto' && (!isInt(value) || value < 1)) {
          issues.push("swissRounds must be 'auto' or a whole number of at least 1");
        }
        break;
      case 'breakMinutes':
      case 'overheadMinutes':
      case 'readyTimeoutSeconds':
        if (!isNumber(value) || value < 0) issues.push(`${key} must not be negative`);
        break;
      case 'draftMethod':
        if (value !== 'fair' && value !== 'random') issues.push("draftMethod must be 'fair' or 'random'");
        break;
      case 'drawRule':
        if (value !== 'overtime' && value !== 'higherSeed') issues.push("drawRule must be 'overtime' or 'higherSeed'");
        break;
      case 'mapSelection': {
        const mode = (value as { mode?: unknown }).mode;
        if (mode !== 'random' && mode !== 'ban' && mode !== 'vote') {
          issues.push("mapSelection.mode must be 'random', 'ban' or 'vote'");
        }
        break;
      }
      case 'autoMoveVoice':
      case 'autoEnrollVoters':
      case 'rated':
      case 'allowDraws':
        if (typeof value !== 'boolean') issues.push(`${key} must be true or false`);
        break;
      case 'extra':
        if (typeof value !== 'object' || Array.isArray(value)) issues.push('extra must be an object');
        break;
    }
  }
  return issues;
}
