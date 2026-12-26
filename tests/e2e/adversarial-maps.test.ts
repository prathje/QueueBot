/**
 * Red team, map selection: players trying to get a map banned or picked that the rules would not give them, to
 * decide the map for the other team, to stall the phase, or to break the match through it. See adversarial.test.ts
 * for the conventions: a plain `it` pins a defence that holds, an `it.failing` an attack that currently succeeds.
 *
 * The buttons of the phase are `map_pick_<match id>_<position of the map in the pool>`; `forge` sends such an id as a
 * raw button interaction, whether or not a message shows that button.
 */
import { EmulatedMessage, EmulatedTextChannel, InteractionResult, ScriptedPlayer, World } from '../emulator';
import {
  BAN_POOL,
  CLOSE_DELAY_MS,
  MESSAGE_UPDATE_MS,
  RunningMatch,
  TURN_TIMEOUT_MS,
  VOTE_POOL,
  VOTE_TIMEOUT_MS,
  VOTE_WINDOW_MS,
  banMap,
  banUntilDecided,
  bannedMaps,
  buttonLabels,
  findMatch,
  isBlocked,
  mapButtonId,
  mapSelectionGamemodes,
  readyUp,
  staleClick,
  startMapSelection,
  vote,
  voteMap,
} from './helpers';

const FOUR = ['alice', 'bob', 'carol', 'dave'];
const TWO = ['alice', 'bob'];

let world: World;
let duel: EmulatedTextChannel; // the 1v1 queue: map vote
let queue: EmulatedTextChannel; // the 2v2 queue: map bans, Red first

/** A crafted button interaction, by default carried by the queue message (which every member can see). */
function forge(player: ScriptedPlayer, customId: string, on: EmulatedMessage = queue.history[0]) {
  return staleClick(world, player, on, customId);
}

function expectNoErrors(...replies: InteractionResult[]): void {
  for (const reply of replies) expect(reply.errors).toEqual([]);
  expect(world.logs.error).toEqual([]);
}

/** The bans as [map, team, by, auto]. */
function bans(match: RunningMatch): Array<[string, number, string | null, boolean]> {
  return match.doc().mapSelection.bans.map((ban: any) => [ban.map, ban.team, ban.by, ban.auto]);
}

function posts(match: RunningMatch): string[] {
  return match.channel.history.slice(1).map((message) => message.content);
}

beforeEach(async () => {
  world = await World.start({ gamemodes: mapSelectionGamemodes() });
  duel = world.channel('duel-1v1');
  queue = world.channel('duel-2v2');
});

afterEach(() => world.dispose());

