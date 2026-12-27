/**
 * One in-memory database standing in for MongoDB, for all four mongoose models of the bot.
 *
 * The store lives in an InMemoryDb object, not in the models' module, so it survives a simulated bot restart: the
 * world hands the same InMemoryDb to every bot instance it boots.
 *
 * Fidelity comes from the real schemas. Every document that is stored or updated is passed through the real
 * mongoose model first (which works without a connection), so defaults, casting, enum and required validation and
 * strict mode - a field that is not in the schema is silently dropped - behave like production. Unique indexes are
 * read from the schema and enforced with an E11000 error; `timestamps: true` is honoured.
 *
 * Supported, because src/ uses it:
 *   new Model(doc), doc.save(), doc.toObject()
 *   Model.findOne / find (awaitable, with .sort() .limit() .lean() .exec()), exists, countDocuments
 *   Model.updateOne / updateMany (plain fields, $set with dotted paths, $unset), insertMany, deleteOne / deleteMany
 *   Model.aggregate with $match, $sort, $limit, $unwind, $group ($first, $sum), $project (1, '$ref', $cond/$eq)
 *   Model.createIndexes
 *   filters: equality (on an array field: contains), $in, $nin, $ne, $gt(e), $lt(e), $exists, $or, $and, dotted paths
 * Everything else throws "not emulated: ...".
 *
 * Every operation is asynchronous, is recorded in `db.ops` ("Match.updateOne") and can be made to fail or to hang:
 *
 *   world.db.failNext('MatchResult.save');            // the next save of a MatchResult rejects
 *   const gate = world.db.pause('Player.findOne');    // the next Player.findOne waits ...
 *   gate.release();                                   // ... until released
 */
import { Query as MongooseQuery } from 'mongoose';
import { Match as RealMatch } from '../../src/models/Match';
import { MatchResult as RealMatchResult } from '../../src/models/MatchResult';
import { Player as RealPlayer } from '../../src/models/Player';
import { Rating as RealRating } from '../../src/models/Rating';
import type { Gate } from './discord';
import { NotEmulatedError, strict } from './strict';

type Doc = Record<string, any>;
type SortSpec = Record<string, 1 | -1>;

export type ModelName = 'Match' | 'MatchResult' | 'Player' | 'Rating';

const REAL_MODELS: Record<ModelName, any> = {
  Match: RealMatch,
  MatchResult: RealMatchResult,
  Player: RealPlayer,
  Rating: RealRating,
};

/** Date check that also holds for dates from another realm (jest runs tests in a vm context). */
function isDate(value: unknown): value is Date {
  return Object.prototype.toString.call(value) === '[object Date]';
}

/** Deep copy of plain data: objects, arrays, dates, buffers and primitives. */
function clone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (isDate(value)) return new Date(value.getTime()) as T;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as T;
  if (Array.isArray(value)) return value.map(clone) as T;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) as T;
}

function comparable(value: unknown): unknown {
  return isDate(value) ? value.getTime() : value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (isDate(a) || isDate(b)) return comparable(a) === comparable(b);
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a as Doc);
  const keysB = Object.keys(b as Doc);
  return keysA.length === keysB.length && keysA.every((key) => deepEqual((a as Doc)[key], (b as Doc)[key]));
}

function getPath(doc: Doc, path: string): unknown {
  return path.split('.').reduce<any>((value, key) => (value === null || value === undefined ? value : value[key]), doc);
}

function setPath(doc: Doc, path: string, value: unknown): void {
  const keys = path.split('.');
  let target = doc;
  for (const key of keys.slice(0, -1)) {
    if (target[key] === null || typeof target[key] !== 'object') target[key] = {};
    target = target[key];
  }
  target[keys[keys.length - 1]] = value;
}

/** MongoDB equality: null also matches a missing field, and a value matches an array that contains it. */
function equalsValue(value: unknown, expected: unknown): boolean {
  if (expected === null || expected === undefined) return value === null || value === undefined;
  if (Array.isArray(value) && !Array.isArray(expected)) return value.some((item) => deepEqual(item, expected));
  return deepEqual(value, expected);
}

function isOperatorObject(condition: unknown): condition is Doc {
  return (
    condition !== null &&
    typeof condition === 'object' &&
    !Array.isArray(condition) &&
    !isDate(condition) &&
    Object.keys(condition).some((key) => key.startsWith('$'))
  );
}

