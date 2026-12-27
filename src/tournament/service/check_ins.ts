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
      ? [{ effect, stands: type === 'effect' && !undoneBy }]
      : [],
  );
  let index = about.length - 1;
  while (index >= 0 && about[index].effect.now !== state) index--;
  if (index < 0) return state;
  while (!about[index].stands) {
    if (index === 0 || about[index - 1].effect.now !== about[index].effect.was) return about[index].effect.was;
    index--;
  }
  return about[index].effect.now;
}

/** After an undo that put sign-ups or check-ins back: what other decisions say about them applies. */
export function settleCheckins(meta: ServiceMeta, actions: readonly CouncilAction[]): ServiceMeta {
  if (meta.phase !== 'checkin') return meta;
  const players = new Set(
    actions.flatMap(({ effect }) =>
      effect?.kind === 'checkedIn' || effect?.kind === 'checkedOut' ? [effect.playerId] : [],
    ),
  );
  let next = meta;
  for (const playerId of players) {
    const enrolment = enrolmentOf(next, playerId);
    if (!enrolment || !isActive(enrolment)) continue;
    next = setCheckin(next, playerId, decidedState(checkinState(enrolment), playerId, actions)) ?? next;
  }
  return next;
}