describe('map bans: banning when it is not your turn', () => {
  let match: RunningMatch;

  beforeEach(async () => {
    match = await startMapSelection(world, 'duel-2v2', FOUR);
  });

  it('the team that does not have the turn cannot ban, with the shown buttons or with forged ones', async () => {
    const [blue1, blue2] = match.blue;

    const replies = [
      await banMap(match, blue1, 'ctf_one'),
      await banMap(match, blue2, 'ctf_two'),
      await forge(blue1, mapButtonId(match, 'ctf_three')),
    ];

    expect(replies.map((reply) => reply.content)).toEqual(Array(3).fill("It is Red's turn to ban a map!"));
    expect(replies.every((reply) => reply.ephemeral)).toBe(true);
    expect(bans(match)).toEqual([]);
    expectNoErrors(...replies);
  });

  it('a team cannot ban twice in a row to take the turn of the other team', async () => {
    const [red1, red2] = match.red;
    await banMap(match, red1, 'ctf_one');

    const replies = [
      await banMap(match, red1, 'ctf_two'),
      await banMap(match, red2, 'ctf_three'),
      await forge(red2, mapButtonId(match, 'ctf_four')),
    ];

    expect(replies.map((reply) => reply.content)).toEqual(Array(3).fill("It is Blue's turn to ban a map!"));
    expect(bans(match)).toEqual([['ctf_one', 1, red1.id, false]]);
  });

  it('a ban always counts for the team of whoever clicked: nobody can ban "for" the other team', async () => {
    const [red1] = match.red;
    const [blue1] = match.blue;
    await banMap(match, red1, 'ctf_one');
    await banMap(match, blue1, 'ctf_two');
    await banMap(match, red1, 'ctf_three');

    // It is Blue's last ban. Red would like to make it.
    const attempts = [await banMap(match, red1, 'ctf_four'), await banMap(match, match.red[1], 'ctf_five')];

    expect(attempts.map((reply) => reply.content)).toEqual(Array(2).fill("It is Blue's turn to ban a map!"));
    expect(match.doc()).toMatchObject({ state: 'map_selection', map: null });
    expect(bans(match).map(([, team]) => team)).toEqual([1, 2, 1]);
  });

  it('two team-mates banning different maps in the same tick: exactly one ban, the turn passes once', async () => {
    const [red1, red2] = match.red;

    const replies = await Promise.all([banMap(match, red1, 'ctf_one'), banMap(match, red2, 'ctf_two')]);

    expect(replies.map((reply) => reply.content).sort()).toEqual([
      "It is Blue's turn to ban a map!",
      'You banned **ctf_one** for Red.',
    ]);
    expect(bans(match)).toEqual([['ctf_one', 1, red1.id, false]]);
    // The turn passed once: Blue bans next, then Red again.
    expect((await banMap(match, match.blue[0], 'ctf_two')).content).toBe('You banned **ctf_two** for Blue.');
    expect((await banMap(match, red2, 'ctf_three')).content).toBe('You banned **ctf_three** for Red.');
    expectNoErrors(...replies);
  });

  it('a storm of clicks from both teams in one tick bans one map per turn, in turn order', async () => {
    const everyone = match.players.flatMap((player) =>
      BAN_POOL.map((map) => forge(player, mapButtonId(match, map), match.channel.history[0])),
    );

    const replies = await Promise.all(everyone);
    await world.advance(MESSAGE_UPDATE_MS);

    // 20 clicks, Red's first: Red bans, then every later click is judged against the state it finds.
    const teams = bans(match).map(([, team]) => team);
    expect(teams).toEqual(teams.map((_, i) => (i % 2 === 0 ? 1 : 2)));
    expect(new Set(bannedMaps(match)).size).toBe(bannedMaps(match).length);
    expect(bannedMaps(match).length).toBeLessThanOrEqual(4);
    if (match.doc().state === 'in_progress') {
      expect(BAN_POOL.filter((map) => !bannedMaps(match).includes(map))).toEqual([match.doc().map]);
    }
    expect(replies.every((reply) => reply.acknowledged && !reply.thinking)).toBe(true);
    expectNoErrors(...replies);
  });

  it('a double click bans once and does not burn the next turn of the team', async () => {
    const [red1] = match.red;

    const replies = await Promise.all([
      banMap(match, red1, 'ctf_one'),
      banMap(match, red1, 'ctf_one'),
      banMap(match, red1, 'ctf_one'),
    ]);

    expect(replies.map((reply) => reply.content).sort()).toEqual([
      "It is Blue's turn to ban a map!",
      "It is Blue's turn to ban a map!",
      'You banned **ctf_one** for Red.',
    ]);
    expect(bans(match)).toEqual([['ctf_one', 1, red1.id, false]]);
  });
});

