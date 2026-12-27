/**
 * Decisions of the council about what the players decide themselves (premade teams, maps, the election). Each is an effect that is stored
 * with the decision, has an inverse, and can be applied to the tournament as it is at that moment. That is all Undo
 * needs, also the undo of an undo. Pure.
 */
import { inlineName } from '../format';
import { CheckinEffect, checkinEffect, setCheckin } from './check_ins';
import { setBarred, setClosed } from './election';
import { setMapRemoved } from './map_vote';
import { graceMinutesOf, ServiceMeta } from './meta';
import { withGrace } from './start_times';
import { describeSize, SizeEffect } from './team_size';
import { mention } from '../../utils/test_players';
import { plural } from '../../utils/text';
import { dissolveTeam, membersOf, PremadeTeam, restoreTeam, teamById } from './teams';

export type CouncilEffect =
  /** `team` and `members` as they were, for the way back. */
  | { kind: 'teamDissolved'; team: PremadeTeam; members: string[] }
  | { kind: 'teamRestored'; team: PremadeTeam; members: string[] }
  | { kind: 'mapRemoved' | 'mapRestored'; map: string }
  | { kind: 'electionClosed' | 'electionReopened' }
  | { kind: 'candidateOut' | 'candidateBack'; playerId: string }
  /** Out of the queues, or free to join them, whatever the tournament would say. Works by standing, see queue_hold.ts. */
  | { kind: 'queueLocked' | 'queueReleased'; playerId: string }
  /** How long after the start check-in closes. */
  | { kind: 'graceSet'; from: number; to: number }
  /** See check_ins.ts. */
  | CheckinEffect
  /** See team_size.ts. */
  | SizeEffect;

export function describeEffect(effect: CouncilEffect): string {
  switch (effect.kind) {
    case 'teamDissolved':
      return `dissolved the team **${inlineName(effect.team.name, 60)}**`;
    case 'teamRestored':
      return `brought the team **${inlineName(effect.team.name, 60)}** back`;
    case 'mapRemoved':
      return `took the map **${inlineName(effect.map, 60)}** out of the vote`;
    case 'mapRestored':
      return `put the map **${inlineName(effect.map, 60)}** back into the vote`;
    case 'electionClosed':
      return 'closed the council election early';
    case 'electionReopened':
      return 'opened the council election again';
    case 'candidateOut':
      return `took ${mention(effect.playerId)} out of the council election`;
    case 'candidateBack':
      return `let ${mention(effect.playerId)} back into the council election`;
    case 'queueLocked':
      return `locked ${mention(effect.playerId)} out of the queues until the tournament is over`;
    case 'queueReleased':
      return `released ${mention(effect.playerId)} for the queues`;
    case 'graceSet':
      return `set the time to check in after the start to **${plural(effect.to, 'minute')}** (it was ${effect.from})`;
    case 'checkedIn':
      return `checked ${mention(effect.playerId)} in`;
    case 'checkedOut':
      return `took the check-in of ${mention(effect.playerId)} back`;
    case 'sizeSet':
      return describeSize(effect);
  }
}

/** The effect that takes this one back, for the tournament as it is now. */
export function inverseOf(effect: CouncilEffect, meta: ServiceMeta): CouncilEffect {
  switch (effect.kind) {
    case 'teamDissolved':
      return { ...effect, kind: 'teamRestored' };
    case 'teamRestored': {
      // Who joined in the meantime is remembered, too.
      const team = teamById(meta, effect.team.id);
      const members = membersOf(meta, effect.team.id).map((member) => member.playerId);
      return { kind: 'teamDissolved', team: team ?? effect.team, members };
    }
    case 'mapRemoved':
      return { ...effect, kind: 'mapRestored' };
    case 'mapRestored':
      return { ...effect, kind: 'mapRemoved' };
    case 'electionClosed':
      return { kind: 'electionReopened' };
    case 'electionReopened':
      return { kind: 'electionClosed' };
    case 'candidateOut':
      return { ...effect, kind: 'candidateBack' };
    case 'candidateBack':
      return { ...effect, kind: 'candidateOut' };
    case 'queueLocked':
      return { ...effect, kind: 'queueReleased' };
    case 'queueReleased':
      return { ...effect, kind: 'queueLocked' };
    case 'graceSet':
      return { kind: 'graceSet', from: graceMinutesOf(meta), to: effect.from };
    case 'checkedIn':
    case 'checkedOut':
      return checkinEffect(effect.playerId, effect.now, effect.was);
    case 'sizeSet':
      return { ...effect, from: { ...effect.from, ...effect.to }, to: effect.from };
  }
}

/** Null: not possible (any more). */
export function applyEffect(
  effect: CouncilEffect,
  meta: ServiceMeta,
  rules: { teamSize: number },
  now: number,
): ServiceMeta | null {
  switch (effect.kind) {
    case 'teamDissolved':
      return dissolveTeam(meta, effect.team.id);
    case 'teamRestored':
      return restoreTeam(meta, effect.team, effect.members, rules.teamSize);
    case 'mapRemoved':
    case 'mapRestored':
      return setMapRemoved(meta, effect.map, effect.kind === 'mapRemoved');
    case 'electionClosed':
    case 'electionReopened':
      return setClosed(meta, effect.kind === 'electionClosed');
    case 'candidateOut':
    case 'candidateBack':
      return setBarred(meta, effect.playerId, effect.kind === 'candidateOut');
    case 'queueLocked':
    case 'queueReleased':
      // The record of the decision is all there is to it.
      return meta.phase === 'running' ? meta : null;
    case 'graceSet':
      return effect.to === graceMinutesOf(meta) ? null : withGrace(meta, effect.to, now);
    case 'checkedIn':
    case 'checkedOut':
      return setCheckin(meta, effect.playerId, effect.now);
    case 'sizeSet':
      // Needs more than the effect, see convertTo and sizeTakenBack.
      return null;
  }
}

/**
 * Who is in the election still matters when the votes are counted, for as long as its seats last (see seat_record.ts).
 * Everything else is settled at the start.
 */
export const isBeforeStartOnly = (effect: CouncilEffect): boolean =>
  effect.kind !== 'candidateOut' && effect.kind !== 'candidateBack';
