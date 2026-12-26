/**
 * The rules of the map-selection phase of a match: how the pool is trimmed, whose turn it is to ban, what a timeout
 * does, how votes are counted and how the map is drawn from them.
 *
 * Pure: no Discord, no database, no clock and no randomness of its own. The states are plain immutable values (every
 * function returns a new one), the time is passed in and so is the random source (`Rng`, a function like
 * Math.random). MatchHandler wires this to buttons, timers and the Match document.
 */

export type MapSelectionMode = 'random' | 'ban' | 'vote';
export type FirstBan = 'random' | 'team1' | 'team2' | 'lowerRated';
export type VoteResolution = 'weighted' | 'plurality';

export const MAP_SELECTION_MODES: readonly MapSelectionMode[] = ['random', 'ban', 'vote'];
const FIRST_BAN_VALUES: readonly FirstBan[] = ['random', 'team1', 'team2', 'lowerRated'];
const VOTE_RESOLUTIONS: readonly VoteResolution[] = ['weighted', 'plurality'];

/** How the map of a match is decided. Configurable per queue (QueueConfig.mapSelection) and per MatchHandler. */
export interface MapSelectionConfig {
  /**
   * - 'random': the map is picked when the match is created; there is no map-selection phase.
   * - 'ban': the teams take turns removing one map from the pool until one is left.
   * - 'vote': every player may vote for a map; the map is drawn from the votes.
   */
  mode: MapSelectionMode;
  /** 'ban': how long a team has for one ban. After that a random remaining map is banned for it. */
  turnTimeoutMs: number;
  /** 'vote': how long the vote is open. It closes early once every player has voted. */
  voteWindowMs: number;
  /** 'ban' and 'vote': a larger pool is first trimmed at random to this many maps (at most MAX_MAP_SELECTION_POOL). */
  poolSize: number;
  /** 'ban': which team bans first. 'lowerRated' needs a hint from the caller and falls back to 'random'. */
  firstBan: FirstBan;
  /**
   * 'vote': 'weighted' draws the map with a probability proportional to its votes; 'plurality' takes the map with
   * the most votes (a tie is broken at random). Without any vote the map is drawn uniformly from the pool.
   */
  voteResolution: VoteResolution;
}

export const DEFAULT_MAP_SELECTION_CONFIG: Readonly<MapSelectionConfig> = Object.freeze({
  mode: 'random',
  turnTimeoutMs: 30 * 1000,
  voteWindowMs: 45 * 1000,
  poolSize: 5,
  firstBan: 'random',
  voteResolution: 'weighted',
});

/**
 * One button per map: Discord allows 5 rows of 5 buttons per message, and one row is needed for the refresh button.
 */
export const MAX_MAP_SELECTION_POOL = 20;

/** setTimeout fires immediately for delays beyond a signed 32 bit integer. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The one place where a map-selection configuration is validated and completed with the defaults. Explicit
 * `undefined` values do not shadow a default. Throws on anything that is not a valid configuration.
 */
export function resolveMapSelectionConfig(overrides: Partial<MapSelectionConfig> | null = {}): MapSelectionConfig {
  if (overrides !== null && (typeof overrides !== 'object' || Array.isArray(overrides))) {
    throw new Error(`mapSelection must be an object, got ${JSON.stringify(overrides)}`);
  }
  const given = Object.fromEntries(Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined));
  const unknown = Object.keys(given).filter((key) => !(key in DEFAULT_MAP_SELECTION_CONFIG));
  if (unknown.length > 0) {
    throw new Error(`mapSelection: unknown option ${unknown.join(', ')}`);
  }
  const config: MapSelectionConfig = { ...DEFAULT_MAP_SELECTION_CONFIG, ...given };

  if (!MAP_SELECTION_MODES.includes(config.mode)) {
    throw new Error(`mapSelection.mode must be one of ${MAP_SELECTION_MODES.join(', ')}, got ${config.mode}`);
  }
  if (!FIRST_BAN_VALUES.includes(config.firstBan)) {
    throw new Error(`mapSelection.firstBan must be one of ${FIRST_BAN_VALUES.join(', ')}, got ${config.firstBan}`);
  }
  if (!VOTE_RESOLUTIONS.includes(config.voteResolution)) {
    throw new Error(
      `mapSelection.voteResolution must be one of ${VOTE_RESOLUTIONS.join(', ')}, got ${config.voteResolution}`,
    );
  }
  for (const key of ['turnTimeoutMs', 'voteWindowMs'] as const) {
    const value = config[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > MAX_TIMER_MS) {
      throw new Error(`mapSelection.${key} must be between 1 and ${MAX_TIMER_MS} ms, got ${value}`);
    }
  }
  if (!Number.isInteger(config.poolSize) || config.poolSize < 1 || config.poolSize > MAX_MAP_SELECTION_POOL) {
    throw new Error(
      `mapSelection.poolSize must be a whole number between 1 and ${MAX_MAP_SELECTION_POOL}, got ${config.poolSize}`,
    );
  }
  return config;
}

