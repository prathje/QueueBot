import { MatchResult, Rating } from '../models';
import { IMatchResult, IRating, RatingValue } from '../types';
import { ordinal, predictWin, rate, rating } from 'openskill';
import { Mutex } from '../utils/mutex';
import { alertAdmins } from './admin_alerts';

const RATING_DEFAULT = rating();

// Order in which match results are replayed: chronological, with the document
// id (creation order) as a stable tie-break for equal completion timestamps.
const REPLAY_ORDER = { completedAt: 1, _id: 1 } as const;

/**
 * Filter for the results that count for ratings, win counts and the tier list: everything but the games of an
 * unrated tournament, which are stored with `rated: false`. A result without the field (every queue result, every
 * result stored before the field existed) is rated.
 */
const RATED_ONLY = { rated: { $ne: false } } as const;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Display-only transform. Storage and matchmaking use raw OpenSkill values;
// these constants just make ratings look like a familiar MMR number and
// per-match changes feel more substantial to players.
export const RATING_DISPLAY_BASE = 1000;
export const RATING_DISPLAY_SCALE = 20;
export const RATING_DISPLAY_DECIMALS = 0;

// Daily target for displayed-rating decay of an above-average inactive player.
// Set to 0 to disable decay entirely; getLeaderboard then takes a faster
// Mongo-side aggregation path that uses the stored ordinals directly.
export const RATING_DECAY_PER_DAY: number = 2;

// Hide players from the leaderboard if their last match is older than this
// many days. Set to 0 to disable the filter (e.g. when decay alone is enough
// to push truly inactive players off the visible top of the board).
export const LEADERBOARD_ACTIVE_DAYS: number = 0;

// Split the displayed daily loss 50/50 between mu (regression toward the
// default mean) and sigma (uncertainty growth toward the base sigma):
//   displayed_loss/day = SCALE * |Δmu|             (mu half)
//                      + 3 * SCALE * Δsigma        (sigma half)
//                      = RATING_DECAY_PER_DAY
// For below-average players mu drifts up toward the mean, which adds positive
// displayed change that cancels the sigma loss — they don't get further
// punished for being idle.
const MU_DECAY_PER_MS = RATING_DECAY_PER_DAY / 2 / RATING_DISPLAY_SCALE / MS_PER_DAY;
const SIGMA_DECAY_PER_MS = RATING_DECAY_PER_DAY / 2 / (3 * RATING_DISPLAY_SCALE) / MS_PER_DAY;

/**
 * Drift a rating toward the displayed prior (ord = baseMu − 3·baseSigma) by
 * a fixed amount per day, regardless of which (mu, sigma) state the player
 * happens to be in. The displayed rating moves at exactly RATING_DECAY_PER_DAY
 * per day until it lands on the prior, then stops.
 *
 * Mechanism:
 *  - Above the prior (ord > baseOrd): drop ord. Mu drops toward baseMu (only
 *    if μ > baseMu) and sigma grows toward baseSigma. Drop is split 50/50 in
 *    ord-units; if one variable runs out of room, the other absorbs the rest.
 *  - Below the prior (ord < baseOrd): raise ord. Only mu can rise (growing
 *    sigma would push ord further below). Sigma stays put.
 *
 * The legacy muDecayPerMs and sigmaDecayPerMs parameters now act as a rate
 * preference: their sum (mu + 3·sigma) is the total ord-decay rate, and the
 * 50/50 split inside the function is independent of how that sum is broken
 * down. With the defaults (mu = 3·sigma) they describe both the sum and the
 * actual mu/sigma changes per day; with imbalanced rates only the sum
 * matters.
 */
