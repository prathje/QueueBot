/**
 * How many players a team has, as it can change before the teams are drawn: by hand (the council), or by the bot when
 * the tournament is set to `auto`. Pure.
 *
 * What was decided is kept with the tournament (`meta.size`) on top of the settings of the core's log, because it goes
 * together with the premade teams, which are there, too. The log hears of it when the teams are made: the event that
 * has the teams also has their size (`sizeForLog`).
 *
 * A conversion keeps the premade teams that fit. With more players per team they have a free place; a team that has
 * more members than fit is dissolved, there is no fair way to pick who leaves.
 */
import type { MapSelectionConfig } from '../../services/map_selection';
import type { GamemodeConfig } from '../../types';
import { computeCapacity } from '../capacity';
import { applySettingsPatch } from '../settings';
import type { TournamentRecord } from '../storage/types';
import type { SettingsOverrides, SettingsPatch } from '../types';
import { activeEnrolments, CapacityRules, resettle } from './enrolment';
import { MAX_TEAM_SIZE } from './limits';
import { closesAt, CouncilAction, isSizeMeta, ServiceMeta } from './meta';
import { closeCheckIn } from './running';
import { plural } from '../../utils/text';
import { allTeams, dissolveTeam, membersOf, PremadeTeam, refundTeam, takeOut, teamById } from './teams';

/** auto: teams of three if there are enough players for them, else of two. */
export type TeamSizeMode = 'fixed' | 'auto';
export const AUTO_SMALL = 2;
export const AUTO_LARGE = 3;
/** The bot does not convert any more when check-in closes sooner than this: nobody could react. */
export const MIN_LEFT_FOR_AUTO_MS = 3 * 60 * 1000;

type MapSelection = Partial<MapSelectionConfig> & Pick<MapSelectionConfig, 'mode'>;

export interface SizeState {
  teamSize: number;
  mode: TeamSizeMode;
  /** How maps are selected with this size; absent: as the tournament was created. */
  mapSelection?: MapSelection;
}

/** `meta.size`. Absent: as the tournament was created, and it stays so. */
export interface SizeMeta {
  teamSize?: number;
  mode?: TeamSizeMode;
  mapSelection?: MapSelection;
  /** auto: when the bot looked whether there are enough players for the larger teams. It does so once. */
  decidedAt?: number;
  /** The last conversion, for the players to read. */
  last?: { at: number; from: number; dissolved: number };
}

export interface BrokenTeam {
  team: PremadeTeam;
  /** Who was taken out of it. */
  members: string[];
}

export interface SizeEffect {
  kind: 'sizeSet';
  from: SizeState;
  /** What was decided: the size, the mode or both. */
  to: Partial<SizeState>;
  /** The members of every team right before it. */
  had: Record<string, string[]>;
  /** The teams that lost members by it, as they were. */
  broken: BrokenTeam[];
  /** The teams that got theirs back (by an undo). */
  restored?: string[];
}

// --- which sizes there are -------------------------------------------------------------------------------------------

export interface SizeChoice {
  teamSize: number;
  mapSelection?: MapSelection;
}

const sizeOfQueue = ({ playerCount }: { playerCount: number }): number => playerCount / 2;

/**
 * How the maps of a match with teams of this size are selected: as in the gamemode's queue of that size (bans, if the
 * queue bans). Undefined: there is none, or it does not say, and maps are drawn at random (from the pools of all
 * queues, see mapPoolFor); or the gamemode's own tournament settings say it, and they win.
 */
export function mapSelectionFor(gamemode: GamemodeConfig, teamSize: number): MapSelection | undefined {
  if (gamemode.tournament?.settings?.base?.mapSelection !== undefined) return undefined;
  const queue = gamemode.queues.find((candidate) => sizeOfQueue(candidate) === teamSize);
  return queue?.mapSelection?.mode && { ...queue.mapSelection, mode: queue.mapSelection.mode };
}

/** The sizes a tournament can be converted to: those the gamemode has a queue for. */
export function sizesOf(gamemode: GamemodeConfig): SizeChoice[] {
  const sizes = gamemode.queues
    .map(sizeOfQueue)
    .filter((size) => Number.isInteger(size) && size >= 1 && size <= MAX_TEAM_SIZE);
  return [...new Set(sizes)]
    .sort((a, b) => a - b)
    .map((teamSize) => {
      if (gamemode.tournament?.settings?.base?.mapSelection !== undefined) return { teamSize };
      // Said in so many words: it replaces that of the size before.
      return { teamSize, mapSelection: mapSelectionFor(gamemode, teamSize) ?? { mode: 'random' } };
    });
}

