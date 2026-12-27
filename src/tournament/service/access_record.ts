/**
 * What administrators decided with /tournament_council: who has access to the council channel, and who has not. Kept in
 * the data of the gamemode, like the seats (seat_record.ts), and undone in any order like every other decision. Pure;
 * access_desk.ts carries it out.
 *
 * The newest decision about a player that stands counts. When none stands any more, it is again as it was before the
 * first of them.
 */
import type { CycleData } from './cycle_data';
import { Access, isFinal, PostRecord, seatsOf, withSeats } from './seat_record';

/** What the own overwrite of a player says about seeing the council channel. */
export type View = 'allow' | 'deny' | null;

/** How it was before a decision. */
export interface AccessBefore {
  view: View;
  /** The election that counted then, and what was final about their access. `bot`: the bot's, from their seat. */
  election?: string;
  state?: Access['state'] | 'bot';
}

export interface AccessAction {
  /** `a1`, `a2`, ...: counted per gamemode, never used twice. */
  id: string;
  type: 'add' | 'remove' | 'undo';
  at: number;
  by: string;
  playerId: string;
  /** Made up, for the custom id of its Undo button: there may be no tournament and no poll it could name. */
  on: string;
  before: AccessBefore;
  /** The decision that `before` came from, if it was one of these. */
  previous?: string;
  /** undo: the action it takes back. */
  target?: string;
  undoneBy?: string;
  post?: PostRecord;
}

/** What is still to be written to the channel: stored with the decision, so that it is done whatever happens. */
export type AccessTodo = Record<string, { view: View; at: number }>;

const KEPT_ACTIONS = 60;

export const accessActionsOf = (data: CycleData): AccessAction[] =>
  (data.accessActions as AccessAction[] | undefined) ?? [];
export const accessTodoOf = (data: CycleData): AccessTodo => (data.accessTodo as AccessTodo | undefined) ?? {};

/** The decision about this player that counts; undefined: none. */
export const standingAccess = (actions: readonly AccessAction[], playerId: string): AccessAction | undefined =>
  actions.filter((action) => action.playerId === playerId && action.type !== 'undo' && !action.undoneBy).slice(-1)[0];

/** What was there before anything of this was decided about the player. */
function originally(actions: readonly AccessAction[], playerId: string): AccessBefore | null {
  let action = actions.filter((known) => known.playerId === playerId && known.type !== 'undo').slice(-1)[0];
  while (action?.previous) {
    const { previous } = action;
    const earlier = actions.find(({ id }) => id === previous);
    if (!earlier) break;
    action = earlier;
  }
  return action?.before ?? null;
}

const setAccess = (data: CycleData, playerId: string, access: Access): CycleData =>
  withSeats(data, ({ given }) => ({ given: { ...given, [playerId]: access } }));

const setTodo = (data: CycleData, playerId: string, view: View, at: number): CycleData => ({
  ...data,
  accessTodo: { ...accessTodoOf(data), [playerId]: { view, at } },
});

/** Done, unless something else was decided meanwhile. */
export function withoutTodo(data: CycleData, playerId: string, at: number): CycleData | null {
  const { [playerId]: done, ...rest } = accessTodoOf(data);
  return done?.at === at ? { ...data, accessTodo: rest } : null;
}

function append(data: CycleData, action: AccessAction): CycleData {
  const actions = [...accessActionsOf(data), action];
  const old = actions.slice(0, -KEPT_ACTIONS).filter((known) => !known.post);
  return { ...data, accessActions: [...old, ...actions.slice(-KEPT_ACTIONS)] };
}

const nextId = (data: CycleData): string => `a${Number(accessActionsOf(data).slice(-1)[0]?.id.slice(1) ?? 0) + 1}`;

/** How it is now, for `before`. `view`: what their overwrite says. */
export function accessNow(data: CycleData, playerId: string, view: View): AccessBefore {
  const seats = seatsOf(data);
  const access = seats && Object.prototype.hasOwnProperty.call(seats.given, playerId) ? seats.given[playerId] : null;
  return {
    view,
    ...(seats ? { election: seats.tournamentId } : {}),
    ...(access ? { state: isFinal(access) ? access.state : 'bot' } : {}),
  };
}

/**
 * Carries out for the records what the player's access should be now. Given this way it is an administrator's: no
 * election takes it away. Taken this way it is final until they are elected again.
 */
