import { evaluateVotes, MatchVotes, VoteChoice } from '../src/services/match_votes';

/** Builds the vote lists from counts; the voters are distinct players. */
function votes(team1: number, team2: number, cancel: number): MatchVotes {
  let next = 1;
  const voters = (count: number) => Array.from({ length: count }, () => `p${next++}`);
  return { team1: voters(team1), team2: voters(team2), cancel: voters(cancel) };
}

describe('evaluateVotes', () => {
  // [players, team1 votes, team2 votes, cancel votes, expected]
  const cases: Array<[number, number, number, number, VoteChoice | null]> = [
    // 2 players: both have to agree.
    [2, 0, 0, 0, null],
    [2, 1, 0, 0, null],
    [2, 0, 1, 0, null],
    [2, 0, 0, 1, null],
    [2, 1, 1, 0, null],
    [2, 1, 0, 1, null],
    [2, 0, 1, 1, null],
    [2, 2, 0, 0, 'team1'],
    [2, 0, 2, 0, 'team2'],
    [2, 0, 0, 2, 'cancel'],

    // 4 players: 3 are needed, 2 (exactly half) decide nothing.
    [4, 0, 0, 0, null],
    [4, 2, 0, 0, null],
    [4, 0, 2, 0, null],
    [4, 0, 0, 2, null],
    [4, 2, 2, 0, null],
    [4, 2, 0, 2, null],
    [4, 0, 2, 2, null],
    [4, 2, 1, 1, null],
    [4, 3, 0, 0, 'team1'],
    [4, 3, 1, 0, 'team1'],
    [4, 3, 0, 1, 'team1'],
    [4, 4, 0, 0, 'team1'],
    [4, 0, 3, 0, 'team2'],
    [4, 1, 3, 0, 'team2'],
    [4, 0, 4, 0, 'team2'],
    [4, 0, 0, 3, 'cancel'],
    [4, 1, 0, 3, 'cancel'],
    [4, 0, 0, 4, 'cancel'],

    // 6 players: 4 are needed, 3 (exactly half) decide nothing.
    [6, 3, 0, 0, null],
    [6, 0, 3, 0, null],
    [6, 0, 0, 3, null],
    [6, 3, 3, 0, null],
    [6, 3, 0, 3, null],
    [6, 0, 3, 3, null],
    [6, 2, 2, 2, null],
    [6, 3, 2, 1, null],
    [6, 4, 0, 0, 'team1'],
    [6, 4, 2, 0, 'team1'],
    [6, 4, 1, 1, 'team1'],
    [6, 0, 4, 0, 'team2'],
    [6, 2, 4, 0, 'team2'],
    [6, 0, 0, 4, 'cancel'],
    [6, 1, 1, 4, 'cancel'],
    [6, 6, 0, 0, 'team1'],
  ];

  it.each(cases)('%i players, %i:%i and %i cancel votes -> %s', (playerCount, team1, team2, cancel, expected) => {
    expect(evaluateVotes(votes(team1, team2, cancel), playerCount)).toBe(expected);
  });

  it('measures against all players of the match, not against the votes cast', () => {
    // 2 of the 2 votes cast, but only 2 of 6 players.
    expect(evaluateVotes(votes(2, 0, 0), 6)).toBeNull();
  });

  it('needs more than half for an odd number of players as well', () => {
    expect(evaluateVotes(votes(1, 0, 0), 3)).toBeNull();
    expect(evaluateVotes(votes(2, 1, 0), 3)).toBe('team1');
    expect(evaluateVotes(votes(1, 0, 0), 1)).toBe('team1');
  });

  // Cannot happen with one vote per player; pins the documented order cancel, team1, team2.
  it('checks cancel before team1 before team2 if several lists have a majority', () => {
    expect(evaluateVotes(votes(3, 3, 3), 4)).toBe('cancel');
    expect(evaluateVotes(votes(3, 3, 0), 4)).toBe('team1');
  });

  it('does not change the votes', () => {
    const cast = votes(3, 0, 1);
    const copy = JSON.parse(JSON.stringify(cast));

    evaluateVotes(cast, 4);

    expect(cast).toEqual(copy);
  });
});
