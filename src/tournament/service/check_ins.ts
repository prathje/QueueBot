/**
 * The council checks players in, or takes a check-in back. Pure.
 *
 * It does to a sign-up what the player's own click does, no more: whoever is checked in still gets a place by the order
 * of the sign-ups. Players can change it themselves afterwards, and an undo leaves alone what they did.
 *
 * Whether somebody is checked in is one number here, their `state`: since when they are (> 0), since when a check-in of
 * theirs is taken back (< 0), or 0. As every change has its own moment, a state says who made it.
 */
import type { Enrolment } from './enrolment';
import { isActive } from './enrolment';
import type { CouncilAction, ServiceMeta } from './meta';

export interface CheckinEffect {
  kind: 'checkedIn' | 'checkedOut';
  playerId: string;
  /** The state before and after it. */
  was: number;
  now: number;
  /** An undo: `now` is not from before the decision, it is a check-in from before check-in was closed in between. */
  earlier?: true;
}

export const checkinState = ({ checkedInAt, uncheckedAt }: Enrolment): number =>
  checkedInAt ?? (uncheckedAt ? -uncheckedAt : 0);

export function withCheckinState(enrolment: Enrolment, state: number): Enrolment {
  const { checkedInAt: _in, uncheckedAt: _out, ...rest } = enrolment;
  return { ...rest, ...(state > 0 ? { checkedInAt: state } : state < 0 ? { uncheckedAt: -state } : {}) };
}

export const checkinEffect = (playerId: string, was: number, now: number): CheckinEffect => ({
  kind: now > 0 ? 'checkedIn' : 'checkedOut',
  playerId,
  was,
  now,
});

const enrolmentOf = (meta: ServiceMeta, playerId: string): Enrolment | undefined =>
  Object.prototype.hasOwnProperty.call(meta.enrolments, playerId) ? meta.enrolments[playerId] : undefined;

/** Null: they are not signed up (any more), or it is like this already. */
export function setCheckin(meta: ServiceMeta, playerId: string, state: number): ServiceMeta | null {
  const enrolment = enrolmentOf(meta, playerId);
  if (meta.phase !== 'checkin' || !enrolment || !isActive(enrolment) || checkinState(enrolment) === state) return null;
  return { ...meta, enrolments: { ...meta.enrolments, [playerId]: withCheckinState(enrolment, state) } };
}

/**
 * The state that follows from the decisions which stand, for a player who has this one. If the player made it
 * themselves it stays. Otherwise it is that of the last decision that stands, or what the player had before the
 * decisions that led here.
 */
export function decidedState(state: number, playerId: string, actions: readonly CouncilAction[]): number {
  const about = actions.flatMap(({ type, undoneBy, effect }) =>
    (effect?.kind === 'checkedIn' || effect?.kind === 'checkedOut') && effect.playerId === playerId
      ? [{ effect, stands: !undoneBy && (type === 'effect' || effect.earlier === true) }]
      : [],
  );
  let index = about.length - 1;
  while (index >= 0 && about[index].effect.now !== state) index--;
  if (index < 0) return state;
  while (!about[index].stands) {
    const { was } = about[index].effect;
    // The decision that led to that. Not always the one before: what was undone while check-in was closed, or while
    // the player was off the list, changed nothing then and is not in here. 0 is no moment, so it names no decision.
    let from = index - 1;
    while (was !== 0 && from >= 0 && about[from].effect.now !== was) from--;
    if (from < 0 || about[from].effect.now !== was) return was;
    index = from;
  }
  return about[index].effect.now;
}

/**
 * Which opening of check-in this moment was in, by the time it was due: a start that is moved away closes check-in, and
 * it opens anew for the new start. A start that is moved, or postponed, while check-in stays open leaves the time alone.
 */
function openingAt(time: number, actions: readonly CouncilAction[], current: number): number {
  const moves = actions.filter(({ before, after }) => before && after);
  const last = moves.filter(({ at }) => at <= time).pop();
  return (last?.after ?? moves[0]?.before)?.checkinOpensAt ?? current;
}

/** A state from an earlier record, as it counts now: a check-in for a start that was moved away since is none any more. */
export function countsNow(meta: ServiceMeta, state: number, actions: readonly CouncilAction[]): number {
  if (meta.phase !== 'checkin' || state === 0) return 0;
  const since = Math.abs(state);
  const isThis = openingAt(since, actions, meta.checkinOpensAt) === meta.checkinOpensAt;
  return isThis || since >= (meta.checkin?.openedAt ?? Infinity) ? state : 0;
}

/** What is on record of the check-ins of this opening from before it was closed, or from before a player was removed. */
function earlierCheckins(meta: ServiceMeta, actions: readonly CouncilAction[]): Map<string, number> {
  const earlier = new Map<string, number>();
  for (const { playerId, enrolment, checkins, before } of actions) {
    if (playerId !== undefined && enrolment && isActive(enrolment)) {
      const state = checkinState(enrolment);
      if (state !== 0 && openingAt(Math.abs(state), actions, meta.checkinOpensAt) === meta.checkinOpensAt)
        earlier.set(playerId, state);
    }
    if (checkins && before?.checkinOpensAt === meta.checkinOpensAt)
      Object.entries(checkins).forEach(([id, state]) => earlier.set(id, state));
  }
  return earlier;
}

/**
 * After an undo that put sign-ups or check-ins back: what other decisions say about them applies. `restore`: whose
 * check-in from earlier in this opening comes back if they have none (and signed up before it, not anew).
 */
export function settleCheckins(
  meta: ServiceMeta,
  actions: readonly CouncilAction[],
  restore: (playerId: string) => boolean,
): ServiceMeta {
  if (meta.phase !== 'checkin') return meta;
  const earlier = earlierCheckins(meta, actions);
  let next = meta;
  for (const enrolment of Object.values(meta.enrolments)) {
    const { playerId, signedUpAt } = enrolment;
    if (!isActive(enrolment)) continue;
    const decided = (state: number): number => {
      const now = decidedState(state, playerId, actions);
      return now === state ? state : countsNow(meta, now, actions);
    };
    const had = restore(playerId) ? (earlier.get(playerId) ?? 0) : 0;
    const state = decided(checkinState(enrolment)) || (signedUpAt <= Math.abs(had) ? decided(had) : 0);
    next = setCheckin(next, playerId, state) ?? next;
  }
  return next;
}