function compare(value: unknown, operand: unknown, test: (difference: number) => boolean): boolean {
  if (value === null || value === undefined) return false;
  const left = comparable(value) as number | string;
  const right = comparable(operand) as number | string;
  return test(left < right ? -1 : left > right ? 1 : 0);
}

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (!isOperatorObject(condition)) return equalsValue(value, condition);

  return Object.entries(condition).every(([operator, operand]) => {
    switch (operator) {
      case '$in':
        return (operand as unknown[]).some((candidate) => equalsValue(value, candidate));
      case '$nin':
        return !(operand as unknown[]).some((candidate) => equalsValue(value, candidate));
      case '$ne':
        return !equalsValue(value, operand);
      case '$exists':
        return (value !== undefined) === operand;
      case '$gt':
        return compare(value, operand, (d) => d > 0);
      case '$gte':
        return compare(value, operand, (d) => d >= 0);
      case '$lt':
        return compare(value, operand, (d) => d < 0);
      case '$lte':
        return compare(value, operand, (d) => d <= 0);
      default:
        throw new NotEmulatedError(`query operator ${operator}`);
    }
  });
}

export function matchesFilter(doc: Doc, filter: Doc = {}): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === '$or') return (condition as Doc[]).some((sub) => matchesFilter(doc, sub));
    if (key === '$and') return (condition as Doc[]).every((sub) => matchesFilter(doc, sub));
    if (key.startsWith('$')) throw new NotEmulatedError(`query operator ${key}`);
    return matchesCondition(getPath(doc, key), condition);
  });
}

function sortDocs<T extends Doc>(docs: T[], spec: SortSpec): T[] {
  const keys = Object.entries(spec);
  // Array.prototype.sort is stable: ties keep insertion order, like an in-memory sort in MongoDB.
  return [...docs].sort((a, b) => {
    for (const [field, direction] of keys) {
      const left = comparable(getPath(a, field)) as number | string;
      const right = comparable(getPath(b, field)) as number | string;
      if (left < right) return -direction;
      if (left > right) return direction;
    }
    return 0;
  });
}

/** `$field.path` reference or a literal, as used in $group / $project. */
function resolve(doc: Doc, expression: unknown): unknown {
  return typeof expression === 'string' && expression.startsWith('$') ? getPath(doc, expression.slice(1)) : expression;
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
      if (typeof spec !== 'string') throw new NotEmulatedError('$unwind with options');
      const field = spec.slice(1);
      docs = docs.flatMap((doc) =>
        ((getPath(doc, field) as unknown[]) ?? []).map((item) => {
          const unwound = { ...doc };
          setPath(unwound, field, item);
          return unwound;
        }),
      );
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
            throw new NotEmulatedError(`$group accumulator ${operator}`);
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
          } else if (expression?.$cond && Array.isArray(expression.$cond) && expression.$cond[0]?.$eq) {
            const [condition, whenTrue, whenFalse] = expression.$cond;
            const [left, right] = condition.$eq;
            projected[field] = resolve(doc, resolve(doc, left) === resolve(doc, right) ? whenTrue : whenFalse);
          } else {
            throw new NotEmulatedError(`$project expression for ${field}: ${JSON.stringify(expression)}`);
          }
        }
        return projected;
      });
    } else {
      throw new NotEmulatedError(`aggregation stage ${name}`);
    }
  }
  return docs;
}

function duplicateKeyError(collection: string, fields: string[], doc: Doc): Error {
  const key = fields.map((field) => `${field}: ${JSON.stringify(getPath(doc, field))}`).join(', ');
  const error = new Error(
    `E11000 duplicate key error collection: ${collection} index: ${fields.join('_')} dup key: { ${key} }`,
  );
  error.name = 'MongoServerError';
  (error as Error & { code: number }).code = 11000;
  return error;
}

class Collection {
  docs: Doc[] = [];
  readonly uniqueIndexes: string[][];
  readonly timestamps: boolean;

  constructor(
    readonly name: ModelName,
    private readonly real: any,
    private readonly nextId: () => number,
  ) {
    this.uniqueIndexes = (real.schema.indexes() as Array<[Doc, Doc]>)
      .filter(([, options]) => options.unique)
      .map(([fields]) => Object.keys(fields));
    this.timestamps = Boolean(real.schema.options.timestamps);
  }

  /** Runs `input` through the real schema: defaults, casting, strict mode and (optionally) validation. */
  hydrate(input: Doc, validate: boolean): Doc {
    const { _id, __v, ...fields } = input;
    void _id;
    void __v;
    const document = new this.real(clone(fields));
    if (validate) {
      const error = document.validateSync();
      if (error) throw error;
    }
    const plain = document.toObject({ versionKey: false });
    delete plain._id;
    return clone(plain);
  }

  private assertUnique(candidate: Doc): void {
    for (const fields of this.uniqueIndexes) {
      const clash = this.docs.find(
        (doc) => doc._id !== candidate._id && fields.every((f) => deepEqual(getPath(doc, f), getPath(candidate, f))),
      );
      if (clash) throw duplicateKeyError(this.name, fields, candidate);
    }
  }