export function applyRatingDecay(
  value: RatingValue,
  lastUpdate: Date,
  asOf: Date,
  baseMu: number = RATING_DEFAULT.mu,
  baseSigma: number = RATING_DEFAULT.sigma,
  muDecayPerMs: number = MU_DECAY_PER_MS,
  sigmaDecayPerMs: number = SIGMA_DECAY_PER_MS,
): RatingValue {
  const elapsedMs = Math.max(0, asOf.getTime() - lastUpdate.getTime());
  if (elapsedMs === 0) return { mu: value.mu, sigma: value.sigma };

  const ord = value.mu - 3 * value.sigma;
  const baseOrd = baseMu - 3 * baseSigma;
  const distance = ord - baseOrd;
  if (distance === 0) return { mu: value.mu, sigma: value.sigma };

  const ordRatePerMs = muDecayPerMs + 3 * sigmaDecayPerMs;
  if (ordRatePerMs <= 0) return { mu: value.mu, sigma: value.sigma };

  // Signed ord change to apply this step, clamped so we never overshoot the
  // prior. Direction is opposite to the sign of distance.
  const stepMagnitude = Math.min(Math.abs(distance), elapsedMs * ordRatePerMs);

  if (distance > 0) {
    // Above the prior: ord drops. Pull mu down (if μ > baseMu) and grow sigma.
    const muRoom = Math.max(0, value.mu - baseMu);
    const sigmaRoom = Math.max(0, baseSigma - value.sigma);

    let muDrop = stepMagnitude / 2;
    let sigmaGrow = stepMagnitude / 6;

    if (muDrop > muRoom) {
      sigmaGrow += (muDrop - muRoom) / 3;
      muDrop = muRoom;
    }
    if (sigmaGrow > sigmaRoom) {
      muDrop += (sigmaGrow - sigmaRoom) * 3;
      sigmaGrow = sigmaRoom;
    }

    return {
      mu: value.mu - muDrop,
      sigma: value.sigma + sigmaGrow,
    };
  }

  // Below the prior: ord rises via mu only; sigma stays put.
  const muRoom = Math.max(0, baseMu - value.mu);
  const muRise = Math.min(stepMagnitude, muRoom);
  return {
    mu: value.mu + muRise,
    sigma: value.sigma,
  };
}

/**
 * Coordinates everything that writes Rating rows for one gamemode.
 *
 *  - `writes` serialises the writers (a live match result, a full replay), so
 *    they never interleave. It is not re-entrant: code that already holds it
 *    must call the `...Unlocked` methods.
 *  - `swap()` is the short window in which a replay replaces all rows. New
 *    reads wait until it is over and it waits for reads already in flight, so
 *    a reader never sees the cleared or half-written table and falls back to
 *    default ratings.
 *
 * The state is shared per gamemode id rather than per RatingService, because
 * more than one instance exists for a gamemode (GamemodeService owns one, each
 * MatchmakingService creates its own to read ratings).
 */
class RatingLock {
  readonly writes = new Mutex();
  private swapping: Promise<void> | null = null;
  private activeReads = 0;
  private readsDrained: (() => void) | null = null;

  /** Run a single Rating query. Must not be nested inside another read(). */
  async read<T>(query: () => Promise<T>): Promise<T> {
    while (this.swapping) {
      await this.swapping;
    }
    this.activeReads++;
    try {
      return await query();
    } finally {
      this.activeReads--;
      if (this.activeReads === 0 && this.readsDrained) {
        const drained = this.readsDrained;
        this.readsDrained = null;
        drained();
      }
    }
  }

  /** Replace rows with readers held off. The caller must hold `writes`. */
  async swap<T>(replace: () => Promise<T>): Promise<T> {
    let finished!: () => void;
    this.swapping = new Promise<void>((resolve) => {
      finished = resolve;
    });
    try {
      if (this.activeReads > 0) {
        await new Promise<void>((resolve) => {
          this.readsDrained = resolve;
        });
      }
      return await replace();
    } finally {
      this.swapping = null;
      finished();
    }
  }
}

const ratingLocks = new Map<string, RatingLock>();

