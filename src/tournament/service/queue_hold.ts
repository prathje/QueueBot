/**
 * Who a tournament keeps out of the queues: whoever still has something to play (queueBlockedOf), unless the council
 * decided otherwise about a player. Its newest decision about them that stands counts, whatever happens in the
 * tournament meanwhile; without one the rule decides. Only while the tournament is played. Pure.
 *
 * Released by hand means free between their matches: once one is due they are kept out until it is played or
 * forfeited, so that nobody holds a round up with one queue match after the other.
 */
import { getPhase, playersDue } from '../queries';
import type { TournamentState } from '../types';
import type { CouncilAction, ServiceMeta } from './meta';
import { queueBlockedOf } from './running';

/** Kept out, or let in, by hand. */
export type QueueHold = 'locked' | 'released';

/** What the council decided about this player's queues, by the decisions given (oldest first); null: nothing stands. */
export function holdOf(actions: readonly CouncilAction[], playerId: string): QueueHold | null {
  let hold: QueueHold | null = null;
  for (const { type, effect, undoneBy } of actions) {
    if (type !== 'effect' || undoneBy) continue;
    if (effect?.kind !== 'queueLocked' && effect?.kind !== 'queueReleased') continue;
    if (effect.playerId === playerId) hold = effect.kind === 'queueLocked' ? 'locked' : 'released';
  }
  return hold;
}

/** Every player about whom a decision stands. */
export function holdsOf(meta: Pick<ServiceMeta, 'council'>): Map<string, QueueHold> {
  const holds = new Map<string, QueueHold>();
  const actions = meta.council?.actions ?? [];
  for (const { effect } of actions) {
    if (effect?.kind !== 'queueLocked' && effect?.kind !== 'queueReleased') continue;
    const hold = holdOf(actions, effect.playerId);
    if (hold) holds.set(effect.playerId, hold);
  }
  return holds;
}

/** So long before their match is due: a tick, so that no queue match begins in the last moment. */
export const HOLD_LEAD_MS = 35 * 1000;

export interface KeptOut {
  players: string[];
  /** Those of them who are only kept out because the council said so. */
  byCouncil: string[];
}

export function keptOutOf(state: TournamentState, meta: Pick<ServiceMeta, 'council'>, now: number): KeptOut {
  const phase = getPhase(state);
  if (phase === 'completed' || phase === 'cancelled') return { players: [], byCouncil: [] };
  const holds = holdsOf(meta);
  const due = playersDue(state, now + HOLD_LEAD_MS);
  const byRule = queueBlockedOf(state).filter((playerId) => holds.get(playerId) !== 'released' || due.has(playerId));
  const byCouncil = [...holds].flatMap(([playerId, hold]) =>
    hold === 'locked' && !byRule.includes(playerId) ? [playerId] : [],
  );
  return { players: [...byRule, ...byCouncil], byCouncil };
}
