/** Pure vote evaluation for a match: no Discord, no database. */

export type VoteChoice = 'team1' | 'team2' | 'cancel';

/** The ids of the players who currently vote for each choice. A player is in at most one list. */
export interface MatchVotes {
  team1: string[];
  team2: string[];
  cancel: string[];
}

/**
 * Decides what the votes cast so far mean for a match of `playerCount` players.
 *
 * A choice wins once STRICTLY MORE THAN HALF OF ALL PLAYERS of the match voted for it (not half of the votes cast):
 * 2 of 2, 3 of 4, 4 of 6. Exactly half decides nothing, so ties decide nothing. The choices are checked in the
 * order cancel, team1, team2; as a player has one vote, at most one choice can have a majority anyway.
 *
 * Returns null while nothing is decided.
 */
export function evaluateVotes(votes: MatchVotes, playerCount: number): VoteChoice | null {
  const majority = playerCount / 2.0; // we need more than half

  if (votes.cancel.length > majority) return 'cancel';
  if (votes.team1.length > majority) return 'team1';
  if (votes.team2.length > majority) return 'team2';
  return null;
}
