/**
 * Every part of the bot (a queue, a match, a leaderboard, the tournaments) listens for its own buttons. Whoever takes an
 * interaction on says so here, in the same tick in which it arrives; the one listener that is there for the whole life
 * of the process (see QueueBot) answers what nobody has taken, so that no click is met with silence.
 */
const claimed = new WeakSet<object>();

export const claimInteraction = (interaction: object): void => {
  claimed.add(interaction);
};

export const isClaimed = (interaction: object): boolean => claimed.has(interaction);
