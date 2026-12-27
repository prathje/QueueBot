/**
 * Decisions of the council about what the players decide themselves (premade teams). Each is an effect that is stored
 * with the decision, has an inverse, and can be applied to the tournament as it is at that moment. That is all Undo
 * needs, also the undo of an undo. Pure.
 */
import { inlineName } from '../format';
import type { ServiceMeta } from './meta';
import { dissolveTeam, membersOf, PremadeTeam, restoreTeam, teamById } from './teams';

export type CouncilEffect =
  /** `team` and `members` as they were, for the way back. */
  | { kind: 'teamDissolved'; team: PremadeTeam; members: string[] }
  | { kind: 'teamRestored'; team: PremadeTeam; members: string[] };

export function describeEffect(effect: CouncilEffect): string {
  switch (effect.kind) {
    case 'teamDissolved':
      return `dissolved the team **${inlineName(effect.team.name, 60)}**`;
    case 'teamRestored':
      return `brought the team **${inlineName(effect.team.name, 60)}** back`;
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
  }
}

/** Null: not possible (any more). */
export function applyEffect(effect: CouncilEffect, meta: ServiceMeta, rules: { teamSize: number }): ServiceMeta | null {
  switch (effect.kind) {
    case 'teamDissolved':
      return dissolveTeam(meta, effect.team.id);
    case 'teamRestored':
      return restoreTeam(meta, effect.team, effect.members, rules.teamSize);
  }
}

/** Whether it only makes sense before the start. */
export const isBeforeStartOnly = (_effect: CouncilEffect): boolean => true;
