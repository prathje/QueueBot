/** Review 6: short teams, queues by hand, poll, queue matches. */
import { ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, comparable, decide, fillOpenPlace, placeQuestion, postWith, stateOf, undo } from './council_helpers';
import { joinQueue, matchOf, MESSAGE_UPDATE_MS, startMatch, vote } from './helpers';
import {
  CLOSE_MS,
  councilChannel,
  councilNotes,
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
  TournamentMatch,
  voteWinner,
} from './tournament_helpers';

let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;
async function run(count: number, extra: Record<string, unknown> = {}, base: Record<string, unknown> = {}) {
  world = await World.start({
    gamemodes: [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxTeams: 4, ...base, extra } } } }],
  });
  players = world.players(...Array.from({ length: count }, (_, i) => `p${i + 1}`));
  await runTournament(world, players, { options: { rated: false } });
  judge = appoint(world, 'judge');
  deputy = appoint(world, 'deputy');
}
afterEach(() => world.dispose());
const drop = async (p: ScriptedPlayer) => {
  const a = await p.click(statusMessage(world), 'Withdraw');
  return p.click(a.message!, a.message!.buttons[0].label);
};
const teamOf = (p: ScriptedPlayer) => stateOf(world).teams.find((t) => t.players.includes(p.id))!;
const toFinal = async (): Promise<TournamentMatch> => {
  for (let i = 0; i < 80; i++) {
    const f = liveMatches(world).find((m) => m.encounterId.includes('final'));
    if (f) return f;
    for (const m of liveMatches(world)) await playMatch(world, m, 'red');
    await world.advance(TICK_MS);
  }
  throw new Error('no final');
};
const encounter = (m: TournamentMatch) => stateOf(world).encounters[m.encounterId];

describe('the final', () => {
  it('both finalists short: over after one wait; undo gives it back; filled and played', async () => {
    await run(10);
    const final = await toFinal();
    await drop(final.red[0]);
    await drop(final.blue[0]);
    await world.advance(4 * MINUTE);
    expect(encounter(final).forfeit).toBeNull();
    await world.advance(MINUTE + 2 * TICK_MS);
    expect(encounter(final).forfeit?.by).toBe('both');
    await world.advance(3 * MINUTE);
    expect(lastTournament(world).record.status).toBe('completed');
    await undo(world, judge, postWith(world, 'the place in the team was still open'));
    await world.advance(TICK_MS);
    expect(lastTournament(world).record.status).toBe('active');
    await decide(world, judge, 'Players & teams', [teamOf(final.red[1]).id, `fill:${players[8].id}`]);
    await decide(world, deputy, 'Players & teams', [teamOf(final.blue[1]).id, `fill:${players[9].id}`]);
    await world.advance(TICK_MS);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    for (const p of players) expect(queueBlockOf(world, p)).toBeNull();
  });
  it('a finalist leaves after game 1 of the final: 5 minutes, then the forfeit ends it; paused meanwhile', async () => {
    await run(8);
    const final = await toFinal();
    await playMatch(world, final, 'red');
    await drop(final.red[0]);
    await world.advance(3 * MINUTE);
    await decide(world, judge, 'Pause');
    await world.advance(30 * MINUTE);
    await decide(world, judge, 'Resume');
    await world.advance(4 * MINUTE);
    expect(encounter(final).forfeit).toBeNull();
    await world.advance(MINUTE + 2 * TICK_MS);
    expect(encounter(final).forfeit?.by).toBe('A');
    await world.advance(3 * MINUTE);
    expect(lastTournament(world).record.status).toBe('completed');
  });
});

it('two short teams in one match, one is filled in the wait: only the other forfeits', async () => {
  await run(9);
  const [m] = liveMatches(world);
  await drop(m.red[0]);
  await drop(m.blue[0]);
  await world.advance(2 * MINUTE);
  await decide(world, judge, 'Players & teams', [teamOf(m.blue[1]).id, `fill:${players[8].id}`]);
  await world.advance(3 * MINUTE + 2 * TICK_MS);
  expect(encounter(m).forfeit?.by).toBe('A');
});

it('abuse: a friend on standby who takes the place and leaves again costs one more wait, not more', async () => {
  await run(11);
  const [m, ...rest] = liveMatches(world);
  const from = Date.now();
  for (const o of rest) await playMatch(world, o, 'red');
  await drop(m.red[0]);
  await world.advance(4 * MINUTE);
  await fillOpenPlace(world, judge, 'p9');
  await drop(players[8]);
  await world.advance(4 * MINUTE);
  expect(encounter(m).forfeit).toBeNull();
  await world.advance(MINUTE + 2 * TICK_MS);
  expect(encounter(m).forfeit).not.toBeNull();
  expect(Date.now() - from).toBeLessThan(11 * MINUTE);
});

