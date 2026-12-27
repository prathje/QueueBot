/**
 * Who a tournament keeps out of the queues: released as soon as there is nothing left to play, whatever the reason, and
 * locked or released by hand by the council. With players who try to do that themselves.
 */
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, decide, openMenu, postWith, stateOf, undo } from './council_helpers';
import { joinQueue, matchOf, MESSAGE_UPDATE_MS } from './helpers';
import {
  activeTournament,
  CLOSE_MS,
  councilNotes,
  dmTexts,
  lastTournament,
  liveMatches,
  liveMatchOf,
  MINUTE,
  playMatch,
  playToEnd,
  queueBlockOf,
  readyMatch,
  runTournament,
  statusMessage,
  TICK_MS,
  voteWinner,
} from './tournament_helpers';

let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const PEOPLE = 'Players & teams';

async function run(count: number): Promise<void> {
  world = await World.start({
    gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxTeams: 4 } } } }],
  });
  players = world.players(...names(count));
  await runTournament(world, players, { options: { rated: false } });
  judge = appoint(world, 'judge');
  deputy = appoint(world, 'deputy');
}

const blocked = (player: ScriptedPlayer): boolean => queueBlockOf(world, player) !== null;
const teamOf = (player: ScriptedPlayer) => stateOf(world).teams.find((team) => team.players.includes(player.id))!;
const matesOf = (player: ScriptedPlayer): ScriptedPlayer[] => teamOf(player).players.map((id) => world.playerById(id));
const join = (player: ScriptedPlayer): Promise<InteractionResult> =>
  player.clickIn(world.channel('duel-1v1'), 'Join Queue');
const inQueue = (player: ScriptedPlayer): boolean => (world.playerDoc(player)?.currentQueues ?? []).length > 0;

describe('nothing left to play', () => {
  beforeEach(() => run(9));

  it('a team the council withdraws, and a player it removes; the others stay locked', async () => {
    const out = matesOf(players[0]);
    await decide(world, judge, PEOPLE, [teamOf(players[0]).id, 'withdraw']);
    const removed = players.find((player) => !out.includes(player) && player !== players[8])!;
    const [mate] = matesOf(removed).filter((player) => player !== removed);
    await decide(world, judge, PEOPLE, [teamOf(removed).id, `p:${removed.id}`, 'remove:banned']);
    for (const player of [...out, removed]) expect(blocked(player)).toBe(false);
    // The team is short, not out; and somebody waits for the place.
    expect(blocked(mate)).toBe(true);
    expect(blocked(players[8])).toBe(true);
    await joinQueue(world.channel('duel-1v1'), out);
  });

  it('a team that is out by itself, and everybody when the tournament is over or cancelled', async () => {
    const out = matesOf(players[0]);
    for (const player of out) {
      const asked = await player.click(statusMessage(world), 'Withdraw');
      await player.click(asked.message!, asked.message!.buttons[0].label);
      expect(blocked(player)).toBe(false);
    }
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    for (const player of players) expect(blocked(player)).toBe(false);
  });

  it('a cancelled tournament locks nobody, also not by hand', async () => {
    await decide(world, judge, PEOPLE, ['queues', players[0].id, 'lock']);
    await decide(world, judge, 'Cancel the tournament', [], { reason: 'rain' });
    await world.advance(TICK_MS);
    for (const player of players) expect(blocked(player)).toBe(false);
  });
});

