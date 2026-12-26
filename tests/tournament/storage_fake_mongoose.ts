/**
 * A stand-in for a MongoDB server behind the two mongoose models of MongoTournamentStore, for tests without a
 * database. It implements exactly the calls the store makes and throws "not emulated" for anything else.
 *
 * (tests/emulator/db.ts does the same job for the four older models, but it is closed over those and has no
 * update operators, upsert or partial indexes; this one is separate so it could be written without touching it.)
 *
 * What is real, to keep the fake honest:
 *  - mongoose itself does the casting: an inserted document is built and validated by the real model (defaults,
 *    strict mode, enums, `minimize`), and filters and updates are cast by a real mongoose Query, exactly as before
 *    they would go to the server. A filter condition that mongoose would drop is dropped here too.
 *  - documents are held as BSON bytes, serialised and deserialised by the driver's own BSON library, so what a
 *    read returns has been through the same encoding as in production (an ObjectId `_id`, numbers as int32 or
 *    double, `undefined` turned into null, ...).
 *  - unique indexes, including partial ones, are read from the schema and enforced with an E11000 error.
 *
 * What is modelled, not real: the server's matching and update operators (only the ones listed below), and its
 * atomicity - one operation here is one synchronous step, with an asynchronous boundary on either side, so
 * concurrent operations interleave between steps, never within one. That is MongoDB's single-document guarantee
 * taken as given; scripts/verify_tournament_store.ts checks the store against a real server.
 *
 * Supported:
 *   Model.createIndexes()
 *   Model.create(doc)
 *   Model.findOne(filter, projection?).lean()
 *   Model.find(filter, projection?).sort(spec).limit(n).lean()
 *   Model.updateOne(filter, update)                                   -> { matchedCount, modifiedCount }
 *   Model.findOneAndUpdate(filter, update, { upsert, new }).lean()
 *   filters: equality, $nin, on top-level fields and on a field of the objects in an array ('eventLog.id')
 *   updates: $set, $inc, $push with $each, $setOnInsert - on top-level fields
 *   projections: { field: 0 } or { field: 1, 'array.field': 1 }
 */
import mongoose, { Model } from 'mongoose';

const { BSON } = mongoose.mongo;

type Doc = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyModel = Model<any>;

function notEmulated(what: string): never {
  throw new Error(`not emulated: ${what}`);
}

/** The values at `path`, looking into the elements of arrays on the way, as MongoDB does. */
function valuesAt(doc: unknown, path: string[]): unknown[] {
  if (path.length === 0) return [doc];
  if (Array.isArray(doc)) return doc.flatMap((item) => valuesAt(item, path));
  if (doc === null || typeof doc !== 'object') return [];
  const [head, ...rest] = path;
  return head in (doc as Doc) ? valuesAt((doc as Doc)[head], rest) : [];
}

const scalar = (value: unknown): boolean => value === null || ['string', 'number', 'boolean'].includes(typeof value);

function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([path, condition]) => {
    if (path.startsWith('$')) notEmulated(`query operator ${path}`);
    const values = valuesAt(doc, path.split('.'));
    if (scalar(condition)) return values.some((value) => value === condition);
    const operators = Object.keys(condition);
    if (operators.length === 1 && operators[0] === '$nin') {
      return !values.some((value) => (condition.$nin as unknown[]).includes(value));
    }
    if (operators.length === 1 && operators[0] === '$type' && condition.$type === 'number') {
      return values.some((value) => typeof value === 'number');
    }
    return notEmulated(`query condition ${JSON.stringify(condition)}`);
  });
}

function project(doc: Doc, projection: Doc | undefined): Doc {
  if (!projection || Object.keys(projection).length === 0) return doc;
  const entries = Object.entries(projection);
  if (entries.every(([, flag]) => flag === 0)) {
    return Object.fromEntries(Object.entries(doc).filter(([key]) => projection[key] !== 0));
  }
  if (!entries.every(([, flag]) => flag === 1)) notEmulated(`projection ${JSON.stringify(projection)}`);
  const result: Doc = { _id: doc._id };
  for (const [path] of entries) {
    const [field, sub, ...more] = path.split('.');
    if (more.length > 0) notEmulated(`projection path ${path}`);
    if (!(field in doc)) continue;
    if (sub === undefined) result[field] = doc[field];
    else if (Array.isArray(doc[field])) {
      result[field] = doc[field].map((item: Doc) => (sub in item ? { [sub]: item[sub] } : {}));
    } else notEmulated(`projection path ${path} into a non-array`);
  }
  return result;
}