describe('map bans: forged and stale buttons', () => {
  let match: RunningMatch;

  beforeEach(async () => {
    match = await startMapSelection(world, 'duel-2v2', FOUR);
  });

  it('someone who is not in the match cannot ban, whatever they forge', async () => {
    const eve = world.player('eve');

    const replies = [];
    for (const map of BAN_POOL) replies.push(await forge(eve, mapButtonId(match, map)));
    replies.push(await forge(world.admin(), mapButtonId(match, 'ctf_one')));

    expect(replies.map((reply) => reply.content)).toEqual(Array(6).fill('You are not in this match!'));
    expect(replies.every((reply) => reply.ephemeral)).toBe(true);
    expect(bans(match)).toEqual([]);
    expect(match.doc().state).toBe('map_selection');
    expectNoErrors(...replies);
  });

  it('a map that is already banned cannot be banned again through a stale button', async () => {
    const before = match.channel.history[0];
    const staleId = mapButtonId(match, 'ctf_one');
    await banMap(match, match.red[0], 'ctf_one');
    await world.advance(MESSAGE_UPDATE_MS);
    expect(buttonLabels(match)).not.toContain('Ban ctf_one');

    const reply = await forge(match.blue[0], staleId, before);

    expect(reply.content).toBe('**ctf_one** is already banned!');
    expect(bans(match)).toEqual([['ctf_one', 1, match.red[0].id, false]]);
    // The stale click did not cost Blue its turn.
    expect((await banMap(match, match.blue[0], 'ctf_two')).content).toBe('You banned **ctf_two** for Blue.');
  });

  it('a wasted turn cannot be forced on the other team by "banning" a banned map for them', async () => {
    await banMap(match, match.red[0], 'ctf_one');

    // Red replays its own ban while it is Blue's turn.
    const reply = await forge(match.red[1], mapButtonId(match, 'ctf_one'));

    expect(reply.content).toBe("It is Blue's turn to ban a map!");
    expect(bans(match)).toHaveLength(1);
  });

  it('positions outside the pool and malformed ids ban nothing', async () => {
    const [red1] = match.red;
    const on = match.channel.history[0];

    const outside = [
      await forge(red1, `map_pick_${match.id}_5`, on),
      await forge(red1, `map_pick_${match.id}_19`, on),
      await forge(red1, `map_pick_${match.id}_99`, on),
    ];
    const malformed = [
      await forge(red1, `map_pick_${match.id}_`, on),
      await forge(red1, `map_pick_${match.id}_-1`, on),
      await forge(red1, `map_pick_${match.id}_0x1`, on),
      await forge(red1, `map_pick_${match.id}_1e1`, on),
      await forge(red1, `map_pick_${match.id}_ctf_one`, on),
      await forge(red1, `map_pick_${match.id}_100`, on),
      await forge(red1, `map_pick_${match.id}_0_1`, on),
      await forge(red1, `map_pick_${match.id}_ 0`, on),
      await forge(red1, `map_pick_${match.id}`, on),
      await forge(red1, `map_pick__0`, on),
      await forge(red1, `map_pick_${match.id.slice(0, 8)}_0`, on),
      await forge(red1, `map_ban_${match.id}_0`, on),
    ];

    expect(outside.map((reply) => reply.content)).toEqual(Array(3).fill('That map is not in the pool of this match!'));
    expect(malformed.some((reply) => reply.acknowledged)).toBe(false);
    expect(bans(match)).toEqual([]);
    expectNoErrors(...outside, ...malformed);
  });

  it('the last map cannot be banned: the selection ends when one map is left', async () => {
    const map = await banUntilDecided(world, match);

    const replies = [];
    for (const player of match.players) {
      replies.push(await forge(player, mapButtonId(match, map), match.channel.history[0]));
    }

    expect(replies.map((reply) => reply.content)).toEqual(Array(4).fill('The map selection of this match is over!'));
    expect(match.doc()).toMatchObject({ state: 'in_progress', map });
    expect(bannedMaps(match)).toHaveLength(4);
    expect(bannedMaps(match)).not.toContain(map);
  });

  it('map buttons clicked after the phase ended change neither the map nor the bans', async () => {
    const stale = match.channel.history[0].buttons.filter((button) => button.customId.startsWith('map_pick_'));
    const map = await banUntilDecided(world, match);
    const before = JSON.stringify(match.doc().mapSelection);

    const replies = [];
    for (const player of match.players) {
      for (const button of stale) replies.push(await forge(player, button.customId, match.channel.history[0]));
    }
    await world.advance(10 * TURN_TIMEOUT_MS);

    expect(new Set(replies.map((reply) => reply.content))).toEqual(
      new Set(['The map selection of this match is over!']),
    );
    expect(match.doc()).toMatchObject({ state: 'in_progress', map });
    expect(JSON.stringify(match.doc().mapSelection)).toBe(before);
    expect(posts(match).filter((content) => content.includes('Match started'))).toHaveLength(1);
    expectNoErrors(...replies);
  });

  it('map buttons of a finished match are dead: they answer nobody and touch no later match', async () => {
    await banUntilDecided(world, match);
    await vote(match, match.players.slice(0, 3), 'Red Wins');
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
    const next = await startMapSelection(world, 'duel-2v2', FOUR);

    const replies = [];
    for (const player of next.players) {
      for (const map of BAN_POOL) {
        replies.push(await forge(player, mapButtonId(match, map), next.channel.history[0]));
      }
    }

    expect(replies.some((reply) => reply.acknowledged)).toBe(false);
    expect(bans(next)).toEqual([]);
    expect(match.doc()).toMatchObject({ state: 'closed', outcome: 'completed' });
    expect(world.results()).toHaveLength(1);
    expectNoErrors(...replies);
  });

  it('a player of one match cannot ban in another match that is selecting its map', async () => {
    const theirs = await startMapSelection(world, 'duel-2v2', ['erin', 'frank', 'grace', 'heidi']);

    const replies = [];
    for (const player of match.players) {
      replies.push(await forge(player, mapButtonId(theirs, 'ctf_one'), match.channel.history[0]));
    }

    expect(replies.map((reply) => reply.content)).toEqual(Array(4).fill('You are not in this match!'));
    expect(bans(theirs)).toEqual([]);
    expect(bans(match)).toEqual([]);
  });

  it('a map cannot be banned before everyone is ready', async () => {
    const waiting = await findMatch(world, 'duel-2v2', ['erin', 'frank', 'grace', 'heidi']);
    for (const player of waiting.players.slice(0, 3)) await player.clickIn(waiting.channel, 'Ready Up!');

    const replies = [];
    for (const player of waiting.players) {
      replies.push(await forge(player, `map_pick_${waiting.id}_0`, waiting.channel.history[0]));
    }

    expect(replies.map((reply) => reply.content)).toEqual(Array(4).fill('The map is selected once everyone is ready!'));
    expect(waiting.doc()).toMatchObject({ state: 'ready_up', map: null });
    expect(waiting.doc().mapSelection.bans).toEqual([]);
  });
});

