/**
 * In-memory stand-ins for the Rating and MatchResult mongoose models, covering
 * exactly the query shapes src/services/rating.ts uses. Anything else throws,
 * so a new query shape in rating.ts fails loudly here instead of silently
 * returning nothing.
 *
 * Usage (jest hoists the mock above the imports):
 *
 *   jest.mock('../src/models', () => require('./helpers/rating_fakes').fakeModels);
 *   import { fakeDb } from './helpers/rating_fakes';
 *
 * Every operation is asynchronous and yields before and after touching the
 * data, so concurrent callers really do interleave unless the code under test
 * serialises them. Each operation is appended to `fakeDb.ops`, and
 * `fakeDb.beforeOp` lets a test hold one open to stage a race.
 */
import { IMatchResult, IRating } from '../../src/types';

type Doc = Record<string, any>;
type SortSpec = Record<string, 1 | -1>;

export type StoredRating = IRating & { _id: number };
export type StoredMatchResult = IMatchResult & { _id: number };
export type RatingInsertFailure = { rowsWritten: number | 'all'; error: Error };

function clone<T>(value: T): T {
  return structuredClone(value);
}

function comparable(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value;
}

function matchesFilter(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([field, condition]) => {
    const value = doc[field];
    if (condition !== null && typeof condition === 'object' && !(condition instanceof Date)) {
      return Object.entries(condition).every(([operator, operand]) => {
        if (operator === '$in') {
          const candidates = operand as unknown[];
          return Array.isArray(value) ? value.some((v) => candidates.includes(v)) : candidates.includes(value);
        }
        if (operator === '$gte') {
          return (comparable(value) as number) >= (comparable(operand) as number);
        }
        if (operator === '$ne') {
          // Like MongoDB: a missing field is not equal to anything but null.
          return Array.isArray(value) ? !value.includes(operand) : comparable(value ?? null) !== comparable(operand);
        }
        throw new Error(`rating_fakes: unsupported filter operator ${operator}`);
      });
    }
    return comparable(value) === comparable(condition);
  });
}

function sortDocs<T extends Doc>(docs: T[], spec: SortSpec): T[] {
  const keys = Object.entries(spec);
  // Array.prototype.sort is stable, so ties keep the store's natural order,
  // like an unindexed in-memory sort in MongoDB would.
  return [...docs].sort((a, b) => {
    for (const [field, direction] of keys) {
      const left = comparable(a[field]) as number | string;
      const right = comparable(b[field]) as number | string;
      if (left < right) return -direction;
      if (left > right) return direction;
    }
    return 0;
  });
}

/** `$field` reference or a literal, as used in $group / $project. */
function resolve(doc: Doc, expression: unknown): unknown {
  if (typeof expression === 'string' && expression.startsWith('$')) {
    return expression
      .slice(1)
      .split('.')
      .reduce<any>((value, key) => value?.[key], doc);
  }
  return expression;
}

function runPipeline(input: Doc[], pipeline: Doc[]): Doc[] {
  let docs = input;
  for (const stage of pipeline) {
    const [[name, spec]] = Object.entries(stage);
    if (name === '$match') {
      docs = docs.filter((doc) => matchesFilter(doc, spec));
    } else if (name === '$sort') {
      docs = sortDocs(docs, spec);
    } else if (name === '$limit') {
      docs = docs.slice(0, spec);
    } else if (name === '$unwind') {
      docs = docs.flatMap((doc) => {
        const field = (spec as string).slice(1);
        return ((doc[field] as unknown[]) ?? []).map((item) => ({ ...doc, [field]: item }));
      });
    } else if (name === '$group') {
      const groups = new Map<unknown, Doc>();
      for (const doc of docs) {
        const id = resolve(doc, spec._id);
        let group = groups.get(id);
        const isNew = !group;
        if (!group) {
          group = { _id: id };
          groups.set(id, group);
        }
        for (const [field, accumulator] of Object.entries(spec as Doc)) {
          if (field === '_id') continue;
          const [[operator, operand]] = Object.entries(accumulator as Doc);
          if (operator === '$first') {
            if (isNew) group[field] = resolve(doc, operand);
          } else if (operator === '$sum') {
            group[field] = (group[field] ?? 0) + (resolve(doc, operand) as number);
          } else {
            throw new Error(`rating_fakes: unsupported accumulator ${operator}`);
          }
        }
      }
      docs = [...groups.values()];
    } else if (name === '$project') {
      docs = docs.map((doc) => {
        const projected: Doc = spec._id === 0 ? {} : { _id: doc._id };
        for (const [field, expression] of Object.entries(spec as Doc)) {
          if (field === '_id') continue;
          if (expression === 1) {
            projected[field] = doc[field];
          } else if (typeof expression === 'string') {
            projected[field] = resolve(doc, expression);
          } else if (expression?.$cond) {
            // Only the shape getPlayerWinCounts uses: [{ $eq: [a, b] }, then, else].
            const [condition, whenTrue, whenFalse] = expression.$cond;
            const [left, right] = condition.$eq;
            projected[field] = resolve(doc, resolve(doc, left) === resolve(doc, right) ? whenTrue : whenFalse);
          } else {
            throw new Error(`rating_fakes: unsupported projection for ${field}`);
          }
        }
        return projected;
      });
    } else {
      throw new Error(`rating_fakes: unsupported pipeline stage ${name}`);
    }
  }
  return docs;
}

