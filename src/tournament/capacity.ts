import { PlayerId, TeamId } from './types';

/** One sign-up, in sign-up order: a premade team or a single player without a team. */
export type SignUp = { kind: 'team'; id: TeamId; players: PlayerId[] } | { kind: 'player'; id: PlayerId };

export interface CapacityInput {
  signUps: SignUp[];
  teamSize: number;
  minTeams: number;
  maxTeams?: number;
}

export interface CapacityResult {
  /** Premade teams that are in, in sign-up order. */
  admittedTeams: TeamId[];
  /** Free agents that are in (they are drafted into `draftedTeamCount` teams), in sign-up order. */
  admittedFreeAgents: PlayerId[];
  draftedTeamCount: number;
  /** Premade plus drafted teams. */
  teamCount: number;
  playerCount: number;
  /** Premade teams that did not get a slot, in sign-up order. */
  waitlistedTeams: TeamId[];
  /** Free agents that do not fill a complete team or did not get a slot, in sign-up order. Standby substitutes. */
  waitlistedPlayers: PlayerId[];
  /** Premade teams without exactly `teamSize` players. They are not admitted and do not take a slot. */
  incompleteTeams: TeamId[];
  /** Free agents missing for one more team; null when maxTeams is reached. */
  playersToNextTeam: number | null;
  canStart: boolean;
  /** Teams missing to reach minTeams (0 when it can start). */
  teamsToMinimum: number;
  /** Free agents that would have to sign up to reach minTeams (0 when it can start). */
  playersToMinimum: number;
}

/**
 * Who is in for the given sign-ups.
 *
 * Everybody who can be part of a complete team is admitted: both formats handle any number of teams from
 * minTeams upwards. Slots are handed out in sign-up order: a premade team takes one when it signs up, free
 * agents take one as soon as `teamSize` of them have come together. Once maxTeams slots are taken, everything
 * after that is waitlisted.
 */
export function computeCapacity(input: CapacityInput): CapacityResult {
  const { signUps, teamSize, minTeams } = input;
  const maxTeams = input.maxTeams ?? Number.POSITIVE_INFINITY;

  const admittedTeams: TeamId[] = [];
  const admittedFreeAgents: PlayerId[] = [];
  const waitlistedTeams: TeamId[] = [];
  const incompleteTeams: TeamId[] = [];
  let pending: PlayerId[] = [];
  const waitlistedPlayers: PlayerId[] = [];
  let teamCount = 0;
  let draftedTeamCount = 0;

  for (const signUp of signUps) {
    if (signUp.kind === 'team') {
      if (signUp.players.length !== teamSize) incompleteTeams.push(signUp.id);
      else if (teamCount < maxTeams) {
        admittedTeams.push(signUp.id);
        teamCount++;
      } else waitlistedTeams.push(signUp.id);
      continue;
    }
    if (teamCount >= maxTeams) {
      waitlistedPlayers.push(signUp.id);
      continue;
    }
    pending.push(signUp.id);
    if (pending.length === teamSize) {
      admittedFreeAgents.push(...pending);
      pending = [];
      teamCount++;
      draftedTeamCount++;
    }
  }
  // Free agents that were still waiting for a team to fill up come before those that signed up after the cap
  // was reached only if they signed up earlier; restore the sign-up order.
  const order = new Map(signUps.map((signUp, index) => [signUp.id, index]));
  const waiting = [...pending, ...waitlistedPlayers].sort((a, b) => order.get(a)! - order.get(b)!);

  const slotsLeft = teamCount < maxTeams;
  const teamsToMinimum = Math.max(0, minTeams - teamCount);
  return {
    admittedTeams,
    admittedFreeAgents,
    draftedTeamCount,
    teamCount,
    playerCount: teamCount * teamSize,
    waitlistedTeams,
    waitlistedPlayers: waiting,
    incompleteTeams,
    playersToNextTeam: slotsLeft ? teamSize - pending.length : null,
    canStart: teamCount >= minTeams,
    teamsToMinimum,
    playersToMinimum: Math.max(0, teamsToMinimum * teamSize - pending.length),
  };
}