describe('map bans: the rest of the match during the phase', () => {
  let match: RunningMatch;

  beforeEach(async () => {
    match = await startMapSelection(world, 'duel-2v2', FOUR);
  });

  it('the result cannot be voted before the map is decided, however many players forge the vote', async () => {
    const replies = [];
    for (const player of match.players) {
      replies.push(await forge(player, `vote_team1_${match.id}`, match.channel.history[0]));
      replies.push(await forge(player, `vote_cancel_${match.id}`, match.channel.history[0]));
    }

    expect(replies.map((reply) => reply.content)).toEqual(
      Array(8).fill('The match has not started yet: the map is still being decided!'),
    );
    expect(match.doc()).toMatchObject({ state: 'map_selection', votes: { team1: [], team2: [], cancel: [] } });
    expect(world.results()).toEqual([]);

    // Nothing was banked: once the match has started, the votes start from zero.
    await banUntilDecided(world, match);
    expect(match.doc().votes).toMatchObject({ team1: [], team2: [], cancel: [] });
  });

  it('a late ready click does not send the match back to the ready-up or restart the selection', async () => {
    await banMap(match, match.red[0], 'ctf_one');

    const replies = [];
    for (const player of match.players) {
      replies.push(await forge(player, `ready_${match.id}`, match.channel.history[0]));
    }

    expect(replies.map((reply) => reply.content)).toEqual(
      Array(4).fill('Ready-up is no longer available for this match!'),
    );
    expect(match.doc()).toMatchObject({ state: 'map_selection' });
    expect(match.doc().readyPlayers).toHaveLength(4);
    expect(bans(match)).toHaveLength(1);
  });

  it('auto-join cannot be registered during the phase', async () => {
    const reply = await forge(match.red[0], `autojoin_queue_${match.id}`, match.channel.history[0]);

    expect(reply.content).toBe('Auto-join is only available once the match has ended.');
  });

  it('refreshing the match message does not restart the clock of the turn', async () => {
    const deadline = /<t:(\d+):R>/;
    const before = match.channel.history[0].embed?.fields[2].value.match(deadline)?.[1];
    await world.advance(10_000);

    for (let i = 0; i < 5; i++) await match.blue[0].clickIn(match.channel, 'Refresh');
    await world.advance(MESSAGE_UPDATE_MS);

    expect(match.channel.history[0].embed?.fields[2].value.match(deadline)?.[1]).toBe(before);
    await world.advance(TURN_TIMEOUT_MS - 10_000 - 2 * MESSAGE_UPDATE_MS);
    expect(bans(match)).toHaveLength(1);
    expect(bans(match)[0]).toEqual([expect.any(String), 1, null, true]);
  });
});