export const canBeAuto = (sizes: readonly SizeChoice[]): boolean =>
  [AUTO_SMALL, AUTO_LARGE].every((size) => sizes.some(({ teamSize }) => teamSize === size));

// --- on top of the settings of the log -------------------------------------------------------------------------------

/** The settings of the tournament with what was decided about the size before the start. */
export function withSize(
  settings: SettingsOverrides,
  record: Pick<TournamentRecord, 'config'>,
  meta: { size?: SizeMeta; run?: unknown } | undefined,
): SettingsOverrides {
  const patch = sizeForLog(settings, record, meta);
  return patch ? applySettingsPatch(settings, { level: 'base' }, patch) : settings;
}

/** What the log does not know yet about the size; null: nothing. */
export function sizeForLog(
  settings: SettingsOverrides,
  record: Pick<TournamentRecord, 'config'>,
  meta: { size?: SizeMeta; run?: unknown } | undefined,
): SettingsPatch | null {
  const size = meta?.size;
  // From the start on it is in the log.
  if (!isSizeMeta(size) || meta?.run) return null;
  // Set by the council meanwhile: that goes before what comes from the queue.
  const own =
    JSON.stringify(settings.base?.mapSelection) !== JSON.stringify(record.config.settings?.base?.mapSelection);
  const patch: SettingsPatch = {
    ...(size.teamSize !== undefined && size.teamSize !== settings.base?.teamSize ? { teamSize: size.teamSize } : {}),
    ...(size.mapSelection && !own ? { mapSelection: size.mapSelection } : {}),
  };
  return Object.keys(patch).length > 0 ? patch : null;
}

export const teamsOfSize = (teamSize: number): string =>
  teamSize === 1 ? 'single players (1v1)' : `teams of ${teamSize}`;

/** "converted the tournament to **teams of 3** (it was teams of 2)" */
export function describeSize({ from, to, broken }: SizeEffect): string {
  const { teamSize = from.teamSize, mode = from.mode } = to;
  const changed = teamSize !== from.teamSize;
  const auto =
    mode === from.mode
      ? ''
      : mode === 'auto'
        ? 'set the team size to **automatic** (teams of three if there are enough players, else of two)'
        : 'set the team size to **fixed**';
  const size = changed
    ? `converted the tournament to **${teamsOfSize(teamSize)}** (it was ${teamsOfSize(from.teamSize)})`
    : '';
  const out = broken.length > 0 ? `, with changes to ${plural(broken.length, 'premade team')}` : '';
  return ([size, auto].filter((part) => part !== '').join(' and ') || 'left the team size as it is') + out;
}

export const modeOf = (meta: Pick<ServiceMeta, 'size'>): TeamSizeMode => meta.size?.mode ?? 'fixed';

export const sizeStateOf = (meta: ServiceMeta, teamSize: number): SizeState => ({
  teamSize,
  mode: modeOf(meta),
  ...(meta.size?.mapSelection ? { mapSelection: meta.size.mapSelection } : {}),
});

// --- converting ------------------------------------------------------------------------------------------------------

export interface Converted {
  meta: ServiceMeta;
  effect: SizeEffect;
}

const snapshot = (meta: ServiceMeta): Record<string, string[]> =>
  Object.fromEntries(allTeams(meta).map((team) => [team.id, membersOf(meta, team.id).map(({ playerId }) => playerId)]));

/**
 * The tournament with teams of another size. `first`: the members some teams had before they grew; those stay when a
 * team has too many now, instead of the team being dissolved.
 */
