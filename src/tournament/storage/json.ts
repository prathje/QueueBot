/**
 * The one rule about data that crosses the storage boundary: it is plain JSON.
 *
 * `toJson` makes a deep copy and normalises the way JSON.stringify does where that is harmless (a property whose
 * value is undefined is left out, -0 becomes 0), and throws where data would silently change shape in one database
 * and not in another: Dates, Maps, Sets, class instances, functions, bigint, NaN and infinities, undefined inside
 * an array, and the key `__proto__`. Every store runs its input through it, so all implementations accept and
 * return exactly the same data.
 */
export class NotJsonError extends Error {
  constructor(path: string, what: string) {
    super(`not plain JSON at ${path || '(root)'}: ${what}`);
    this.name = 'NotJsonError';
  }
}

export function isPlainObject(value: object): boolean {
  // Not `=== Object.prototype`: an object from another realm (a jest vm context, structuredClone) is plain too.
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function copy(value: unknown, path: string): unknown {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isFinite(value)) throw new NotJsonError(path, String(value));
      return value === 0 ? 0 : value;
    case 'object': {
      if (value === null) return null;
      if (Array.isArray(value)) {
        const result: unknown[] = [];
        // Not .map(): a hole in a sparse array must be found too.
        for (let index = 0; index < value.length; index++) {
          if (value[index] === undefined) throw new NotJsonError(`${path}[${index}]`, 'undefined in an array');
          result.push(copy(value[index], `${path}[${index}]`));
        }
        return result;
      }
      if (!isPlainObject(value)) {
        throw new NotJsonError(path, Object.prototype.toString.call(value).slice(8, -1));
      }
      const result: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        if (key === '__proto__') throw new NotJsonError(path, 'the key __proto__');
        if (item !== undefined) result[key] = copy(item, path ? `${path}.${key}` : key);
      }
      return result;
    }
    default:
      throw new NotJsonError(path, typeof value);
  }
}

/** A deep, validated copy of JSON-shaped data. Throws NotJsonError for anything JSON cannot hold. */
export function toJson<T>(value: T, path: string = ''): T {
  if (value === undefined) throw new NotJsonError(path, 'undefined');
  return copy(value, path) as T;
}
