/**
 * When a decision counts as undone: when an undo that stands (is not undone itself) targets it, as in the core's log.
 * An undo that is taken back therefore brings its target back only when no other undo of it stands. Pure, and the same
 * for every record of decisions.
 */
export interface Undoable {
  id: string;
  type?: string;
  /** undo: the decision it takes back. */
  target?: string;
  undoneBy?: unknown;
}

/** The marks for these undos, from the newest to the oldest: an undo is newer than what it targets. */
export function undoneIn(actions: readonly Undoable[]): Set<string> {
  const undone = new Set<string>();
  for (const { id, type, target } of [...actions].reverse()) {
    if (type === 'undo' && target !== undefined && !undone.has(id)) undone.add(target);
  }
  return undone;
}

/**
 * The actions with their marks as they are after `undo`, which itself is not added. Only what hangs on its target is
 * looked at again: the marks of other decisions stay, also those whose undo is not kept any more.
 */
export function markUndone<A extends Undoable>(
  actions: readonly A[],
  undo: A,
  markOf: (undo: A) => A['undoneBy'],
): A[] {
  const all = [...actions, undo];
  const isUndoOf = (action: A, id: string): boolean =>
    action.type === 'undo' && action.target === id && !action.undoneBy;
  let id = undo.target;
  while (id !== undefined) {
    const about = id;
    const index = all.findIndex((action) => action.id === about);
    if (index < 0) break;
    const { undoneBy: before, ...rest } = all[index];
    const undos = all.filter((action) => isUndoOf(action, about)).map(markOf);
    // Whoever took it back first, and still does, stays named.
    const mark = undos.find((known) => JSON.stringify(known) === JSON.stringify(before)) ?? undos.pop();
    all[index] = { ...rest, ...(mark !== undefined ? { undoneBy: mark } : {}) } as A;
    const changed = Boolean(before) !== (mark !== undefined);
    id = changed && rest.type === 'undo' ? rest.target : undefined;
  }
  return all.slice(0, -1);
}