function applyUpdate(doc: Doc, update: Doc, inserting: boolean): void {
  for (const [operator, changes] of Object.entries(update) as Array<[string, Doc]>) {
    for (const [field, operand] of Object.entries(changes)) {
      if (field.includes('.') || field.startsWith('$')) notEmulated(`update path ${field}`);
      if (operator === '$set') doc[field] = operand;
      else if (operator === '$setOnInsert') {
        if (inserting) doc[field] = operand;
      } else if (operator === '$inc') {
        if (doc[field] !== undefined && typeof doc[field] !== 'number') throw new Error(`$inc on non-number ${field}`);
        doc[field] = (doc[field] ?? 0) + operand;
      } else if (operator === '$push') {
        if (!operand || !Array.isArray(operand.$each) || Object.keys(operand).length !== 1) {
          notEmulated('$push without $each');
        }
        if (doc[field] !== undefined && !Array.isArray(doc[field])) throw new Error(`$push on non-array ${field}`);
        doc[field] = [...(doc[field] ?? []), ...operand.$each];
      } else notEmulated(`update operator ${operator}`);
    }
  }
}

interface UniqueIndex {
  name: string;
  fields: string[];
  partial: Doc | null;
}

class Collection {
  /** BSON bytes of every document, in insertion order. */
  docs: Uint8Array[] = [];
  /** The unique indexes that exist: none before createIndexes(), as on a real server. */
  indexes: UniqueIndex[] = [];

  constructor(readonly name: string) {}

  read(): Doc[] {
    return this.docs.map((bytes) => BSON.deserialize(bytes));
  }

  private key(doc: Doc, index: UniqueIndex): string | null {
    if (index.partial && !matches(doc, index.partial)) return null;
    return JSON.stringify(index.fields.map((field) => doc[field] ?? null));
  }

  /** Writes `doc` at `position` (or appends it) unless a unique index forbids it. */
  write(doc: Doc, position: number): void {
    const others = this.read().filter((_, index) => index !== position);
    if (position === this.docs.length && others.some((other) => String(other._id) === String(doc._id))) {
      throw duplicateKey(this.name, { name: '_id_', fields: ['_id'], partial: null }, doc);
    }
    for (const index of this.indexes) {
      const key = this.key(doc, index);
      if (key !== null && others.some((other) => this.key(other, index) === key)) {
        throw duplicateKey(this.name, index, doc);
      }
    }
    this.docs[position] = BSON.serialize(doc);
  }
}

function duplicateKey(collection: string, index: UniqueIndex, doc: Doc): Error {
  const keyValue = Object.fromEntries(index.fields.map((field) => [field, doc[field] ?? null]));
  const error = new Error(
    `E11000 duplicate key error collection: fake.${collection} index: ${index.name} dup key: ${JSON.stringify(keyValue)}`,
  ) as Error & Doc;
  error.name = 'MongoServerError';
  error.code = 11000;
  error.keyPattern = Object.fromEntries(index.fields.map((field) => [field, 1]));
  error.keyValue = keyValue;
  return error;
}

/** The "server": holds the collections, so several sets of models (several bot processes) can share it. */
export class FakeMongo {
  /** Every operation in the order it ran, e.g. "tournaments.updateOne". */
  readonly ops: string[] = [];
  private readonly collections = new Map<string, Collection>();

  collection(name: string): Collection {
    let collection = this.collections.get(name);
    if (!collection) this.collections.set(name, (collection = new Collection(name)));
    return collection;
  }

  /** The stored documents of a collection, decoded. */
  docs(name: string): Doc[] {
    return this.collection(name).read();
  }

  /** The BSON size of every stored document of a collection. */
  sizes(name: string): number[] {
    return this.collection(name).docs.map((bytes) => bytes.length);
  }

  async run<T>(op: string, access: () => T): Promise<T> {
    await Promise.resolve();
    this.ops.push(op);
    const result = access();
    await Promise.resolve();
    return result;
  }
}

/** The filter and the update as mongoose would send them for `real.<op>(filter, update)`. */
function cast(real: AnyModel, op: 'find' | 'updateOne' | 'findOneAndUpdate', filter: Doc, update?: Doc): [Doc, Doc] {
  const query = (op === 'find'
    ? real.find(filter)
    : op === 'updateOne'
      ? real.updateOne(filter, update ?? {})
      : real.findOneAndUpdate(filter, update ?? {})) as unknown as Doc;
  if (typeof query._castConditions !== 'function' || typeof query._castUpdate !== 'function') {
    throw new Error('this mongoose version has no Query._castConditions/_castUpdate: adapt storage_fake_mongoose.ts');
  }
  query._castConditions();
  if (query.error()) throw query.error();
  const castFilter = structuredCloneBson(query.getFilter());
  const castUpdate = update ? structuredCloneBson(query._castUpdate(query.getUpdate()) ?? {}) : {};
  return [castFilter, castUpdate];
}

/** A copy through BSON, so the fake never holds on to the caller's objects. */
function structuredCloneBson(value: Doc): Doc {
  return BSON.deserialize(BSON.serialize(value));
}

class LeanQuery<T> implements PromiseLike<T> {
  private sortSpec: Record<string, 1 | -1> = {};
  private limitCount: number | null = null;
  private isLean = false;

  constructor(private readonly execute: (sort: Record<string, 1 | -1>, limit: number | null) => Promise<T>) {}