export class FakeDb {
  ratings: StoredRating[] = [];
  matchResults: StoredMatchResult[] = [];
  /** Every model operation in the order it touched the data, e.g. `Rating.deleteMany`. */
  ops: string[] = [];
  /** Awaited before an operation touches the data; lets a test pause it. */
  beforeOp: ((op: string) => void | Promise<void>) | null = null;
  /** Mirrors the unique (matchId, player) index on the real Rating collection. */
  enforceUniqueRatingIndex = true;
  /** Make `Rating.createIndexes()` reject, as a failed index build would. */
  failCreateIndexes = false;
  /** Failures for the next `Rating.insertMany` calls, oldest first; see failNextRatingInsert. */
  ratingInsertFailures: RatingInsertFailure[] = [];
  private nextId = 1;

  reset(): void {
    this.ratings = [];
    this.matchResults = [];
    this.ops = [];
    this.beforeOp = null;
    this.enforceUniqueRatingIndex = true;
    this.failCreateIndexes = false;
    this.ratingInsertFailures = [];
    this.nextId = 1;
  }

  /**
   * Make the next `Rating.insertMany` call reject (call it again to fail the one after that, and so on).
   * `rowsWritten` rows of the batch are stored before it fails, like an ordered insert that breaks part-way;
   * 'all' stores the whole batch and still rejects, like a write whose acknowledgement was lost.
   */
  failNextRatingInsert(rowsWritten: number | 'all' = 0, error: Error = new Error('fake insertMany failure')): Error {
    this.ratingInsertFailures.push({ rowsWritten, error });
    return error;
  }

  /** Store a match result the way MatchHandler does before ratings are processed. */
  addMatchResult(result: IMatchResult): StoredMatchResult {
    const stored = { ...clone(result), _id: this.nextId++ };
    this.matchResults.push(stored);
    return stored;
  }

  /** Run one operation with an async boundary on either side of the data access. */
  async op<T>(name: string, run: () => T): Promise<T> {
    await Promise.resolve();
    if (this.beforeOp) await this.beforeOp(name);
    this.ops.push(name);
    const result = run();
    await Promise.resolve();
    return result;
  }

  insertRatings(docs: IRating[]): StoredRating[] {
    const inserted: StoredRating[] = [];
    for (const doc of docs) {
      if (
        this.enforceUniqueRatingIndex &&
        this.ratings.some((row) => row.matchId === doc.matchId && row.player === doc.player)
      ) {
        // Ordered insert: rows before the offending one stay, like MongoDB.
        const error = new Error(
          `E11000 duplicate key error collection: ratings index: matchId_1_player_1 dup key: { matchId: "${doc.matchId}", player: "${doc.player}" }`,
        );
        (error as Error & { code: number }).code = 11000;
        throw error;
      }
      const stored = { ...clone(doc), _id: this.nextId++ };
      this.ratings.push(stored);
      inserted.push(stored);
    }
    return inserted;
  }
}

/** Chainable, awaitable query like mongoose's Query, for the methods rating.ts chains. */
class FakeQuery<T> implements PromiseLike<T> {
  private sortSpec: SortSpec | null = null;
  private limitCount: number | null = null;

  constructor(
    private db: FakeDb,
    private name: string,
    private source: () => Doc[],
    private filter: Doc,
    private single: boolean,
  ) {}