export function convertTo(
  meta: ServiceMeta,
  to: Partial<SizeState>,
  rules: CapacityRules,
  now: number,
  first: Record<string, string[]> = {},
  /** Who counts as a member at all, when not everybody can play any more. */
  isThere: (playerId: string) => boolean = () => true,
): Converted {
  const from = sizeStateOf(meta, rules.teamSize);
  const teamSize = to.teamSize ?? from.teamSize;
  const had = snapshot(meta);
  const broken: BrokenTeam[] = [];
  let next = meta;
  let dissolved = 0;
  for (const team of allTeams(meta)) {
    const members = had[team.id].filter(isThere);
    if (members.length <= teamSize || teamSize === from.teamSize) continue;
    const stay = members.filter((playerId) => first[team.id]?.includes(playerId));
    const out = stay.length > 0 && stay.length <= teamSize ? members.filter((id) => !stay.includes(id)) : members;
    broken.push({ team, members: out });
    next = takeOut(next, out);
    if (out.length === members.length) {
      // Whoever is not there does not keep the team alone.
      next = dissolveTeam(next, team.id) ?? next;
      dissolved++;
      next = refundTeam(next, team.captain, -1);
    }
  }
  const changes = teamSize !== from.teamSize;
  const { mapSelection: _maps, last: _last, ...size } = next.size ?? {};
  const { mapSelection } = to.teamSize === undefined ? from : to;
  const last = changes ? { at: now, from: from.teamSize, dissolved } : next.size?.last;
  next = {
    ...next,
    size: {
      ...size,
      teamSize,
      mode: to.mode ?? from.mode,
      ...(mapSelection ? { mapSelection } : {}),
      ...(last ? { last } : {}),
    },
  };
  return {
    meta: changes ? resettle(next, { ...rules, teamSize }, now) : next,
    effect: { kind: 'sizeSet', from, to, had, broken },
  };
}

/**
 * What the council picked on the console: a size, or that it is automatic. That starts with the smaller size; when
 * check-in is open already, the number of players decides at once.
 */
export function convertByHand(
  meta: ServiceMeta,
  wanted: number | 'auto',
  sizes: readonly SizeChoice[],
  rules: CapacityRules,
  now: number,
): Converted | null {
  const checkin = meta.phase === 'checkin';
  const size = wanted !== 'auto' ? wanted : checkin ? autoSizeFor(activeEnrolments(meta).length, rules) : AUTO_SMALL;
  const choice = sizes.find(({ teamSize }) => teamSize === size);
  if (!choice || (wanted === 'auto' && !canBeAuto(sizes))) return null;
  const mode: TeamSizeMode = wanted === 'auto' ? 'auto' : 'fixed';
  if (size === rules.teamSize && mode === modeOf(meta)) return null;
  const { decidedAt: _decidedAt, ...before } = meta.size ?? {};
  const undecided = { ...meta, size: { ...before, ...(checkin ? { decidedAt: now } : {}) } };
  return convertTo(undecided, { ...choice, mode }, rules, now);
}

/** The premade teams that ended with this. */
export const dissolvedBy = (meta: ServiceMeta, effect: SizeEffect): PremadeTeam[] =>
  effect.broken.map(({ team }) => team).filter((team) => teamById(meta, team.id) === null);

/** The premade teams that have more places than before, and not enough players. */
export function openedBy(meta: ServiceMeta, { from, to }: SizeEffect): PremadeTeam[] {
  const { teamSize = from.teamSize } = to;
  if (teamSize <= from.teamSize) return [];
  return allTeams(meta).filter((team) => membersOf(meta, team.id).length < teamSize);
}

// --- by the number of players ----------------------------------------------------------------------------------------

/** Whether so many players are enough for the smallest tournament with teams of this size. */
const enoughFor = (players: number, teamSize: number, rules: CapacityRules): boolean =>
  computeCapacity({
    signUps: Array.from({ length: players }, (_, index) => ({ kind: 'player' as const, id: String(index) })),
    ...rules,
    teamSize,
  }).canStart;

export const autoSizeFor = (players: number, rules: CapacityRules): number =>
  enoughFor(players, AUTO_LARGE, rules) ? AUTO_LARGE : AUTO_SMALL;

/**
 * Check-in is open: the one time the bot looks at the number of players who are signed up. With enough of them for
 * `minTeams` teams of three it converts. Null: it is not (or was already) its turn, or check-in closes too soon.
 */