describe('map bans: stalling', () => {
  it('a team that never bans holds the match up for its own turns only; the match starts within pool x timeout', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const readyAt = Date.now();
    await readyUp(world, match);

    // Blue bans at once whenever it is its turn; Red never does.
    for (let turn = 0; match.doc().state === 'map_selection' && turn < 10; turn++) {
      if (match.doc().mapSelection.bans.length % 2 === 1) {
        const left = BAN_POOL.filter((map) => !bannedMaps(match).includes(map));
        await banMap(match, match.blue[0], left[0]);
      } else {
        await world.advance(TURN_TIMEOUT_MS);
      }
    }

    expect(match.doc().state).toBe('in_progress');
    expect(bans(match).map(([, team, , auto]) => [team, auto])).toEqual([
      [1, true],
      [2, false],
      [1, true],
      [2, false],
    ]);
    // Two turns of Red, 30 seconds each (plus the second it took to see everyone ready).
    expect(new Date(match.doc().startedAt).getTime() - readyAt).toBeLessThanOrEqual(2 * TURN_TIMEOUT_MS + 1000);
    expect(new Date(match.doc().startedAt).getTime() - readyAt).toBeLessThan(BAN_POOL.length * TURN_TIMEOUT_MS);
    expect(world.logs.error).toEqual([]);
  });

  it('everybody stalling every turn: the phase ends after (pool - 1) timeouts and the match starts', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const readyAt = Date.now();
    await readyUp(world, match);

    await world.advance(BAN_POOL.length * TURN_TIMEOUT_MS);

    expect(match.doc().state).toBe('in_progress');
    expect(new Date(match.doc().startedAt).getTime() - readyAt).toBe((BAN_POOL.length - 1) * TURN_TIMEOUT_MS);
    expect(BAN_POOL).toContain(match.doc().map);
    expect(posts(match).filter((content) => content.includes('Match started'))).toHaveLength(1);
  });

  it('clicking wrong buttons all the time does not extend a turn', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    const readyAt = Date.now();
    await readyUp(world, match);
    const [blue1] = match.blue;

    // Blue (not its turn) and an outsider hammer the buttons for the whole of Red's turn.
    for (let second = 1; second < 30; second++) {
      await forge(blue1, mapButtonId(match, 'ctf_one'), match.channel.history[0]);
      await forge(world.player('eve'), mapButtonId(match, 'ctf_two'));
      await forge(blue1, `refresh_match_${match.id}`, match.channel.history[0]);
      await world.advance(1000);
    }

    const [first] = match.doc().mapSelection.bans;
    expect(first).toMatchObject({ team: 1, auto: true, at: new Date(readyAt + TURN_TIMEOUT_MS) });
    expect(match.doc().mapSelection.bans).toHaveLength(1);
  });

  it('a ban in the last millisecond of a turn counts, and the next turn gets its full time', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    await readyUp(world, match);
    await world.advance(TURN_TIMEOUT_MS - MESSAGE_UPDATE_MS - 1);

    const reply = await banMap(match, match.red[0], 'ctf_one');
    await world.advance(1);
    expect(reply.content).toBe('You banned **ctf_one** for Red.');
    expect(bans(match)).toEqual([['ctf_one', 1, match.red[0].id, false]]);

    await world.advance(TURN_TIMEOUT_MS - 2);
    expect(bans(match)).toHaveLength(1);
    await world.advance(1);
    expect(bans(match).map(([, team, , auto]) => [team, auto])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  it('a ban that arrives just after the turn ran out is too late: the timeout banned, the turn has passed', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    await readyUp(world, match);
    const stale = match.channel.history[0];
    await world.advance(TURN_TIMEOUT_MS - MESSAGE_UPDATE_MS);
    const [auto] = bannedMaps(match);
    const other = BAN_POOL.find((map) => map !== auto)!;

    const reply = await forge(match.red[0], mapButtonId(match, other), stale);

    expect(reply.content).toBe("It is Blue's turn to ban a map!");
    expect(bans(match)).toEqual([[auto, 1, null, true]]);
  });

  it('a ban whose answer is slow while later turns time out does not start or announce the match twice', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    await readyUp(world, match);
    const gate = world.discord.pause('interaction.editReply');

    // Red's ban is applied, but its confirmation hangs - for longer than the rest of the selection takes.
    const click = match.red[0].tryClickIn(match.channel, 'Ban ctf_one');
    await gate.reached;
    await world.advance(3 * TURN_TIMEOUT_MS);
    expect(match.doc().state).toBe('in_progress');
    gate.release();
    const reply = await click;
    await world.advance(MESSAGE_UPDATE_MS);

    expect(reply.content).toBe('You banned **ctf_one** for Red.');
    expect(posts(match).filter((content) => content.startsWith('🗺️ **The map is'))).toHaveLength(1);
    expect(posts(match).filter((content) => content.includes('Match started'))).toHaveLength(1);
    expect(bans(match).map(([, team, , auto]) => [team, auto])).toEqual([
      [1, false],
      [2, true],
      [1, true],
      [2, true],
    ]);
    expectNoErrors(reply);
  });

  it('the last ready click answered slowly while the whole selection times out announces the start once', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    for (const player of match.players.slice(0, 3)) await player.clickIn(match.channel, 'Ready Up!');
    const gate = world.discord.pause('interaction.editReply');

    const click = match.players[3].tryClickIn(match.channel, 'Ready Up!');
    await gate.reached;
    await world.advance(4 * TURN_TIMEOUT_MS);
    expect(match.doc().state).toBe('in_progress');
    gate.release();
    await click;
    await world.advance(MESSAGE_UPDATE_MS);

    expect(posts(match).filter((content) => content.startsWith('🗺️ **The map is'))).toHaveLength(1);
    expect(posts(match).filter((content) => content.includes('Match started'))).toHaveLength(1);
    // The invitation to ban is not posted into a match that has already started.
    expect(posts(match).filter((content) => content.includes('now the map'))).toEqual([]);
    expect(world.logs.error).toEqual([]);
  });

  it('a slow database does not let a team ban twice or the timeout ban on top of a ban', async () => {
    const match = await findMatch(world, 'duel-2v2', FOUR);
    await readyUp(world, match);
    const gate = world.db.pause('Match.updateOne');

    const first = match.red[0].tryClickIn(match.channel, 'Ban ctf_one');
    await gate.reached;
    const impatient = Promise.all([
      forge(match.red[0], mapButtonId(match, 'ctf_two'), match.channel.history[0]),
      forge(match.red[1], mapButtonId(match, 'ctf_three'), match.channel.history[0]),
    ]);
    await world.advance(1000);
    gate.release();
    const replies = [await first, ...(await impatient)];
    await world.advance(MESSAGE_UPDATE_MS);

    expect(replies.map((reply) => reply.content)).toEqual([
      'You banned **ctf_one** for Red.',
      "It is Blue's turn to ban a map!",
      "It is Blue's turn to ban a map!",
    ]);
    expect(bans(match)).toEqual([['ctf_one', 1, match.red[0].id, false]]);
    expectNoErrors(...replies);
  });
});