function ratingLockFor(gamemodeId: string): RatingLock {
  let lock = ratingLocks.get(gamemodeId);
  if (!lock) {
    lock = new RatingLock();
    ratingLocks.set(gamemodeId, lock);
  }
  return lock;
}

export class RatingService {
  private gamemodeId: string;
  private ratingDefault = RATING_DEFAULT; // OpenSkill default values
  private lock: RatingLock;

  constructor(gamemodeId: string) {
    this.gamemodeId = gamemodeId;
    this.lock = ratingLockFor(gamemodeId);
  }

  /**
   * Process a match result and store the rating change of every player in it.
   *
   * Serialised with every other rating write of this gamemode, and idempotent:
   * a match that already has rating rows (a repeated callback, or a replay
   * that picked the result up while this call was waiting) is skipped.
   */
  async processMatchResult(matchResult: IMatchResult): Promise<void> {
    await this.lock.writes.runExclusive(() => this.processMatchResultUnlocked(matchResult));
  }

  /** processMatchResult without the lock, for callers that already hold it. */
  private async processMatchResultUnlocked(matchResult: IMatchResult): Promise<void> {
    if (matchResult.rated === false) {
      console.log(`Match ${matchResult.matchId} is unrated: no rating change in gamemode ${this.gamemodeId}`);
      return;
    }
    if (await Rating.exists({ matchId: matchResult.matchId })) {
      console.warn(
        `Ratings for match ${matchResult.matchId} in gamemode ${this.gamemodeId} already exist, skipping duplicate processing`,
      );
      return;
    }

    // Get current ratings for all players, decayed to the match completion time
    // so the "before" we feed OpenSkill (and store in the rating doc) reflects
    // any inactivity since the player's previous match.
    const playerRatings = new Map<string, RatingValue>();
    for (const playerId of matchResult.players) {
      const currentRating = await this.getPlayerRatingUnlocked(playerId, matchResult.completedAt);
      playerRatings.set(playerId, currentRating);
    }

    const rows = this.buildRatingRows(matchResult, playerRatings);
    if (rows.length > 0) {
      await this.insertMatchRows(matchResult.matchId, rows);
    }
  }

  /**
   * Insert the rows of one match, all or nothing as far as that is possible
   * without transactions.
   *
   * `insertMany` is ordered (the mongoose default): documents are validated
   * first and nothing is sent if one is invalid, but once the batch is at the
   * server it stops at the first failing row and keeps the ones before it. A
   * network error can even leave every row written although the call rejects.
   * Rows left behind would make the idempotency check in
   * processMatchResultUnlocked skip this match for good, with only some of its
   * players rated. So on any failure the rows of this match are removed again
   * (looked up by match id, not taken from the error) and the error is
   * rethrown: the caller sees the failure and processing the match again
   * starts from a clean slate.
   *
   * The removal is best effort. If it fails too (e.g. the database is gone),
   * rows may remain until the next recomputeRatings/restart rebuilds them.
   */
  private async insertMatchRows(matchId: string, rows: IRating[]): Promise<void> {
    try {
      await Rating.insertMany(rows);
    } catch (error) {
      console.error(
        `Could not store the ratings for match ${matchId} in gamemode ${this.gamemodeId}, removing any rows that were written:`,
        error,
      );
      try {
        await Rating.deleteMany({ matchId, gamemode: this.gamemodeId });
      } catch (cleanupError) {
        console.error(
          `RATINGS INCONSISTENT: could not remove the partially written ratings for match ${matchId} in gamemode ` +
            `${this.gamemodeId}. The match may be rated for only some of its players, and will be skipped as ` +
            `"already rated", until recomputeRatings or a restart rebuilds the ratings:`,
          cleanupError,
        );
        alertAdmins(
          `RATINGS INCONSISTENT: the ratings of match ${matchId} in gamemode ${this.gamemodeId} may be stored for ` +
            'only some of its players. A ratings recompute or a restart rebuilds them.',
          cleanupError,
        );
      }
      throw error;
    }
  }