it('the standby player who has left the server is put in: the team misses the ready-up, nothing stalls', async () => {
  await run(9);
  const [m] = liveMatches(world);
  await drop(m.red[0]);
  await world.advance(TICK_MS);
  world.discord.removeMember?.(players[8].user as any);
  const done = await fillOpenPlace(world, judge).catch((e) => e);
  await world.advance(6 * MINUTE + CLOSE_MS);
  expect(encounter(m).forfeit).not.toBeNull();
});

it('who is left of a team that is out becomes a standby in one step, plays for another team, and Undo takes it back', async () => {
  await run(8);
  const [m, n] = liveMatches(world);
  const [stays, leaves] = m.red;
  const old = teamOf(stays).id;
  await decide(world, judge, 'Players & teams', [old, 'withdraw']);
  const before = comparable(stateOf(world));
  expect(queueBlockOf(world, stays)).toBeNull();
  await decide(world, judge, 'Players & teams', ['standby', `admit:${stays.id}`]);
  expect(stateOf(world).standby).toEqual([stays.id]);
  expect(queueBlockOf(world, stays)).not.toBeNull();
  // One decision with one post.
  await undo(world, deputy, postWith(world, 'standby'));
  expect(comparable(stateOf(world))).toEqual(before);
  await undo(world, judge, postWith(world, 'undid `'));
  expect(stateOf(world).standby).toEqual([stays.id]);
  // Their old team comes back without them; they fill a place elsewhere.
  await decide(world, judge, 'Players & teams', [old, 'reinstate']);
  expect(stateOf(world).teams.find(({ id }) => id === old)!.players).toEqual([leaves.id]);
  await drop(n.red[0]);
  await decide(world, judge, 'Players & teams', [teamOf(n.red[1]).id, `fill:${stays.id}`]);
  expect(teamOf(stays).players).toContain(n.red[1].id);
});

it('undo of a filled place while the game runs: the game stands, the place is open afterwards', async () => {
  await run(9);
  const [m] = liveMatches(world);
  await drop(m.red[0]);
  await world.advance(TICK_MS);
  await fillOpenPlace(world, judge);
  const again = liveMatchOf(world, players[8]);
  await readyMatch(world, again);
  await undo(world, deputy, postWith(world, 'the open place in'));
  expect(again.doc().state).toBe('in_progress');
  expect(stateOf(world).standby).toEqual([players[8].id]);
  await voteWinner(world, again, 'blue');
  await world.advance(CLOSE_MS + TICK_MS);
  expect(encounter(m).games[0].result?.winner).toBe('B');
  await undo(world, judge, postWith(world, 'undid `'));
  expect(teamOf(m.red[1]).players).toContain(players[8].id);
});

it('a player whom the council released cannot hold the round up without end with queue matches', async () => {
  await run(8);
  const [player] = players;
  const match = liveMatchOf(world, player);
  await playMatch(world, match, 'red');
  await decide(world, judge, 'Players & teams', ['queues', player.id, 'release']);
  for (const o of liveMatches(world)) await playMatch(world, o, 'red');
  await world.advance(CLOSE_MS + 1000);
  const friend = world.player('friend');
  const queue = world.channel('duel-1v1');
  let games = 0;
  const start = Date.now();
  while (Date.now() - start < 90 * MINUTE) {
    await player.clickIn(queue, 'Join Queue');
    await friend.clickIn(queue, 'Join Queue');
    if (
      world.playerDoc(player)?.currentMatch === null ||
      !world.matches().some((x) => x.players.includes(friend.id) && x.discordChannelId)
    ) {
      await world.advance(TICK_MS);
      continue;
    }
    const q = matchOf(world, friend);
    games++;
    await readyMatch(world, q);
    await world.advance(10 * MINUTE);
    await voteWinner(world, q, 'red');
    await world.advance(CLOSE_MS + 100);
  }
  const s = stateOf(world);
  const next = s.rounds[1].encounterIds
    .map((i) => s.encounters[i])
    .find((e) => [e.teamA, e.teamB].includes(teamOf(player).id))!;
  expect(
    next.forfeit !== null || next.games.length > 0 || liveMatches(world).some((x) => x.encounterId === next.id),
  ).toBe(true);
});

it('a queue match: closes after 10 s, players free, no score button', async () => {
  world = await World.start();
  const m = await startMatch(world, 'duel-1v1', ['a', 'b']);
  await vote(m, m.players, 'Red Wins');
  await world.advance(9000);
  expect(world.playerDoc(m.players[0])?.currentMatch).toBe(m.id);
  expect(m.channel.history.flatMap((x) => x.buttons.map((b) => b.label))).not.toContain('Enter the score');
  expect(m.channel.history.map((x) => JSON.stringify(x.embeds)).join()).toContain('10 seconds');
  await world.advance(1500);
  expect(world.playerDoc(m.players[0])?.currentMatch).toBeNull();
  expect(world.channels().some((c) => c.id === m.channel.id)).toBe(false);
});