describe('map bans: players who are gone', () => {
  it('a team that left the server cannot stall: its turns time out and the others still get a match', async () => {
    const match = await startMapSelection(world, 'duel-2v2', FOUR);
    for (const quitter of match.red) quitter.leaveGuild();

    for (let turn = 0; match.doc().state === 'map_selection' && turn < 10; turn++) {
      if (match.doc().mapSelection.bans.length % 2 === 1) {
        const left = BAN_POOL.filter((map) => !bannedMaps(match).includes(map));
        await banMap(match, match.blue[0], left[0]);
      } else {
        await world.advance(TURN_TIMEOUT_MS);
      }
    }
    await world.advance(MESSAGE_UPDATE_MS);

    expect(match.doc().state).toBe('in_progress');
    expect(bans(match).map(([, team, , auto]) => [team, auto])).toEqual([
      [1, true],
      [2, false],
      [1, true],
      [2, false],
    ]);
    expect(world.logs.error).toEqual([]);
  });

  it('one player leaving mid-phase changes nothing for the team-mate, who bans for the team', async () => {
    const match = await startMapSelection(world, 'duel-2v2', FOUR);
    match.red[0].leaveGuild();

    const reply = await banMap(match, match.red[1], 'ctf_one');

    expect(reply.content).toBe('You banned **ctf_one** for Red.');
    expect(world.logs.error).toEqual([]);
  });

  it('in a 1v1 each player is a team: neither can make the ban of the other', async () => {
    await world.dispose();
    world = await World.start({ gamemodes: mapSelectionGamemodes({ duel: { mode: 'ban', firstBan: 'team1' } }) });
    const match = await startMapSelection(world, 'duel-1v1', TWO);
    const [red] = match.red;
    const [blue] = match.blue;

    expect((await banMap(match, blue, 'dm_one')).content).toBe("It is Red's turn to ban a map!");
    expect((await banMap(match, red, 'dm_one')).content).toBe('You banned **dm_one** for Red.');
    expect((await banMap(match, red, 'dm_two')).content).toBe("It is Blue's turn to ban a map!");
    expect((await banMap(match, blue, 'dm_two')).content).toBe('You banned **dm_two** for Blue.');
    expect(match.doc()).toMatchObject({ state: 'in_progress', map: 'dm_three' });
  });
});