  /**
   * The Rating rows a match result produces, given every player's rating going
   * into it (already decayed to the match's completion time). Pure: the live
   * path and the replay share it, which is what keeps them numerically equal.
   */
  private buildRatingRows(matchResult: IMatchResult, playerRatings: Map<string, RatingValue>): IRating[] {
    const newRatings = this.calculateRatingChanges(matchResult, playerRatings);

    const rows: IRating[] = [];
    for (const [playerId, newRating] of newRatings.entries()) {
      const before = playerRatings.get(playerId)!;

      // Calculate ordinal values
      const ordinalBefore = ordinal(before);
      const ordinalAfter = ordinal(newRating);
      const ordinalDiff = ordinalAfter - ordinalBefore;

      rows.push({
        player: playerId,
        gamemode: this.gamemodeId,
        matchId: matchResult.matchId,
        date: matchResult.completedAt,
        before: before,
        after: newRating,
        ordinalBefore: ordinalBefore,
        ordinalAfter: ordinalAfter,
        ordinalDiff: ordinalDiff,
      });
    }
    return rows;
  }

  /**
   * Get current rating for a player (latest rating or default if no history),
   * with sigma decay applied based on time elapsed since the last update.
   */
  async getPlayerRating(playerId: string, asOf: Date = new Date()): Promise<RatingValue> {
    return this.lock.read(() => this.getPlayerRatingUnlocked(playerId, asOf));
  }

  private async getPlayerRatingUnlocked(playerId: string, asOf: Date): Promise<RatingValue> {
    // `_id` breaks ties between rows with the same date in favour of the one
    // written last, which is the one the replay treats as the latest too.
    const latestRating = await Rating.findOne({
      player: playerId,
      gamemode: this.gamemodeId,
    }).sort({ date: -1, _id: -1 });

    if (!latestRating) {
      return { mu: this.ratingDefault.mu, sigma: this.ratingDefault.sigma };
    }

    return applyRatingDecay(latestRating.after, latestRating.date, asOf);
  }

  /**
   * Get rating history for a player
   */
  async getPlayerRatingHistory(playerId: string, limit: number = 10): Promise<IRating[]> {
    return this.lock.read(() =>
      Rating.find({
        player: playerId,
        gamemode: this.gamemodeId,
      })
        .sort({ date: -1 })
        .limit(limit)
        .lean(),
    );
  }

  /**
   * Full rating history for a player, ascending by date — for charting where
   * we want every event plus the decay segments between them.
   */
  async getPlayerRatingHistoryAscending(playerId: string): Promise<IRating[]> {
    return this.lock.read(() =>
      Rating.find({
        player: playerId,
        gamemode: this.gamemodeId,
      })
        .sort({ date: 1 })
        .lean(),
    );
  }