  sort(spec: SortSpec): this {
    this.sortSpec = spec;
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  lean(): this {
    return this;
  }

  private exec(): Promise<T> {
    return this.db.op(this.name, () => {
      let docs = this.source().filter((doc) => matchesFilter(doc, this.filter));
      if (this.sortSpec) docs = sortDocs(docs, this.sortSpec);
      if (this.limitCount !== null) docs = docs.slice(0, this.limitCount);
      return (this.single ? (docs.length > 0 ? clone(docs[0]) : null) : clone(docs)) as T;
    });
  }

  then<R1 = T, R2 = never>(
    onFulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.exec().then(onFulfilled, onRejected);
  }
}

export const fakeDb = new FakeDb();

const Rating = {
  findOne: (filter: Doc) =>
    new FakeQuery<StoredRating | null>(fakeDb, 'Rating.findOne', () => fakeDb.ratings, filter, true),
  find: (filter: Doc) => new FakeQuery<StoredRating[]>(fakeDb, 'Rating.find', () => fakeDb.ratings, filter, false),
  exists: (filter: Doc) =>
    fakeDb.op('Rating.exists', () => {
      const found = fakeDb.ratings.find((doc) => matchesFilter(doc, filter));
      return found ? { _id: found._id } : null;
    }),
  insertMany: (docs: IRating[]) =>
    fakeDb.op('Rating.insertMany', () => {
      const failure = fakeDb.ratingInsertFailures.shift();
      if (failure) {
        fakeDb.insertRatings(failure.rowsWritten === 'all' ? docs : docs.slice(0, failure.rowsWritten));
        throw failure.error;
      }
      return clone(fakeDb.insertRatings(docs));
    }),
  deleteMany: (filter: Doc) =>
    fakeDb.op('Rating.deleteMany', () => {
      const before = fakeDb.ratings.length;
      fakeDb.ratings = fakeDb.ratings.filter((doc) => !matchesFilter(doc, filter));
      return { deletedCount: before - fakeDb.ratings.length };
    }),
  aggregate: (pipeline: Doc[]) => fakeDb.op('Rating.aggregate', () => clone(runPipeline(fakeDb.ratings, pipeline))),
  createIndexes: () =>
    fakeDb.op('Rating.createIndexes', () => {
      if (fakeDb.failCreateIndexes) {
        throw new Error('E11000 duplicate key error: index build failed');
      }
    }),
};

const MatchResult = {
  find: (filter: Doc) =>
    new FakeQuery<StoredMatchResult[]>(fakeDb, 'MatchResult.find', () => fakeDb.matchResults, filter, false),
  aggregate: (pipeline: Doc[]) =>
    fakeDb.op('MatchResult.aggregate', () => clone(runPipeline(fakeDb.matchResults, pipeline))),
};

/** What `jest.mock('../src/models', ...)` should return. */
export const fakeModels = { Rating, MatchResult };

/** A promise plus its resolver, to hold an operation open from a test. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Let every pending microtask chain run until it blocks on something real. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await Promise.resolve();
  }
}

export function makeMatchResult(
  fields: Pick<IMatchResult, 'matchId' | 'completedAt' | 'winningTeam'> & {
    team1: string[];
    team2: string[];
  } & Partial<Pick<IMatchResult, 'gamemodeId'>>,
): IMatchResult {
  return {
    matchId: fields.matchId,
    gamemodeId: fields.gamemodeId ?? 'ctf',
    queueId: 'queue',
    winningTeam: fields.winningTeam,
    map: 'ctf_test',
    teams: { team1: [...fields.team1], team2: [...fields.team2] },
    players: [...fields.team1, ...fields.team2],
    displayNames: {},
    startedAt: new Date(fields.completedAt.getTime() - 10 * 60 * 1000),
    completedAt: fields.completedAt,
  };
}

/** Deterministic PRNG (mulberry32) so generated histories are reproducible. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A reproducible match history: 1v1 to 3v3 between a small player pool, with
 * gaps from seconds to weeks (so decay matters) and occasional results that
 * share a completion timestamp with the previous one, including with players
 * in common.
 */
export function generateHistory(
  count: number,
  options: { seed?: number; gamemodeId?: string; players?: number; start?: Date } = {},
): IMatchResult[] {
  const random = seededRandom(options.seed ?? 1);
  const pool = Array.from({ length: options.players ?? 9 }, (_, i) => `player-${i + 1}`);
  const results: IMatchResult[] = [];
  let time = (options.start ?? new Date('2026-01-01T12:00:00.000Z')).getTime();

  for (let i = 0; i < count; i++) {
    const roll = random();
    if (i > 0 && roll < 0.1) {
      // same timestamp as the previous result
    } else if (roll < 0.7) {
      time += 1000 + Math.floor(random() * 3 * 60 * 60 * 1000);
    } else {
      time += Math.floor(random() * 21 * 24 * 60 * 60 * 1000);
    }

    const teamSize = 1 + Math.floor(random() * 3);
    const shuffled = [...pool];
    for (let j = shuffled.length - 1; j > 0; j--) {
      const k = Math.floor(random() * (j + 1));
      [shuffled[j], shuffled[k]] = [shuffled[k], shuffled[j]];
    }

    results.push(
      makeMatchResult({
        matchId: `match-${String(i + 1).padStart(4, '0')}`,
        gamemodeId: options.gamemodeId,
        completedAt: new Date(time),
        winningTeam: random() < 0.5 ? 1 : 2,
        team1: shuffled.slice(0, teamSize),
        team2: shuffled.slice(teamSize, 2 * teamSize),
      }),
    );
  }
  return results;
}

/** Rating rows without storage ids, in a canonical order, for exact comparison. */
export function ratingRows(gamemodeId?: string): IRating[] {
  return fakeDb.ratings
    .filter((row) => gamemodeId === undefined || row.gamemode === gamemodeId)
    .map((row) => {
      const { _id, ...rest } = clone(row);
      void _id;
      return rest;
    })
    .sort((a, b) => (a.matchId === b.matchId ? a.player.localeCompare(b.player) : a.matchId.localeCompare(b.matchId)));
}