const decided = (data: CycleData, playerId: string, type: 'add' | 'remove', byRole: boolean, at: number): CycleData =>
  setTodo(
    setAccess(data, playerId, { state: type === 'add' ? 'theirs' : 'taken', at }),
    playerId,
    // Without an overwrite of their own a role would let them in.
    type === 'add' ? 'allow' : byRole ? 'deny' : null,
    at,
  );

/**
 * Whether the access was changed since, by hand or by an election: the decision that stands does not say any more what
 * is on the channel. Taking it back then leaves the channel alone.
 */
export function changedSince(data: CycleData, playerId: string, view: View): boolean {
  const standing = standingAccess(accessActionsOf(data), playerId);
  const waits = Object.prototype.hasOwnProperty.call(accessTodoOf(data), playerId);
  return standing !== undefined && !waits && (standing.type === 'add') !== (view === 'allow');
}

/** `byRole`: one of their roles has access, so that they need to be kept out on their own. */
export function withAccess(
  data: CycleData,
  input: { type: 'add' | 'remove'; playerId: string; by: string; at: number; on: string },
  now: { view: View; byRole: boolean },
): CycleData {
  const { type, playerId, at } = input;
  const standing = standingAccess(accessActionsOf(data), playerId);
  // Somebody may have changed it by hand since: then that is what an undo goes back to.
  const holds = standing && (standing.type === 'add') === (now.view === 'allow');
  const action: AccessAction = {
    id: nextId(data),
    ...input,
    before: accessNow(data, playerId, now.view),
    ...(holds ? { previous: standing.id } : {}),
  };
  return append(decided(data, playerId, type, now.byRole, at), action);
}

/** Takes a decision back, also one that took another one back; null: there is none, or it was undone already. */
export function withoutAccess(
  data: CycleData,
  id: string | undefined,
  input: { by: string; at: number },
  now: (playerId: string) => { view: View; byRole: boolean },
): CycleData | null {
  const actions = [...accessActionsOf(data)];
  const target = actions.find((action) => action.id === id && !action.undoneBy);
  if (!target) return null;
  const { playerId, on } = target;
  const undo = nextId(data);
  const toggle = (which: string | undefined, undoneBy: string | undefined): void => {
    const index = actions.findIndex((action) => action.id === which);
    if (index < 0) return;
    const { undoneBy: _old, ...rest } = actions[index];
    actions[index] = { ...rest, ...(undoneBy ? { undoneBy } : {}) };
    if (rest.type === 'undo') toggle(rest.target, undoneBy ? undefined : rest.id);
  };
  toggle(target.id, undo);

  const [was, is] = [standingAccess(accessActionsOf(data), playerId), standingAccess(actions, playerId)];
  const { view, byRole } = now(playerId);
  let next: CycleData = { ...data, accessActions: actions };
  // An older decision that did not count: nothing changes about the channel.
  if (is?.id !== was?.id && !changedSince(data, playerId, view)) {
    if (is) next = decided(next, playerId, is.type as 'add' | 'remove', byRole, input.at);
    else next = restored(next, playerId, originally(actions, playerId), view, input.at);
  }
  return append(next, {
    ...{ id: undo, type: 'undo', at: input.at, by: input.by, playerId, on, target: target.id },
    before: accessNow(data, playerId, view),
  });
}

/** As it was before the first decision. What an election says since then comes on top, by itself (seats.ts). */
function restored(data: CycleData, playerId: string, before: AccessBefore | null, view: View, at: number): CycleData {
  const same = before?.election !== undefined && before.election === seatsOf(data)?.tournamentId;
  if (before?.state === 'bot') {
    // The bot's own again: it stays or goes with the seat.
    const access = view === 'allow' ? 'given' : 'removed';
    return setTodo(setAccess(data, playerId, { state: access, at }), playerId, view === 'allow' ? 'allow' : null, at);
  }
  const final = same && (before?.state === 'taken' || before?.state === 'theirs') ? before.state : null;
  const state = final ?? (before?.view ? 'theirs' : 'removed');
  return setTodo(setAccess(data, playerId, { state, at }), playerId, before?.view ?? null, at);
}

/** In the words of the log: "<somebody> ...". */
export const describeAccess = (action: AccessAction, actions: readonly AccessAction[]): string => {
  if (action.type === 'add') return `added <@${action.playerId}> to the council`;
  if (action.type === 'remove') return `removed <@${action.playerId}> from the council`;
  const target = actions.find(({ id }) => id === action.target);
  if (target?.type === 'undo') return `undid \`${target.id}\` (the undo of \`${target.target}\`)`;
  return `undid \`${action.target}\`${target ? ` (<@${target.by}> ${describeAccess(target, actions)})` : ''}`;
};