  sort(spec: Record<string, 1 | -1>): this {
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

  then<R1 = T, R2 = never>(
    onFulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
    onRejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    if (!this.isLean)
      return Promise.reject(new Error('not emulated: a query without lean()')).then(onFulfilled, onRejected);
    return this.execute(this.sortSpec, this.limitCount).then(onFulfilled, onRejected);
  }
}

function sorted(docs: Doc[], spec: Record<string, 1 | -1>): Doc[] {
  return [...docs].sort((a, b) => {
    for (const [field, direction] of Object.entries(spec)) {
      if (a[field] < b[field]) return -direction;
      if (a[field] > b[field]) return direction;
    }
    return 0;
  });
}

/** A model with the interface of `real` (as far as the store uses it) whose data lives in `db`. */
export function fakeModel(real: AnyModel, db: FakeMongo): AnyModel {
  const collection = db.collection(real.collection.collectionName);
  const name = collection.name;

  const find = (filter: Doc, projection: Doc | undefined, single: boolean) =>
    new LeanQuery<Doc | Doc[] | null>((sort, limit) =>
      db.run(`${name}.${single ? 'findOne' : 'find'}`, () => {
        const [castFilter] = cast(real, 'find', filter);
        let docs = sorted(
          collection.read().filter((doc) => matches(doc, castFilter)),
          sort,
        );
        if (limit !== null) docs = docs.slice(0, limit);
        const results = docs.map((doc) => project(doc, projection));
        return single ? (results[0] ?? null) : results;
      }),
    );

  const update = (op: 'updateOne' | 'findOneAndUpdate', filter: Doc, changes: Doc, upsert: boolean): Doc | null => {
    const [castFilter, castUpdate] = cast(real, op, filter, changes);
    const docs = collection.read();
    const position = docs.findIndex((doc) => matches(doc, castFilter));
    if (position >= 0) {
      const doc = docs[position];
      applyUpdate(doc, castUpdate, false);
      collection.write(doc, position);
      return doc;
    }
    if (!upsert) return null;
    const doc: Doc = {};
    for (const [field, value] of Object.entries(castFilter)) if (scalar(value)) doc[field] = value;
    if (doc._id === undefined) doc._id = new mongoose.Types.ObjectId();
    applyUpdate(doc, castUpdate, true);
    collection.write(doc, docs.length);
    return doc;
  };

  const fake = {
    modelName: real.modelName,
    schema: real.schema,
    collection: real.collection,

    createIndexes: () =>
      db.run(`${name}.createIndexes`, () => {
        collection.indexes = (real.schema.indexes() as Array<[Doc, Doc]>)
          .filter(([, options]) => options.unique)
          .map(([fields, options]) => ({
            name: Object.entries(fields)
              .map(([field, direction]) => `${field}_${direction}`)
              .join('_'),
            fields: Object.keys(fields),
            partial: options.partialFilterExpression ?? null,
          }));
        // Like the server: building a unique index over data that violates it fails.
        const docs = collection.read();
        collection.docs = [];
        docs.forEach((doc, position) => collection.write(doc, position));
      }),

    create: async (input: Doc) => {
      if (Array.isArray(input)) notEmulated('create with an array');
      const document = new real(input);
      await document.validate();
      const plain = document.toObject();
      await db.run(`${name}.create`, () => collection.write(plain, collection.docs.length));
      return document;
    },

    findOne: (filter: Doc = {}, projection?: Doc) => find(filter, projection, true),
    find: (filter: Doc = {}, projection?: Doc) => find(filter, projection, false),

    updateOne: (filter: Doc, changes: Doc, options?: Doc) => {
      if (options && Object.keys(options).length > 0) notEmulated('updateOne options');
      return db.run(`${name}.updateOne`, () => {
        const matched = update('updateOne', filter, changes, false) ? 1 : 0;
        return {
          acknowledged: true,
          matchedCount: matched,
          modifiedCount: matched,
          upsertedCount: 0,
          upsertedId: null,
        };
      });
    },

    findOneAndUpdate: (filter: Doc, changes: Doc, options: Doc = {}) => {
      const unknown = Object.keys(options).filter((key) => !['upsert', 'new'].includes(key));
      if (unknown.length > 0 || options.new !== true)
        notEmulated(`findOneAndUpdate options ${JSON.stringify(options)}`);
      return new LeanQuery<Doc | null>(() =>
        db.run(`${name}.findOneAndUpdate`, () => update('findOneAndUpdate', filter, changes, options.upsert === true)),
      );
    },
  };

  // Anything else of a model (save, aggregate, bulkWrite, deleteOne, ...) is a loud gap, not a silent undefined.
  return new Proxy(fake, {
    get(target, property, receiver) {
      if (typeof property === 'string' && !(property in target) && property in real) {
        notEmulated(`${real.modelName}.${property}`);
      }
      return Reflect.get(target, property, receiver);
    },
  }) as unknown as AnyModel;
}