/** A source of randomness like Math.random: numbers in [0, 1). */
export type Rng = () => number;

/** A random index into a list of `length` (> 0) elements. Tolerates a source that returns 1 or garbage. */
function randomIndex(rng: Rng, length: number): number {
  const value = rng();
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(length - 1, Math.floor(value * length));
}

function shuffledWith<T>(items: readonly T[], rng: Rng): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomIndex(rng, i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** The pool without empty names and without repeats, in its original order. */
export function normalizeMapPool(pool: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const map of pool) {
    if (typeof map !== 'string' || map.length === 0 || seen.has(map)) continue;
    seen.add(map);
    result.push(map);
  }
  return result;
}

/**
 * The pool a match selects its map from: the given pool (without repeats), cut down at random to `size` maps if it
 * is larger. Maps that are not in `recentlyPlayed` are kept first; recently played ones only fill what is left. The
 * maps that are kept stay in the order of the original pool.
 */
export function trimMapPool(
  pool: readonly string[],
  size: number,
  recentlyPlayed: Iterable<string>,
  rng: Rng,
): string[] {
  const maps = normalizeMapPool(pool);
  const limit = Math.max(1, Math.min(Math.floor(size) || 1, MAX_MAP_SELECTION_POOL));
  if (maps.length <= limit) return maps;

  const recent = new Set(recentlyPlayed);
  const fresh = shuffledWith(
    maps.filter((map) => !recent.has(map)),
    rng,
  );
  const stale = shuffledWith(
    maps.filter((map) => recent.has(map)),
    rng,
  );
  const kept = new Set([...fresh, ...stale].slice(0, limit));
  return maps.filter((map) => kept.has(map));
}

/** The team that bans first. `lowerRatedTeam` is the caller's hint for 'lowerRated'; without it the pick is random. */
export function firstBanTeam(firstBan: FirstBan, rng: Rng, lowerRatedTeam?: 1 | 2 | null): 1 | 2 {
  if (firstBan === 'team1') return 1;
  if (firstBan === 'team2') return 2;
  if (firstBan === 'lowerRated' && (lowerRatedTeam === 1 || lowerRatedTeam === 2)) return lowerRatedTeam;
  return randomIndex(rng, 2) === 0 ? 1 : 2;
}

// --- bans --------------------------------------------------------------------------------------------------------

export interface MapBan {
  map: string;
  /** The team the ban counts for. */
  team: 1 | 2;
  /** Who clicked; null for a ban that was made for the team (`auto`). */
  by: string | null;
  at: Date;
  /** True: the team did not ban in time (or has nobody who could), so a random map was banned for it. */
  auto: boolean;
}

export interface BanState {
  readonly mode: 'ban';
  /** The maps the selection started with. */
  readonly pool: readonly string[];
  /** The bans so far, oldest first. */
  readonly bans: readonly MapBan[];
  /** The team that banned (or will ban) first. */
  readonly firstTeam: 1 | 2;
}

export type BanError =
  /** One map is left: there is nothing to ban any more. */
  | 'decided'
  | 'not_your_turn'
  /** The map is not in the pool, or it is banned already. */
  | 'map_unavailable';

export type BanResult = { ok: true; state: BanState; ban: MapBan } | { ok: false; error: BanError };

/** Throws for a pool without maps; a pool of one map is decided from the start. */
export function createBanState(pool: readonly string[], firstTeam: 1 | 2): BanState {
  const maps = normalizeMapPool(pool);
  if (maps.length === 0) throw new Error('Map selection needs at least one map');
  return { mode: 'ban', pool: maps, bans: [], firstTeam };
}

/** The maps that are not banned, in pool order. */
export function remainingMaps(state: BanState): string[] {
  const banned = new Set(state.bans.map((ban) => ban.map));
  return state.pool.filter((map) => !banned.has(map));
}

/** The map that is played: the last one left. Null while more than one is left. */
export function decidedByBans(state: BanState): string | null {
  const remaining = remainingMaps(state);
  return remaining.length === 1 ? remaining[0] : null;
}

/**
 * The team whose turn it is, null once the map is decided. The teams alternate, whoever made the ban (the team or
 * a timeout), so with an even number of maps the first team bans once more than the other.
 */