export function decideAtCheckin(
  meta: ServiceMeta,
  rules: CapacityRules,
  sizes: readonly SizeChoice[],
  now: number,
): { meta: ServiceMeta; effect?: SizeEffect; players: number } | null {
  if (meta.phase !== 'checkin' || modeOf(meta) !== 'auto' || meta.size?.decidedAt !== undefined) return null;
  const players = activeEnrolments(meta).length;
  const decided: ServiceMeta = { ...meta, size: { ...meta.size, decidedAt: now } };
  const choice = sizes.find(({ teamSize }) => teamSize === AUTO_LARGE);
  const wanted = autoSizeFor(players, rules);
  if (wanted !== AUTO_LARGE || !choice || rules.teamSize === AUTO_LARGE) return { meta: decided, players };
  // Too late is no decision: should the start be postponed, there is time for it.
  if (closesAt(meta) - now < MIN_LEFT_FOR_AUTO_MS) return null;
  return { ...convertTo(decided, choice, rules, now), players };
}

/**
 * Check-in closes: too few are there for the teams of three, but enough for teams of two. Only while the tournament is
 * on `auto`. `left`: who is not in the server any more.
 */
export function fallBack(
  meta: ServiceMeta,
  rules: CapacityRules,
  sizes: readonly SizeChoice[],
  left: ReadonlySet<string>,
  now: number,
): (Converted & { players: number }) | null {
  if (meta.phase !== 'checkin' || modeOf(meta) !== 'auto' || rules.teamSize !== AUTO_LARGE) return null;
  const choice = sizes.find(({ teamSize }) => teamSize === AUTO_SMALL);
  if (!choice || closeCheckIn(meta, rules, left).canStart) return null;
  const small = closeCheckIn(meta, { ...rules, teamSize: AUTO_SMALL }, left);
  if (!small.canStart) return null;
  // A team of three of whom two are here is a team of two now.
  const here = new Set([...small.admitted, ...small.standby]);
  const converted = convertTo(meta, choice, rules, now, {}, (playerId) => here.has(playerId));
  return { ...converted, players: small.admitted.length + small.standby.length };
}

/**
 * The start was moved so far that check-in is closed again: the bot looks once more when it opens. Not after the
 * council has taken back what the bot decided.
 */
export function decideAgain(meta: ServiceMeta): ServiceMeta {
  if (meta.size?.decidedAt === undefined || (meta.size.teamSize ?? AUTO_SMALL) !== AUTO_SMALL) return meta;
  const refused = (meta.council?.actions ?? []).some(
    ({ by, effect, undoneBy }) => by === 'system' && effect?.kind === 'sizeSet' && undoneBy !== undefined,
  );
  if (refused) return meta;
  const { decidedAt: _decidedAt, ...size } = meta.size;
  return { ...meta, size };
}

// --- taking it back --------------------------------------------------------------------------------------------------

/**
 * What applies about the size after these decisions: that of the last one that stands, else what it was before the
 * first. Size and mode on their own, not every decision is about both.
 */
function stateAfter(actions: readonly CouncilAction[], current: SizeState): SizeState {
  const about = actions.flatMap(({ type, undoneBy, effect }) =>
    type === 'effect' && effect?.kind === 'sizeSet' ? [{ effect, stands: !undoneBy }] : [],
  );
  const size = about.filter(({ effect }) => effect.to.teamSize !== undefined);
  const mode = about.filter(({ effect }) => effect.to.mode !== undefined);
  const lastOf = (list: typeof about) => list.filter(({ stands }) => stands).pop()?.effect;
  const decided = lastOf(size)?.to ?? size[0]?.effect.from ?? current;
  return {
    teamSize: decided.teamSize ?? current.teamSize,
    mode: lastOf(mode)?.to.mode ?? mode[0]?.effect.from.mode ?? current.mode,
    ...(decided.mapSelection ? { mapSelection: decided.mapSelection } : {}),
  };
}

/**
 * The size as it follows from the decisions `after` the undo. Null: nothing changes. The teams that are back with it
 * are not in here, see `rejoin` in undo.ts.
 */
export function sizeTakenBack(
  meta: ServiceMeta,
  after: readonly CouncilAction[],
  rules: CapacityRules,
  now: number,
): Converted | null {
  const from = sizeStateOf(meta, rules.teamSize);
  const to = stateAfter(after, from);
  if (to.teamSize === from.teamSize && to.mode === from.mode) return null;
  // Teams that grew with the size shrink with it: whoever was in them before stays.
  const first: Record<string, string[]> = {};
  for (const { effect, undoneBy } of after) {
    if (effect?.kind === 'sizeSet' && undoneBy && effect.from.teamSize === to.teamSize)
      Object.assign(first, effect.had);
  }
  return convertTo(meta, to, rules, now, first);
}
