/**
 * In-memory stand-in for a mongoose model, for use in jest.mock factories:
 *
 *   jest.mock('../src/models/Match', () => ({ Match: require('./helpers/model_fakes').createFakeModel() }));
 *   const MatchModel = asFakeModel(Match);
 *   beforeEach(() => MatchModel.fake.reset());
 *
 * It supports what the services use: `new Model(doc).save()`, `toObject()`, and the statics findOne, find,
 * updateOne and updateMany, all backed by one array of plain documents (`Model.fake.docs`). The statics and
 * `Model.fake.save` are jest.fn, so a test can inspect calls or make one reject with mockRejectedValueOnce.
 *
 * Queries understand plain equality, $in, $nin, $ne, $exists, $or and $and. Updates understand plain fields and
 * $set. Anything else throws, so that a new query shape is noticed instead of silently matching nothing.
 */

type Doc = Record<string, any>;

export interface FakeModel extends jest.Mock {
  findOne: jest.Mock;
  find: jest.Mock;
  updateOne: jest.Mock;
  updateMany: jest.Mock;
  fake: {
    /** The stored documents (plain objects). Seed with seed(), or inspect directly. */
    docs: Doc[];
    /** Every object created with `new Model(...)`, oldest first. */
    instances: Doc[];
    /** Called by every instance's save() with the instance. */
    save: jest.Mock;
    /** Adds documents to the store without going through save(). */
    seed(...docs: Doc[]): void;
    /** Empties the store and restores all default implementations. */
    reset(): void;
  };
}

const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

function matchesCondition(value: any, condition: any): boolean {
  const isOperatorObject =
    condition !== null &&
    typeof condition === 'object' &&
    !Array.isArray(condition) &&
    !(condition instanceof Date) &&
    Object.keys(condition).some((key) => key.startsWith('$'));

  if (!isOperatorObject) {
    return JSON.stringify(value ?? null) === JSON.stringify(condition ?? null);
  }

  return Object.entries(condition).every(([operator, operand]: [string, any]) => {
    switch (operator) {
      case '$in':
        return operand.includes(value ?? null);
      case '$nin':
        return !operand.includes(value ?? null);
      case '$ne':
        return (value ?? null) !== (operand ?? null);
      case '$exists':
        return (value !== undefined) === operand;
      default:
        throw new Error(`model_fakes: unsupported query operator ${operator}`);
    }
  });
}

export function matchesQuery(doc: Doc, query: Doc = {}): boolean {
  return Object.entries(query).every(([key, condition]) => {
    if (key === '$or') return condition.some((sub: Doc) => matchesQuery(doc, sub));
    if (key === '$and') return condition.every((sub: Doc) => matchesQuery(doc, sub));
    if (key.startsWith('$')) throw new Error(`model_fakes: unsupported query operator ${key}`);
    return matchesCondition(doc[key], condition);
  });
}

function applyUpdate(doc: Doc, update: Doc): void {
  for (const [key, value] of Object.entries(update)) {
    if (key === '$set') {
      Object.assign(doc, clone(value));
    } else if (key.startsWith('$')) {
      throw new Error(`model_fakes: unsupported update operator ${key}`);
    } else {
      doc[key] = clone(value);
    }
  }
}

/** What findOne/find hand out: the stored fields plus toObject(), detached from the store. */
function toResult(doc: Doc): Doc {
  const result = clone(doc);
  Object.defineProperty(result, 'toObject', { value: () => clone(doc), enumerable: false });
  return result;
}

export function createFakeModel(): FakeModel {
  const Model = jest.fn() as unknown as FakeModel;

  Model.findOne = jest.fn();
  Model.find = jest.fn();
  Model.updateOne = jest.fn();
  Model.updateMany = jest.fn();
  Model.fake = {
    docs: [],
    instances: [],
    save: jest.fn(),
    seed(...docs: Doc[]) {
      Model.fake.docs.push(...docs.map(clone));
    },
    reset() {
      Model.fake.docs.length = 0;
      Model.fake.instances.length = 0;
      for (const mock of [Model, Model.findOne, Model.find, Model.updateOne, Model.updateMany, Model.fake.save]) {
        mock.mockReset();
      }
      install();
    },
  };

  function install(): void {
    Model.mockImplementation(function (this: Doc, doc: Doc) {
      Object.assign(this, clone(doc));
      Object.defineProperty(this, 'save', { value: jest.fn(() => Model.fake.save(this)), enumerable: false });
      Object.defineProperty(this, 'toObject', { value: () => clone({ ...this }), enumerable: false });
      Model.fake.instances.push(this);
    });
    Model.fake.save.mockImplementation(async (instance: Doc) => {
      Model.fake.docs.push(clone({ ...instance }));
      return instance;
    });
    Model.findOne.mockImplementation(async (query: Doc) => {
      const doc = Model.fake.docs.find((candidate) => matchesQuery(candidate, query));
      return doc ? toResult(doc) : null;
    });
    Model.find.mockImplementation(async (query: Doc) =>
      Model.fake.docs.filter((candidate) => matchesQuery(candidate, query)).map(toResult),
    );
    Model.updateOne.mockImplementation(async (query: Doc, update: Doc) => {
      const doc = Model.fake.docs.find((candidate) => matchesQuery(candidate, query));
      if (doc) applyUpdate(doc, update);
      return { matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
    });
    Model.updateMany.mockImplementation(async (query: Doc, update: Doc) => {
      const docs = Model.fake.docs.filter((candidate) => matchesQuery(candidate, query));
      docs.forEach((doc) => applyUpdate(doc, update));
      return { matchedCount: docs.length, modifiedCount: docs.length };
    });
  }

  install();
  return Model;
}

/** Typed access to a model that was replaced through jest.mock. */
export function asFakeModel(model: unknown): FakeModel {
  return model as FakeModel;
}