  /** Inserts a new document, or replaces the one with the same _id. */
  store(input: Doc, id: number = this.nextId()): Doc {
    const doc: Doc = { ...this.hydrate(input, true), _id: id };
    const index = this.docs.findIndex((existing) => existing._id === id);
    if (this.timestamps) {
      const now = new Date();
      doc.createdAt = index >= 0 ? this.docs[index].createdAt : (doc.createdAt ?? now);
      doc.updatedAt = now;
    }
    this.assertUnique(doc);
    if (index >= 0) this.docs[index] = doc;
    else this.docs.push(doc);
    return doc;
  }

  /** Applies an update the way mongoose sends it: plain fields are a $set, unknown paths are dropped. */
  update(doc: Doc, update: Doc): void {
    const changes: Doc = {};
    const removed: string[] = [];
    for (const [key, value] of Object.entries(update)) {
      if (key === '$set') Object.assign(changes, value);
      else if (key === '$unset') removed.push(...Object.keys(value));
      else if (key.startsWith('$')) throw new NotEmulatedError(`update operator ${key}`);
      else changes[key] = value;
    }

    const merged = clone(doc);
    for (const [path, value] of Object.entries(changes)) setPath(merged, path, clone(value));
    for (const path of removed) {
      if (path.includes('.')) throw new NotEmulatedError(`$unset of a nested path (${path})`);
      delete merged[path];
    }
    const next: Doc = { ...this.hydrate(merged, false), _id: doc._id };
    if (this.timestamps) {
      next.createdAt = doc.createdAt;
      next.updatedAt = new Date();
    }
    this.assertUnique(next);
    this.docs[this.docs.indexOf(doc)] = next;
  }
}

/** Awaitable, chainable query like mongoose's Query, for the methods src/ chains. */
class Query<T> implements PromiseLike<T> {
  private sortSpec: SortSpec | null = null;
  private limitCount: number | null = null;
  private isLean = false;

  constructor(
    private readonly db: InMemoryDb,
    private readonly collection: Collection,
    private readonly op: string,
    private readonly filter: Doc,
    private readonly single: boolean,
  ) {
    return strict(this, MongooseQuery, 'Query');
  }