  /**
   * All-players snapshot for tier-list calculation. Replays every match in
   * memory without applying decay, so the resulting ordinals reflect pure
   * peak skill from match outcomes alone. (The stored ordinalAfter values
   * have between-match decay baked in via processMatchResult, which is the
   * right thing for the leaderboard but not for tier assignment.)
   *
   * Returns descending by ordinal, with sigma so the caller can split out
   * provisional players whose rating isn't settled yet.
   */
  async getTierlistEntries(): Promise<
    Array<{ player: string; ordinal: number; sigma: number; matches: number; wins: number }>
  > {
    const matches = await MatchResult.find({ gamemodeId: this.gamemodeId, ...RATED_ONLY })
      .sort(REPLAY_ORDER)
      .lean();
    if (matches.length === 0) return [];

    const ratings = new Map<string, RatingValue>();
    const matchCounts = new Map<string, number>();
    const winCounts = new Map<string, number>();

    const getOrInit = (playerId: string): RatingValue => {
      const existing = ratings.get(playerId);
      if (existing) return existing;
      return { mu: this.ratingDefault.mu, sigma: this.ratingDefault.sigma };
    };

    for (const match of matches) {
      const team1Ratings = match.teams.team1.map((p) => {
        const r = getOrInit(p);
        return rating({ mu: r.mu, sigma: r.sigma });
      });
      const team2Ratings = match.teams.team2.map((p) => {
        const r = getOrInit(p);
        return rating({ mu: r.mu, sigma: r.sigma });
      });
      const ranks = match.winningTeam === 1 ? [1, 2] : [2, 1];
      const [[...newTeam1], [...newTeam2]] = rate([team1Ratings, team2Ratings], { rank: ranks });

      const winningTeam = match.winningTeam;
      match.teams.team1.forEach((p, i) => {
        ratings.set(p, { mu: newTeam1[i].mu, sigma: newTeam1[i].sigma });
        matchCounts.set(p, (matchCounts.get(p) ?? 0) + 1);
        if (winningTeam === 1) winCounts.set(p, (winCounts.get(p) ?? 0) + 1);
      });
      match.teams.team2.forEach((p, i) => {
        ratings.set(p, { mu: newTeam2[i].mu, sigma: newTeam2[i].sigma });
        matchCounts.set(p, (matchCounts.get(p) ?? 0) + 1);
        if (winningTeam === 2) winCounts.set(p, (winCounts.get(p) ?? 0) + 1);
      });
    }

    return [...ratings.entries()]
      .map(([player, r]) => ({
        player,
        ordinal: ordinal(r),
        sigma: r.sigma,
        matches: matchCounts.get(player) ?? 0,
        wins: winCounts.get(player) ?? 0,
      }))
      .sort((a, b) => b.ordinal - a.ordinal);
  }

  /**
   * Number of completed matches each player won, aggregated from MatchResult.
   * Pass a set of player IDs to scope the query (e.g. just the leaderboard).
   */
  async getPlayerWinCounts(playerIds?: string[]): Promise<Map<string, number>> {
    const matchStage: Record<string, unknown> = { gamemodeId: this.gamemodeId, ...RATED_ONLY };
    if (playerIds && playerIds.length > 0) {
      matchStage.players = { $in: playerIds };
    }
    const results: Array<{ _id: string; wins: number }> = await MatchResult.aggregate([
      { $match: matchStage },
      {
        $project: {
          winners: {
            $cond: [{ $eq: ['$winningTeam', 1] }, '$teams.team1', '$teams.team2'],
          },
        },
      },
      { $unwind: '$winners' },
      { $group: { _id: '$winners', wins: { $sum: 1 } } },
    ]);
    const map = new Map<string, number>();
    for (const r of results) map.set(r._id, r.wins);
    return map;
  }