describe('by hand', () => {
  beforeEach(() => run(9));

  it('released: joins a queue at once, and is not locked again by the rounds that follow; Undo locks again', async () => {
    const waiting = players[8];
    await decide(world, judge, PEOPLE, ['queues', waiting.id, 'release']);
    expect(dmTexts(waiting).join('\n')).toContain('has released you');
    expect(blocked(waiting)).toBe(false);
    await join(waiting);
    expect(inQueue(waiting)).toBe(true);

    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS + 5 * MINUTE);
    expect(stateOf(world).rounds.length).toBeGreaterThan(1);
    expect(blocked(waiting)).toBe(false);
    expect(inQueue(waiting)).toBe(true);
    await world.restartBot({ kill: true });
    expect(blocked(waiting)).toBe(false);

    await undo(world, deputy, postWith(world, 'released <@'));
    expect(blocked(waiting)).toBe(true);
    expect(inQueue(waiting)).toBe(false);
  });

  it('locked: stays out of the queues after their team is out, also after a restart; Undo lets the rule decide', async () => {
    const [player] = players;
    const team = teamOf(player).id;
    await decide(world, world.admin(), PEOPLE, ['queues', player.id, 'lock'], { reason: 'wait for the ceremony' });
    expect(postWith(world, 'locked <@').content).toContain('wait for the ceremony');
    await decide(world, judge, PEOPLE, [team, 'withdraw']);
    expect(blocked(player)).toBe(true);
    expect((await join(player)).content).toContain('The council of the tournament **Test Cup** keeps you out');
    await world.restartBot({ kill: true });
    expect((await join(player)).content).toContain('The council of the tournament');

    await undo(world, deputy, postWith(world, 'locked <@'));
    expect(blocked(player)).toBe(false);
    // And back: the undo is a decision like any other.
    await undo(world, judge, postWith(world, 'undid `'));
    expect(blocked(player)).toBe(true);
    await playToEnd(world);
    expect(blocked(player)).toBe(false);
  });

  it('two decisions about one player, undone oldest first', async () => {
    // Nothing of theirs is due: they are on standby.
    const player = players[8];
    await decide(world, judge, PEOPLE, ['queues', player.id, 'lock']);
    const first = postWith(world, 'locked <@');
    await decide(world, deputy, PEOPLE, ['queues', player.id, 'release']);
    const second = postWith(world, 'released <@');
    const panel = await judge.click(first, 'Undo');
    expect(panel.text).toContain('still stands');
    await undo(world, judge, first);
    expect(blocked(player)).toBe(false);
    await undo(world, judge, second);
    expect(blocked(player)).toBe(true);
  });

  it('a released player in a queue match when their next match is due: it waits for them, nobody forfeits', async () => {
    const [player] = players;
    const match = liveMatchOf(world, player);
    await playMatch(world, match, 'red');
    await decide(world, judge, PEOPLE, ['queues', player.id, 'release']);
    for (const other of liveMatches(world)) await playMatch(world, other, 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    const outsider = world.player('outsider');
    await joinQueue(world.channel('duel-1v1'), [player, outsider]);
    const queued = matchOf(world, outsider);
    await readyMatch(world, queued);
    await world.advance(15 * MINUTE);
    const state = stateOf(world);
    const next = state.rounds[1].encounterIds
      .map((id) => state.encounters[id])
      .find(({ teamA, teamB }) => [teamA, teamB].includes(teamOf(player).id))!;
    expect(world.playerDoc(player)?.currentMatch).toBe(queued.id);
    expect(next.forfeit).toBeNull();
    expect(councilNotes(world).join('\n')).toContain('the council released them for the queues');
    await voteWinner(world, queued, 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    expect(liveMatchOf(world, player).encounterId).toBe(next.id);
  });

  /** The player is released, their match of round 1 is over, and they are in a queue match when round 2 is due. */
  async function busyWhenDue(extra: () => Promise<void> = async () => undefined) {
    const [player] = players;
    await playMatch(world, liveMatchOf(world, player), 'red');
    await decide(world, judge, PEOPLE, ['queues', player.id, 'release']);
    for (const other of liveMatches(world)) await playMatch(world, other, 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    const outsider = world.player('outsider');
    await joinQueue(world.channel('duel-1v1'), [player, outsider]);
    const queued = matchOf(world, outsider);
    await readyMatch(world, queued);
    await extra();
    await world.advance(5 * MINUTE);
    const { rounds, encounters } = stateOf(world);
    const next = rounds[1].encounterIds.find((id) =>
      [encounters[id].teamA, encounters[id].teamB].includes(teamOf(player).id),
    )!;
    return { player, outsider, queued, next: () => stateOf(world).encounters[next] };
  }

  it('attack: a queue match without end, with a friend: 15 minutes, the time to get ready, then the forfeit', async () => {
    const { player, next } = await busyWhenDue();
    await world.advance(14 * MINUTE);
    expect(next().forfeit).toBeNull();
    await world.advance(7 * MINUTE);
    const mine = teamOf(player).id;
    expect(next().forfeit).toMatchObject({ by: next().teamA === mine ? 'A' : 'B' });
    expect(councilNotes(world).join('\n')).toContain('could not start in time');
  });

  it('attack: no second queue match once their match is due, also not after a restart; free again afterwards', async () => {
    const { player, queued, next } = await busyWhenDue();
    expect(blocked(player)).toBe(true);
    await voteWinner(world, queued, 'red');
    await world.advance(CLOSE_MS + 100);
    expect((await join(player)).content).not.toContain('✅');
    await world.restartBot({ kill: true });
    expect(blocked(player)).toBe(true);
    await join(player);
    expect(inQueue(player)).toBe(false);
    await world.advance(TICK_MS);
    const match = liveMatchOf(world, player);
    expect(match.encounterId).toBe(next().id);
    await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    expect(blocked(player)).toBe(false);
  });

  it('attack: who waits in a queue is out of it before their match is due', async () => {
    const [player] = players;
    await decide(world, judge, PEOPLE, ['queues', player.id, 'release']);
    for (const other of liveMatches(world)) await playMatch(world, other, 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    await join(player);
    expect(inQueue(player)).toBe(true);
    const due = stateOf(world).rounds[1].scheduledStart;
    await world.advance(due - Date.now() - 1000);
    expect(liveMatches(world)).toEqual([]);
    expect(inQueue(player)).toBe(false);
    expect((await join(player)).content).toContain('Test Cup');
    await world.advance(TICK_MS + 1000);
    expect(liveMatchOf(world, player)).toBeDefined();
  });

  it('attack: players cannot release themselves or lock others: forged buttons and menus of others do nothing', async () => {
    const [mallory, victim] = players;
    const count = () => activeTournament(world).meta.council!.actions!.length;
    const before = count();
    const id = activeTournament(world).record.id;
    for (const action of ['c_people', 'c_people:queues', `queues:${mallory.id}:release`, 'undo:m1', 'cf:x:ok:1']) {
      await mallory.sendClick(statusMessage(world), `t:${id}:${action}`);
    }
    const panel = await openMenu(world, judge, PEOPLE, 'queues', mallory.id, 'release');
    await mallory.sendClick(statusMessage(world), panel.message!.button('Confirm').customId);
    await decide(world, judge, PEOPLE, ['queues', victim.id, 'lock']);
    const post = postWith(world, 'locked <@');
    await mallory.sendClick(statusMessage(world), post.button('Undo').customId);
    expect(blocked(mallory)).toBe(true);
    expect(blocked(victim)).toBe(true);
    expect(count()).toBe(before + 1);
    // Withdrawing does not get around a lock.
    const asked = await victim.click(statusMessage(world), 'Withdraw');
    await victim.click(asked.message!, asked.message!.buttons[0].label);
    await world.advance(TICK_MS);
    expect(blocked(victim)).toBe(true);
  });

  it('a released player still plays their matches, and is out of the queue while they do', async () => {
    const [player] = players;
    const match = liveMatchOf(world, player);
    await decide(world, judge, PEOPLE, ['queues', player.id, 'release']);
    expect((await join(player)).content).toContain('already in a match');
    await readyMatch(world, match);
    expect(inQueue(player)).toBe(false);
  });
});