  sort(spec: SortSpec): this {
    this.sortSpec = spec;
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  lean(): this {
    this.isLean = true;
    return this;
  }

  exec(): Promise<T> {
    return this.db.run(this.op, () => {
      let docs = this.collection.docs.filter((doc) => matchesFilter(doc, this.filter));
      if (this.sortSpec) docs = sortDocs(docs, this.sortSpec);
      if (this.limitCount !== null) docs = docs.slice(0, this.limitCount);
      const results = docs.map((doc) => (this.isLean ? clone(doc) : toDocument(doc)));
      return (this.single ? (results[0] ?? null) : results) as T;
    });
  }

  then<R1 = T, R2 = never>(
    onFulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.exec().then(onFulfilled, onRejected);
  }
}

/** What a non-lean query hands out: the stored fields plus toObject(), detached from the store. */
function toDocument(stored: Doc): Doc {
  const document = clone(stored);
  Object.defineProperty(document, 'toObject', { value: () => ({ ...clone(stored), __v: 0 }), enumerable: false });
  Object.defineProperty(document, 'save', {
    value: () => {
      throw new NotEmulatedError('save() on a document returned by a query');
    },
    enumerable: false,
  });
  return document;
}

export interface FakeModel {
  new (doc: Doc): Doc;
  [staticName: string]: any;
}

function createModel(db: InMemoryDb, collection: Collection): FakeModel {
  const name = collection.name;

  function Model(this: Doc, input: Doc = {}) {
    const id = db.nextId();
    let saved = false;
    Object.assign(this, collection.hydrate(input, false), { _id: id });

    Object.defineProperty(this, 'save', {
      enumerable: false,
      value: () =>
        db.run(`${name}.save`, () => {
          const stored = collection.store({ ...this }, id);
          saved = true;
          Object.assign(this, clone(stored));
          return this;
        }),
    });
    Object.defineProperty(this, 'toObject', { enumerable: false, value: () => ({ ...clone({ ...this }), __v: 0 }) });
    Object.defineProperty(this, 'isNew', { enumerable: false, get: () => !saved });
  }

  const statics: Doc = {
    modelName: name,
    findOne: (filter: Doc = {}) => new Query<Doc | null>(db, collection, `${name}.findOne`, filter, true),
    find: (filter: Doc = {}) => new Query<Doc[]>(db, collection, `${name}.find`, filter, false),
    exists: (filter: Doc = {}) =>
      db.run(`${name}.exists`, () => {
        const found = collection.docs.find((doc) => matchesFilter(doc, filter));
        return found ? { _id: found._id } : null;
      }),
    countDocuments: (filter: Doc = {}) =>
      db.run(`${name}.countDocuments`, () => collection.docs.filter((doc) => matchesFilter(doc, filter)).length),
    updateOne: (filter: Doc, update: Doc) =>
      db.run(`${name}.updateOne`, () => {
        const doc = collection.docs.find((candidate) => matchesFilter(candidate, filter));
        if (doc) collection.update(doc, update);
        return { acknowledged: true, matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0, upsertedCount: 0 };
      }),
    updateMany: (filter: Doc, update: Doc) =>
      db.run(`${name}.updateMany`, () => {
        const docs = collection.docs.filter((candidate) => matchesFilter(candidate, filter));
        docs.forEach((doc) => collection.update(doc, update));
        return { acknowledged: true, matchedCount: docs.length, modifiedCount: docs.length, upsertedCount: 0 };
      }),
    insertMany: (docs: Doc[]) =>
      // Ordered insert: documents before the offending one stay, like MongoDB.
      db.run(`${name}.insertMany`, () => docs.map((doc) => toDocument(collection.store(doc)))),
    deleteOne: (filter: Doc = {}) =>
      db.run(`${name}.deleteOne`, () => {
        const index = collection.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (index >= 0) collection.docs.splice(index, 1);
        return { acknowledged: true, deletedCount: index >= 0 ? 1 : 0 };
      }),
    deleteMany: (filter: Doc = {}) =>
      db.run(`${name}.deleteMany`, () => {
        const before = collection.docs.length;
        collection.docs = collection.docs.filter((doc) => !matchesFilter(doc, filter));
        return { acknowledged: true, deletedCount: before - collection.docs.length };
      }),
    aggregate: (pipeline: Doc[]) => db.run(`${name}.aggregate`, () => clone(runPipeline(collection.docs, pipeline))),
    createIndexes: () => db.run(`${name}.createIndexes`, () => undefined),
  };
  Object.assign(Model, statics);

  // Any other static of the real model (findById, findOneAndUpdate, bulkWrite, ...) throws "not emulated".
  return strict(Model, Object.create(REAL_MODELS[name]), name) as unknown as FakeModel;
}

export class InMemoryDb {
  /** Every operation in the order it touched the data, e.g. "Match.updateOne". */
  ops: string[] = [];
  readonly models: Record<ModelName, FakeModel>;
  private readonly collections: Record<ModelName, Collection>;
  private idCounter = 1;
  private failures = new Map<string, Error[]>();
  private gates = new Map<string, { wait: Promise<void>; onReached: () => void }>();

  constructor() {
    const names = Object.keys(REAL_MODELS) as ModelName[];
    this.collections = Object.fromEntries(
      names.map((name) => [name, new Collection(name, REAL_MODELS[name], () => this.nextId())]),
    ) as Record<ModelName, Collection>;
    this.models = Object.fromEntries(names.map((name) => [name, createModel(this, this.collections[name])])) as Record<
      ModelName,
      FakeModel
    >;
  }

  /** Document ids count up, so sorting by _id is sorting by creation order (as with ObjectIds). */
  nextId(): number {
    return this.idCounter++;
  }

  /** The stored documents of a model (copies), in insertion order. */
  docs(name: ModelName, filter: Doc = {}): Doc[] {
    return clone(this.collections[name].docs.filter((doc) => matchesFilter(doc, filter)));
  }

  /** Stores documents directly, validated like a save. Returns the stored copies. */
  seed(name: ModelName, ...docs: Doc[]): Doc[] {
    return docs.map((doc) => clone(this.collections[name].store(doc)));
  }

  /** Makes the next `op` (e.g. "MatchResult.save") reject. Can be called repeatedly to queue up failures. */
  failNext(op: string, error: Error = new Error(`emulated database failure in ${op}`)): Error {
    this.failures.set(op, [...(this.failures.get(op) ?? []), error]);
    return error;
  }

  /** Makes every `op` from now on wait until the returned gate is released. */
  pause(op: string): Gate {
    let release!: () => void;
    let onReached!: () => void;
    const wait = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (onReached = resolve));
    this.gates.set(op, { wait, onReached });
    return {
      reached,
      release: () => {
        this.gates.delete(op);
        release();
      },
    };
  }

  /** Runs one operation with an asynchronous boundary on either side of the data access. */
  async run<T>(op: string, access: () => T): Promise<T> {
    await Promise.resolve();
    const gate = this.gates.get(op);
    if (gate) {
      gate.onReached();
      await gate.wait;
    }
    this.ops.push(op);
    const failure = this.failures.get(op)?.shift();
    if (failure) throw failure;
    const result = access();
    await Promise.resolve();
    return result;
  }
}