  /**
   * Get leaderboard for the gamemode
   */
  async getLeaderboard(limit: number = 50): Promise<
    Array<{
      player: string;
      rating: RatingValue;
      ordinal: number;
      ordinalDiff: number;
      matches: number;
      wins: number;
    }>
  > {
    // Get latest rating and total match count for each player. Optionally
    // filter out players whose last match is older than LEADERBOARD_ACTIVE_DAYS;
    // when set to 0 we include everyone (decay alone keeps inactive players down).
    const now = new Date();
    const filterByActivity = LEADERBOARD_ACTIVE_DAYS > 0;
    const cutoffDate = new Date(now.getTime() - LEADERBOARD_ACTIVE_DAYS * MS_PER_DAY);

    // When decay is disabled the stored ordinalAfter is still authoritative, so
    // we let Mongo do the sort + limit. With decay enabled we have to fetch
    // candidate players and re-sort in JS because decay can re-rank them.
    if (RATING_DECAY_PER_DAY === 0) {
      const pipeline: any[] = [
        { $match: { gamemode: this.gamemodeId } },
        { $sort: { player: 1 as const, date: -1 as const, _id: -1 as const } },
        {
          $group: {
            _id: '$player',
            rating: { $first: '$after' },
            ordinal: { $first: '$ordinalAfter' },
            ordinalDiff: { $first: '$ordinalDiff' },
            lastPlayed: { $first: '$date' },
            matches: { $sum: 1 },
          },
        },
      ];
      if (filterByActivity) {
        pipeline.push({ $match: { lastPlayed: { $gte: cutoffDate } } });
      }
      pipeline.push(
        { $sort: { ordinal: -1 as const } },
        { $limit: limit },
        {
          $project: {
            player: '$_id',
            rating: 1,
            ordinal: 1,
            ordinalDiff: 1,
            matches: 1,
            _id: 0,
          },
        },
      );

      const entries: Array<{
        player: string;
        rating: RatingValue;
        ordinal: number;
        ordinalDiff: number;
        matches: number;
      }> = await this.lock.read(() => Rating.aggregate(pipeline));
      const winsByPlayer = await this.getPlayerWinCounts(entries.map((e) => e.player));
      return entries.map((e) => ({ ...e, wins: winsByPlayer.get(e.player) ?? 0 }));
    }

    const pipeline: any[] = [
      { $match: { gamemode: this.gamemodeId } },
      { $sort: { player: 1 as const, date: -1 as const, _id: -1 as const } },
      {
        $group: {
          _id: '$player',
          rating: { $first: '$after' },
          ordinalDiff: { $first: '$ordinalDiff' },
          lastPlayed: { $first: '$date' },
          matches: { $sum: 1 },
        },
      },
    ];
    if (filterByActivity) {
      pipeline.push({ $match: { lastPlayed: { $gte: cutoffDate } } });
    }

    const rawEntries: Array<{
      _id: string;
      rating: RatingValue;
      ordinalDiff: number;
      lastPlayed: Date;
      matches: number;
    }> = await this.lock.read(() => Rating.aggregate(pipeline as any));

    // Apply sigma decay against "now" so inactive players slide down the leaderboard,
    // then sort and slice in memory (decay can re-rank players).
    const sliced = rawEntries
      .map((entry) => {
        const decayedRating = applyRatingDecay(entry.rating, entry.lastPlayed, now);
        return {
          player: entry._id,
          rating: decayedRating,
          ordinal: ordinal(decayedRating),
          ordinalDiff: entry.ordinalDiff,
          matches: entry.matches,
        };
      })
      .sort((a, b) => b.ordinal - a.ordinal)
      .slice(0, limit);
    const winsByPlayer = await this.getPlayerWinCounts(sliced.map((e) => e.player));
    return sliced.map((e) => ({ ...e, wins: winsByPlayer.get(e.player) ?? 0 }));
  }

  /**
   * Calculate rating changes based on match result using OpenSkill
   */
  private calculateRatingChanges(
    matchResult: IMatchResult,
    playerRatings: Map<string, RatingValue>,
  ): Map<string, RatingValue> {
    const newRatings = new Map<string, RatingValue>();

    const team1Ids = matchResult.teams.team1;
    const team2Ids = matchResult.teams.team2;

    // Prepare teams for OpenSkill
    const team1Ratings = team1Ids.map((playerId) => {
      const playerRating = playerRatings.get(playerId)!;
      return rating({ mu: playerRating.mu, sigma: playerRating.sigma });
    });

    const team2Ratings = team2Ids.map((playerId) => {
      const playerRating = playerRatings.get(playerId)!;
      return rating({ mu: playerRating.mu, sigma: playerRating.sigma });
    });

    // Calculate new ratings using OpenSkill convenience pattern
    const [[...newTeam1Ratings], [...newTeam2Ratings]] = rate([team1Ratings, team2Ratings], {
      rank: matchResult.winningTeam === 1 ? [1, 2] : [2, 1], // Winner gets rank 1, loser gets rank 2
    });

    // Map the results back to our format
    team1Ids.forEach((playerId, index) => {
      const newRating = newTeam1Ratings[index];
      newRatings.set(playerId, { mu: newRating.mu, sigma: newRating.sigma });
    });

    team2Ids.forEach((playerId, index) => {
      const newRating = newTeam2Ratings[index];
      newRatings.set(playerId, { mu: newRating.mu, sigma: newRating.sigma });
    });

    return newRatings;
  }