describe('map vote', () => {
  let match: RunningMatch;
  let alice: ScriptedPlayer;
  let bob: ScriptedPlayer;

  beforeEach(async () => {
    match = await startMapSelection(world, 'duel-1v1', TWO);
    [alice, bob] = match.players;
  });

  const votes = () => match.doc().mapSelection.votes.map((entry: any) => [entry.player, entry.map]);

  it('someone who is not in the match cannot vote', async () => {
    const replies = [];
    for (const outsider of world.players('eve', 'mallory', 'trent')) {
      replies.push(await forge(outsider, mapButtonId(match, 'dm_one')));
    }

    expect(replies.map((reply) => reply.content)).toEqual(Array(3).fill('You are not in this match!'));
    expect(votes()).toEqual([]);
    expect(match.doc().state).toBe('map_selection');
  });

  it('voting twice is one vote: the second click moves it', async () => {
    await voteMap(match, alice, 'dm_one');
    const again = await voteMap(match, alice, 'dm_one');
    const moved = await voteMap(match, alice, 'dm_three');

    expect(again.content).toBe('You already voted for **dm_one**.');
    expect(moved.content).toBe('You changed your vote to **dm_three**.');
    expect(votes()).toEqual([[alice.id, 'dm_three']]);
    // One player voting twice is not "everyone has voted".
    expect(match.doc()).toMatchObject({ state: 'map_selection', map: null });
  });

  it('a player cannot hold votes for several maps by clicking them all in the same tick', async () => {
    const replies = await Promise.all(VOTE_POOL.map((map) => voteMap(match, alice, map)));

    expect(votes()).toHaveLength(1);
    expect(votes()[0][0]).toBe(alice.id);
    expect(match.doc().state).toBe('map_selection');
    expectNoErrors(...replies);
  });

  it('a hundred votes from one player do not outweigh the one vote of the other', async () => {
    for (let i = 0; i < 100; i++) await forge(alice, mapButtonId(match, 'dm_one'), match.channel.history[0]);
    await voteMap(match, bob, 'dm_two');

    const { mapSelection, map } = match.doc();
    expect(mapSelection.votes).toHaveLength(2);
    expect(['dm_one', 'dm_two']).toContain(map);
    expect(posts(match)).toContain(`🗺️ **The map is ${map}!**\nMap votes: dm_one 1, dm_two 1`);
  });

  it('a vote for a position outside the pool is refused', async () => {
    const reply = await forge(alice, `map_pick_${match.id}_3`, match.channel.history[0]);

    expect(reply.content).toBe('That map is not in the pool of this match!');
    expect(votes()).toEqual([]);
  });

  it('a vote can be changed until the last millisecond; after the deadline it is fixed', async () => {
    const stale = match.channel.history[0];
    await voteMap(match, alice, 'dm_one');
    await world.advance(VOTE_WINDOW_MS - MESSAGE_UPDATE_MS - 1);

    const lastMinute = await voteMap(match, alice, 'dm_two');
    await world.advance(1);
    const tooLate = await forge(alice, mapButtonId(match, 'dm_three'), stale);
    const alsoTooLate = await forge(bob, mapButtonId(match, 'dm_three'), stale);

    expect(lastMinute.content).toBe('You changed your vote to **dm_two**.');
    expect(tooLate.content).toBe('The map selection of this match is over!');
    expect(alsoTooLate.content).toBe('The map selection of this match is over!');
    expect(match.doc()).toMatchObject({ state: 'in_progress', map: 'dm_two' });
    expect(votes()).toEqual([[alice.id, 'dm_two']]);
  });

  it('the vote of the last player closes the vote: nobody can change theirs after seeing the others', async () => {
    const stale = match.channel.history[0];
    await voteMap(match, alice, 'dm_one');
    await voteMap(match, bob, 'dm_one');

    const change = await forge(alice, mapButtonId(match, 'dm_three'), stale);

    expect(change.content).toBe('The map selection of this match is over!');
    expect(match.doc()).toMatchObject({ state: 'in_progress', map: 'dm_one' });
    expect(votes()).toEqual([
      [alice.id, 'dm_one'],
      [bob.id, 'dm_one'],
    ]);
  });

  it('votes of both players in the same tick close the vote once and announce one map', async () => {
    const replies = await Promise.all([voteMap(match, alice, 'dm_one'), voteMap(match, bob, 'dm_three')]);
    await world.advance(VOTE_WINDOW_MS + MESSAGE_UPDATE_MS);

    expect(votes()).toHaveLength(2);
    expect(['dm_one', 'dm_three']).toContain(match.doc().map);
    expect(posts(match).filter((content) => content.startsWith('🗺️ **The map is'))).toEqual([
      `🗺️ **The map is ${match.doc().map}!**\nMap votes: dm_one 1, dm_three 1`,
    ]);
    expect(posts(match).filter((content) => content.includes('Match started'))).toHaveLength(1);
    expectNoErrors(...replies);
  });

  it('a vote whose answer is slow while the window closes does not announce the start twice', async () => {
    const gate = world.discord.pause('interaction.editReply');

    const click = alice.tryClickIn(match.channel, 'dm_two');
    await gate.reached;
    await world.advance(VOTE_WINDOW_MS);
    expect(match.doc()).toMatchObject({ state: 'in_progress', map: 'dm_two' });
    gate.release();
    const reply = await click;
    await world.advance(MESSAGE_UPDATE_MS);

    expect(reply.content).toBe('You voted for **dm_two**. You can change your vote until the vote closes.');
    expect(posts(match).filter((content) => content.startsWith('🗺️ **The map is'))).toHaveLength(1);
    expect(posts(match).filter((content) => content.includes('Match started'))).toHaveLength(1);
    expectNoErrors(reply);
  });

  it('nobody voting does not stall the match: it starts when the window closes, without a penalty', async () => {
    await world.advance(VOTE_WINDOW_MS);

    expect(match.doc().state).toBe('in_progress');
    expect(VOTE_POOL).toContain(match.doc().map);
    for (const player of match.players) expect(isBlocked(world, player)).toBe(false);
  });

  it('the result cannot be voted during the map vote, and the map vote buttons do not vote the result', async () => {
    const result = await forge(alice, `vote_team1_${match.id}`, match.channel.history[0]);
    await voteMap(match, alice, 'dm_one');
    await voteMap(match, bob, 'dm_one');
    const late = await forge(alice, mapButtonId(match, 'dm_one'), match.channel.history[0]);

    expect(result.content).toBe('The match has not started yet: the map is still being decided!');
    expect(late.content).toBe('The map selection of this match is over!');
    expect(match.doc()).toMatchObject({ state: 'in_progress', votes: { team1: [], team2: [], cancel: [] } });
    expect(world.results()).toEqual([]);
  });

  it('map votes of an earlier match cannot be replayed into the next one', async () => {
    await voteMap(match, alice, 'dm_one');
    await voteMap(match, bob, 'dm_one');
    await world.advance(MESSAGE_UPDATE_MS);
    await vote(match, match.players, 'Red Wins');
    await world.advance(CLOSE_DELAY_MS + MESSAGE_UPDATE_MS);
    const next = await startMapSelection(world, 'duel-1v1', TWO);

    const replies = [];
    for (const player of next.players) {
      replies.push(await forge(player, mapButtonId(match, 'dm_one'), next.channel.history[0]));
    }

    expect(replies.some((reply) => reply.acknowledged)).toBe(false);
    expect(next.doc()).toMatchObject({ state: 'map_selection', map: null });
    expect(next.doc().mapSelection.votes).toEqual([]);
  });

  it('a player who left the server does not hold the vote open past its window', async () => {
    bob.leaveGuild();
    await voteMap(match, alice, 'dm_three');
    expect(match.doc().state).toBe('map_selection');

    await world.advance(VOTE_WINDOW_MS);

    expect(match.doc()).toMatchObject({ state: 'in_progress', map: 'dm_three' });
    await world.advance(VOTE_TIMEOUT_MS);
    expect(match.doc()).toMatchObject({ outcome: 'cancelled' });
    expect(world.logs.error).toEqual([]);
  });
});