export function banTurn(state: BanState): 1 | 2 | null {
  if (decidedByBans(state) !== null) return null;
  const other = state.firstTeam === 1 ? 2 : 1;
  return state.bans.length % 2 === 0 ? state.firstTeam : other;
}

/** How many bans it takes from a fresh pool of this size until one map is left. */
export function bansNeeded(poolSize: number): number {
  return Math.max(0, poolSize - 1);
}

/** A member of `team` bans `map`. Refused unless it is that team's turn and the map is still there. */
export function applyBan(state: BanState, ban: { team: 1 | 2; map: string; by: string; at: Date }): BanResult {
  const turn = banTurn(state);
  if (turn === null) return { ok: false, error: 'decided' };
  if (ban.team !== turn) return { ok: false, error: 'not_your_turn' };
  if (!remainingMaps(state).includes(ban.map)) return { ok: false, error: 'map_unavailable' };

  const recorded: MapBan = { map: ban.map, team: ban.team, by: ban.by, at: ban.at, auto: false };
  return { ok: true, state: { ...state, bans: [...state.bans, recorded] }, ban: recorded };
}

/**
 * The team whose turn it is did not ban: a random remaining map is banned for it and the turn passes. Returns null
 * (and changes nothing) once the map is decided.
 */
export function applyBanTimeout(state: BanState, rng: Rng, at: Date): { state: BanState; ban: MapBan } | null {
  const turn = banTurn(state);
  if (turn === null) return null;
  const remaining = remainingMaps(state);
  const recorded: MapBan = { map: remaining[randomIndex(rng, remaining.length)], team: turn, by: null, at, auto: true };
  return { state: { ...state, bans: [...state.bans, recorded] }, ban: recorded };
}

// --- votes -------------------------------------------------------------------------------------------------------

export interface MapVote {
  player: string;
  map: string;
}

export interface VoteState {
  readonly mode: 'vote';
  readonly pool: readonly string[];
  /** One vote per player at most, in the order the players first voted. */
  readonly votes: readonly MapVote[];
}

export type VoteResult =
  | { ok: true; state: VoteState; changed: boolean; previous: string | null }
  | { ok: false; error: 'map_unavailable' };

export function createVoteState(pool: readonly string[]): VoteState {
  const maps = normalizeMapPool(pool);
  if (maps.length === 0) throw new Error('Map selection needs at least one map');
  return { mode: 'vote', pool: maps, votes: [] };
}

/** A player votes for a map, or moves their vote to it. `changed` is false when they repeat their vote. */
export function castMapVote(state: VoteState, player: string, map: string): VoteResult {
  if (!state.pool.includes(map)) return { ok: false, error: 'map_unavailable' };

  const existing = state.votes.find((vote) => vote.player === player);
  if (!existing) {
    return { ok: true, state: { ...state, votes: [...state.votes, { player, map }] }, changed: true, previous: null };
  }
  if (existing.map === map) return { ok: true, state, changed: false, previous: map };
  const votes = state.votes.map((vote) => (vote.player === player ? { player, map } : vote));
  return { ok: true, state: { ...state, votes }, changed: true, previous: existing.map };
}

/** Whether each of the given players has voted. False for an empty list: nobody is not "everyone". */
export function everyoneVoted(state: VoteState, players: readonly string[]): boolean {
  if (players.length === 0) return false;
  const voters = new Set(state.votes.map((vote) => vote.player));
  return players.every((player) => voters.has(player));
}

/** The votes per map, for every map of the pool, in pool order. */
export function tallyMapVotes(state: VoteState): Array<{ map: string; votes: number }> {
  return state.pool.map((map) => ({ map, votes: state.votes.filter((vote) => vote.map === map).length }));
}

/**
 * The map the votes decide on.
 * - 'weighted': every vote is one lot; a map with twice the votes is twice as likely.
 * - 'plurality': the map with the most votes; several with the same number are drawn from uniformly.
 * Without any vote, both draw uniformly from the whole pool.
 */
export function drawMapFromVotes(state: VoteState, resolution: VoteResolution, rng: Rng): string {
  const tally = tallyMapVotes(state);
  const total = state.votes.length;
  if (total === 0) return state.pool[randomIndex(rng, state.pool.length)];

  if (resolution === 'plurality') {
    const most = Math.max(...tally.map((entry) => entry.votes));
    const leaders = tally.filter((entry) => entry.votes === most);
    return leaders[randomIndex(rng, leaders.length)].map;
  }

  // The lots lie in pool order: the first `votes` of them belong to the first map, and so on.
  let lot = randomIndex(rng, total);
  for (const entry of tally) {
    if (lot < entry.votes) return entry.map;
    lot -= entry.votes;
  }
  // Not reachable: the lots add up to `total`.
  return tally[tally.length - 1].map;
}