  /**
   * Clear all ratings for this gamemode
   */
  async clearRatings(): Promise<void> {
    await this.lock.writes.runExclusive(() => this.lock.swap(() => Rating.deleteMany({ gamemode: this.gamemodeId })));
    console.log(`Cleared all ratings for gamemode ${this.gamemodeId}`);
  }

  /**
   * Rebuild every rating of this gamemode from its stored match results, e.g.
   * after a past result was edited or removed. Safe to call while matches are
   * being played: it is serialised with processMatchResult, and readers never
   * observe the moment in which the rows are replaced.
   */
  async recomputeRatings(): Promise<void> {
    await this.lock.writes.runExclusive(() => this.recomputeRatingsUnlocked());
  }

  private async recomputeRatingsUnlocked(): Promise<void> {
    // Chronological order; `_id` (creation order) settles equal timestamps so
    // the replay is deterministic and matches the order live processing used.
    const results: IMatchResult[] = await MatchResult.find({ gamemodeId: this.gamemodeId, ...RATED_ONLY })
      .sort(REPLAY_ORDER)
      .lean();

    console.log(`Found ${results.length} historical match results to reprocess for gamemode ${this.gamemodeId}`);

    // Replay in memory. Nothing is written until every result has been
    // processed, so an error up to and including this loop leaves the stored
    // ratings untouched. That guarantee ends at the swap below, which is not
    // atomic: see replaceRatingRows for what holds from there on.
    const rows: IRating[] = [];
    const latestByPlayer = new Map<string, IRating>();
    const seenMatchIds = new Set<string>();

    for (const matchResult of results) {
      if (seenMatchIds.has(matchResult.matchId)) {
        console.warn(`Match ${matchResult.matchId} appears more than once in the results, skipping the duplicate`);
        continue;
      }
      seenMatchIds.add(matchResult.matchId);

      // Same "before" as getPlayerRating: the player's latest rating decayed
      // to this result's own completion time, or the default without history.
      const playerRatings = new Map<string, RatingValue>();
      for (const playerId of matchResult.players) {
        const latest = latestByPlayer.get(playerId);
        playerRatings.set(
          playerId,
          latest
            ? applyRatingDecay(latest.after, latest.date, matchResult.completedAt)
            : { mu: this.ratingDefault.mu, sigma: this.ratingDefault.sigma },
        );
      }

      for (const row of this.buildRatingRows(matchResult, playerRatings)) {
        // "Latest" means the highest date, as in getPlayerRating; a later row
        // with an equal date wins.
        const latest = latestByPlayer.get(row.player);
        if (!latest || row.date.getTime() >= latest.date.getTime()) {
          latestByPlayer.set(row.player, row);
        }
        rows.push(row);
      }
    }

    await this.lock.swap(() => this.replaceRatingRows(rows));

    console.log(`Recomputed ${rows.length} ratings from ${seenMatchIds.size} matches for gamemode ${this.gamemodeId}`);
  }

