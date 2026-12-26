/**
 * Makes gaps in the emulation loud.
 *
 * An emulated object only implements the part of a real class (a discord.js structure, a mongoose model) that the
 * bot uses today. `strict(target, RealClass)` wraps it so that touching any other member of the real class throws
 * "not emulated: Class.member" instead of quietly yielding undefined. Names the real class does not have either are
 * left alone (they read as undefined), so jest's matchers and pretty-printer can still poke at the object.
 */
export class NotEmulatedError extends Error {
  constructor(what: string) {
    super(`not emulated: ${what}`);
    this.name = 'NotEmulatedError';
  }
}

export function notEmulated(what: string): never {
  throw new NotEmulatedError(what);
}

const memberNameCache = new WeakMap<object, Set<string>>();

/** Every method, getter and static reachable through `real` (a class: its prototype chain; an object: itself). */
function memberNames(real: object): Set<string> {
  let names = memberNameCache.get(real);
  if (names) return names;

  names = new Set<string>();
  let current: object | null = typeof real === 'function' ? (real as { prototype: object }).prototype : real;
  while (current && current !== Object.prototype && current !== Function.prototype) {
    for (const name of Object.getOwnPropertyNames(current)) names.add(name);
    current = Object.getPrototypeOf(current);
  }
  memberNameCache.set(real, names);
  return names;
}

/**
 * @param target the emulated object
 * @param real the real class (or object) it stands in for; null if there is none to compare with
 * @param label used in the error message, e.g. "TextChannel"
 * @param fields data fields of the real class that live on its instances rather than on its prototype
 */
export function strict<T extends object>(target: T, real: object | null, label: string, fields: string[] = []): T {
  const known = new Set<string>([...(real ? memberNames(real) : []), ...fields]);
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === 'symbol' || prop in obj) return Reflect.get(obj, prop, receiver);
      if (known.has(prop)) throw new NotEmulatedError(`${label}.${prop}`);
      return undefined;
    },
  });
}