  /**
   * Replace every Rating row of this gamemode with `rows`. Must run inside
   * lock.swap(), so readers see neither the empty nor a half-written table
   * while it runs.
   *
   * There is no transaction (that needs a replica set), so this is delete,
   * then insert, and it is NOT atomic. What is guaranteed:
   *  - If the first delete fails, nothing else is attempted and the error is
   *    rethrown; the old rows remain (unless the database applied part of the
   *    delete before failing).
   *  - If the insert fails, whatever it wrote is removed and it is tried once
   *    more. (An ordered insertMany keeps the rows before the failing one, and
   *    after a network error possibly all of them, so the leftovers are
   *    removed by gamemode rather than read from the error.)
   *  - If it fails again, the leftovers are removed again, so the gamemode is
   *    left with NO ratings rather than with some players rated and others
   *    silently back on the default; this is logged loudly and the error is
   *    rethrown. The old ratings are gone at that point. Nothing is lost for
   *    good, because ratings are derived from the match results: the next
   *    successful recomputeRatings (or restart) restores them. Until then
   *    everyone reads as unrated and live results are rated from there.
   *  - Only if that last removal fails as well can a partial table remain;
   *    that is logged too.
   */
  private async replaceRatingRows(rows: IRating[]): Promise<void> {
    const ownRows = { gamemode: this.gamemodeId };

    await Rating.deleteMany(ownRows);
    if (rows.length === 0) return;

    let failure: unknown;
    try {
      await Rating.insertMany(rows);
      return;
    } catch (error) {
      failure = error;
      console.error(
        `Could not store the ${rows.length} recomputed ratings for gamemode ${this.gamemodeId}, trying once more:`,
        error,
      );
    }

    try {
      await Rating.deleteMany(ownRows);
      await Rating.insertMany(rows);
      console.warn(`Stored the recomputed ratings for gamemode ${this.gamemodeId} on the second attempt`);
      return;
    } catch (error) {
      failure = error;
    }

    try {
      await Rating.deleteMany(ownRows);
      console.error(
        `RATINGS EMPTY: could not store the recomputed ratings for gamemode ${this.gamemodeId}. The gamemode has ` +
          `NO ratings (every player reads as unrated) until recomputeRatings or a restart succeeds:`,
        failure,
      );
      alertAdmins(
        `RATINGS EMPTY: the recomputed ratings of gamemode ${this.gamemodeId} could not be stored. The gamemode has ` +
          'no ratings until a recompute or a restart succeeds.',
        failure,
      );
    } catch (cleanupError) {
      console.error(
        `RATINGS INCOMPLETE: could not store the recomputed ratings for gamemode ${this.gamemodeId} and could ` +
          `not remove the rows that were written either. The gamemode has missing or partial ratings until ` +
          `recomputeRatings or a restart succeeds:`,
        failure,
        cleanupError,
      );
      alertAdmins(
        `RATINGS INCOMPLETE: the recomputed ratings of gamemode ${this.gamemodeId} could not be stored, nor the ` +
          'partial rows removed. Ratings are missing or partial until a recompute or a restart succeeds.',
        failure,
      );
    }
    throw failure;
  }

  /**
   * Reset ratings by clearing existing ones and recomputing from historical match results
   */
  async resetRatings(): Promise<void> {
    console.log(`Resetting ratings for gamemode ${this.gamemodeId}...`);

    await this.recomputeRatings();

    // The unique (matchId, player) index cannot be built while duplicate rows
    // exist, and mongoose only attempts it once, when it connects. The replay
    // above has just removed any duplicates of this gamemode, so try again;
    // this is a no-op when the indexes are already there.
    try {
      await Rating.createIndexes();
    } catch (error) {
      console.error(`Could not ensure the Rating indexes after resetting gamemode ${this.gamemodeId}:`, error);
    }

    console.log(`Rating reset complete for gamemode ${this.gamemodeId}`);
  }

  async predictWin(teamsWithPlayerRatings: RatingValue[][]): Promise<number[]> {
    // Convert RatingValue arrays to OpenSkill rating objects for each team
    const teams = teamsWithPlayerRatings.map((teamRatings) =>
      teamRatings.map((playerRating) => rating({ mu: playerRating.mu, sigma: playerRating.sigma })),
    );

    // Use OpenSkill's predict function to get win probabilities
    // predict returns an array of probabilities, one for each team
    return predictWin(teams);
  }
}
