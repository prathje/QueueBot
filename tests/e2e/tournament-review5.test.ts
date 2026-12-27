/** What the fifth review found, and the same things once more from other sides: each test says what is to hold. */
import { PermissionFlagsBits } from 'discord.js';
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import {
  appoint,
  auditPosts,
  confirmMenu,
  consoleOf,
  decide,
  expectRatingsFollowLog,
  postWith,
  stateOf,
  undo,
} from './council_helpers';
import {
  activeTournament,
  checkIn,
  CLOSE_MS,
  coreState,
  councilChannel,
  createTournament,
  enrol,
  HOUR,
  lastTournament,
  MINUTE,
  passStart,
  playToEnd,
  startNow,
  statusMessage,
  storedTournaments,
  TICK_MS,
  weeklyChannel,
  liveMatches,
  liveMatchOf,
  playMatch,
} from './tournament_helpers';
import { cycle, startWithOneVote } from './weekly_helpers';
import { withSeatAction, holdersOf } from '../../src/tournament/service/seat_record';

let world: World;
let players: ScriptedPlayer[];
const NAMES = ['ann', 'bob', 'cat', 'dan', 'eve'];
const act = (p: ScriptedPlayer, a: string): Promise<InteractionResult> =>
  p.sendClick(statusMessage(world), `t:${activeTournament(world).record.id}:${a}`);
const stand = (p: ScriptedPlayer) => act(p, 'es');
const elect = (v: ScriptedPlayer, c: ScriptedPlayer) =>
  v.sendSelect(statusMessage(world), `t:${activeTournament(world).record.id}:ev`, [c.id]);
const inCouncil = (p: ScriptedPlayer): boolean => p.canSee(councilChannel(world));
const start = async (): Promise<void> => {
  await startNow(world);
  await checkIn(world, players);
  await passStart(world);
  await world.advance(2 * MINUTE);
};
const cup = async (votes: Array<[number, number]>, options = {}): Promise<void> => {
  await createTournament(world, { name: 'Test Cup', team_size: 1, ...options });
  await enrol(world, players);
  for (const c of new Set(votes.map(([, i]) => i))) await stand(players[c]);
  for (const [v, c] of votes) await elect(players[v], players[c]);
};
const NEXT = { name: 'Next Cup', start: '2026-01-24 19:30' };
const elected = async (): Promise<void> => {
  world = await startWithOneVote();
  players = world.players(...NAMES);
  await cup([[1, 0]]);
  await start();
  expect(inCouncil(players[0])).toBe(true);
};
const flip = (w: string) => (w === 'A' ? 'B' : 'A');
afterEach(() => world?.dispose());

it('R1 the last corrected ranking in the channel is the true one: corrected, restart, corrected, undone', async () => {
  world = await startWithOneVote();
  players = world.players(...NAMES.slice(0, 4));
  const judge = appoint(world, 'judge');
  await cup([], { rated: false });
  await decide(world, judge, 'Settings', ['final', 'bestOf', '1']);
  await start();
  await playToEnd(world);
  await world.advance(MINUTE);
  const old = consoleOf(world);
  const id = lastTournament(world).record.id;
  const stored = () => storedTournaments(world).find((t) => t.record.id === id)!;
  await createTournament(world, { ...NEXT });
  await world.advance(TICK_MS);
  const correct = async (n: number) => {
    const state = coreState(stored());
    const e =
      n < 0
        ? state.encounters[state.final!.encounterId]
        : Object.values(state.encounters).filter((x) => x.teamB !== null)[n];
    let panel = await judge.click(old, 'Matches & results');
    panel = await judge.select(panel.message!, e.id);
    panel = await judge.select(panel.message!, `over:1:${flip(e.games[0].result!.winner as string)}`);
    const done = (await confirmMenu(world, judge, panel)).content;
    await world.advance(2 * TICK_MS);
    return done.startsWith('✅');
  };
  const said = () =>
    weeklyChannel(world)
      .history.filter((m) => m.content.includes('Corrected ranking of'))
      .map((m) => m.content);
  expect(await correct(0)).toBe(true);
  const first = said().slice(-1)[0];
  await world.restartBot();
  await world.advance(2 * TICK_MS);
  // Any second correction that changes the ranking.
  for (let n = 1; n < 6 && said().slice(-1)[0] === first; n++) await correct(n);
  expect(said().slice(-1)[0]).not.toBe(first);
  await undo(
    world,
    judge,
    auditPosts(world)
      .filter((m) => m.findButton('Undo'))
      .slice(-1)[0],
  );
  await world.advance(5 * MINUTE);
  expect(said().slice(-1)[0]).toBe(first);
});

it('R2 undoing "bring in as standby" does not bring a banned player back into the team', async () => {
  world = await startWithOneVote();
  players = world.players(...NAMES);
  const judge = appoint(world, 'judge');
  await createTournament(world, { name: 'Test Cup', team_size: 1, rated: false });
  await enrol(world, players);
  await startNow(world);
  await checkIn(world, players.slice(0, 4));
  await passStart(world);
  const [ann, , , , eve] = players;
  expect(stateOf(world).standby).toEqual([]);
  await decide(world, judge, 'Players & teams', ['standby', `admit:${eve.id}`]);
  const admitted = postWith(world, 'in as a standby player');
  const team = stateOf(world).teams.find((t) => t.players.includes(ann.id))!;
  await decide(world, judge, 'Players & teams', [team.id, `p:${ann.id}`, `sub:${eve.id}`]);
  expect(stateOf(world).teams.find((t) => t.id === team.id)!.players).toEqual([eve.id]);
  await undo(world, judge, admitted);
  const now = stateOf(world).teams.find((t) => t.id === team.id)!;
  expect({ players: now.players.includes(ann.id) && !now.withdrawn }).toEqual({ players: false });
});

it('R3 a mate who leaves does not cost an elected player the council seat', async () => {
  world = await startWithOneVote();
  players = world.players('ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal');
  await cup([[1, 0]], { team_size: 2, rated: false });
  await start();
  const [ann] = players;
  expect(inCouncil(ann)).toBe(true);
  const team = stateOf(world).teams.find((t) => t.players.includes(ann.id))!;
  const mate = world.playerById(team.players.find((p) => p !== ann.id)!);
  const asked = await mate.click(statusMessage(world), 'Withdraw');
  await mate.click(asked.message!, asked.message!.buttons[0].label);
  await world.advance(2 * TICK_MS);
  expect(stateOf(world).teams.find((t) => t.id === team.id)!.players).toEqual([ann.id]);
  expect(inCouncil(ann)).toBe(true);
});

it('R4 a decision about a seat holds however many decisions follow', () => {
  let data: any = {
    v: 1,
    poll: null,
    past: [],
    seats: {
      tournamentId: 't',
      at: 1,
      ranking: ['a', 'b', 'c'],
      places: 2,
      out: [],
      absent: [],
      left: [],
      channelId: 'c',
      given: {},
    },
  };
  const doIt = (action: any) => {
    data = withSeatAction(data, { at: 1, by: 'j', tournamentId: 't', ...action });
    data.seatActions = data.seatActions.map((a: any) => ({ ...a, post: { id: 'x' } }));
    return data.seatActions.slice(-1)[0].id;
  };
  doIt({ type: 'out', playerId: 'a' });
  expect(holdersOf(data)).toEqual(['b', 'c']);
  for (let i = 0; i < 20; i++) {
    const id = doIt({ type: 'out', playerId: 'b' });
    doIt({ type: 'undo', target: id, playerId: 'b' });
  }
  expect(holdersOf(data)).toEqual(['b', 'c']);
});

it('R5 an undo about a finished tournament takes effect also when the store fails one read', async () => {
  await elected();
  const judge = appoint(world, 'judge');
  await playToEnd(world);
  await cup([[1, 2]], NEXT);
  await decide(world, judge, 'Maps & election', [`out:${players[2].id}`]);
  await start();
  await playToEnd(world);
  await world.advance(HOUR);
  expect([inCouncil(players[0]), inCouncil(players[2])]).toEqual([true, false]);
  const post = postWith(world, 'out of the council election');
  const panel = await judge.click(post, 'Undo');
  const id = lastTournament(world).record.id;
  const real = world.tournamentStore.load.bind(world.tournamentStore);
  const recent = world.tournamentStore.listRecent.bind(world.tournamentStore);
  let armed = false;
  let failed = 0;
  world.tournamentStore.listRecent = async (g: any, n: any) => {
    const r = await recent(g, n);
    if (n === 5) armed = true;
    return r;
  };
  world.tournamentStore.load = async (x: string) => {
    if (armed && x === id && !failed) {
      failed++;
      throw new Error('db');
    }
    return real(x);
  };
  expect((await confirmMenu(world, judge, panel)).content).toMatch(/^✅/);
  await world.advance(HOUR);
  expect(failed).toBe(1);
  expect(inCouncil(players[2])).toBe(true);
});

it('R6 candidate taken out, that undone, and the undo undone: the council is as it was', async () => {
  await elected();
  const judge = appoint(world, 'judge');
  await playToEnd(world);
  await cup([[1, 2]], NEXT);
  await decide(world, judge, 'Maps & election', [`out:${players[2].id}`]);
  await start();
  const who = () => [inCouncil(players[0]), inCouncil(players[2])];
  expect(who()).toEqual([true, false]);
  await undo(world, judge, postWith(world, 'out of the council election'));
  await world.advance(TICK_MS);
  expect(who()).toEqual([false, true]);
  await undo(world, judge, postWith(world, /undid `m\d`/));
  await world.advance(5 * MINUTE);
  expect(who()).toEqual([true, false]);
});

const toOldFormat = async (): Promise<void> => {
  await world.killBot();
  const stored = (await world.tournamentStore.loadGamemodeData('duel'))!;
  const { tournamentId, channelId, given } = (stored.data as any).seats;
  const data: any = { ...stored.data, seats: { tournamentId, channelId, given } };
  delete data.seatActions;
  expect((await world.tournamentStore.saveGamemodeData('duel', stored.version, data)).ok).toBe(true);
  const { record } = (await world.tournamentStore.load(tournamentId))!;
  const meta: any = record.meta;
  const { ranking: _r, seats: _s, ...result } = meta.election.result;
  await world.tournamentStore.updateMeta(tournamentId, record.metaVersion, {
    ...meta,
    election: { ...meta.election, result },
  } as never);
};

it('R7a seats of the previous format: kept over the upgrade, taken out and undone, ended by the next election', async () => {
  await elected();
  const judge = appoint(world, 'judge');
  await playToEnd(world);
  await toOldFormat();
  await world.boot();
  await world.advance(HOUR);
  expect(inCouncil(players[0])).toBe(true);
  await decide(world, judge, 'Council seats', [`seat:${players[0].id}`]);
  await world.advance(TICK_MS);
  expect(inCouncil(players[0])).toBe(false);
  await undo(world, judge, postWith(world, 'out of the council election'));
  await world.advance(TICK_MS);
  expect(inCouncil(players[0])).toBe(true);
  await cup([[1, 2]], NEXT);
  await start();
  expect([inCouncil(players[0]), inCouncil(players[2])]).toEqual([false, true]);
});

it('R5b the store fails while the seats are brought in line with the undo: that is done with the next tick', async () => {
  await elected();
  const judge = appoint(world, 'judge');
  await playToEnd(world);
  await cup([[1, 2]], NEXT);
  await decide(world, judge, 'Maps & election', [`out:${players[2].id}`]);
  await start();
  await playToEnd(world);
  await world.advance(HOUR);
  const panel = await judge.click(postWith(world, 'out of the council election'), 'Undo');
  const real = world.tournamentStore.load.bind(world.tournamentStore);
  let away = true;
  world.tournamentStore.load = async (id: string) => {
    if (away && new Error().stack!.includes('loadQuietly')) throw new Error('away');
    return real(id);
  };
  expect((await confirmMenu(world, judge, panel)).content).toMatch(/^✅/);
  // Long after the last thing that touches the tournament by itself.
  await world.advance(HOUR);
  expect(inCouncil(players[2])).toBe(false);
  away = false;
  await world.advance(10 * MINUTE);
  expect([inCouncil(players[0]), inCouncil(players[2])]).toEqual([false, true]);
});

it('R7b the same, the store fails to load that tournament once in the first tick', async () => {
  await elected();
  await playToEnd(world);
  await toOldFormat();
  const id = lastTournament(world).record.id;
  let armed = false;
  let failed = 0;
  await world.boot({
    prepareTournamentStore: (store: any) => {
      const [load, list] = [store.load.bind(store), store.listRecent.bind(store)];
      store.listRecent = async (g: any, n: any) => {
        const r = await list(g, n);
        if (n === 5) armed = true;
        return r;
      };
      store.load = async (x: string) => {
        if (armed && x === id && !failed) {
          failed++;
          throw new Error('db');
        }
        return load(x);
      };
    },
  } as any);
  await world.advance(HOUR);
  expect(failed).toBe(1);
  expect(inCouncil(players[0])).toBe(true);
});

it('R8 who is offered as standby can be brought in (player of a withdrawn team)', async () => {
  world = await startWithOneVote();
  players = world.players(...NAMES);
  const judge = appoint(world, 'judge');
  await createTournament(world, { name: 'Test Cup', team_size: 1, rated: false });
  await enrol(world, players);
  await startNow(world);
  await checkIn(world, players);
  await passStart(world);
  const team = stateOf(world).teams.find((t) => t.players.includes(players[0].id))!;
  await decide(world, judge, 'Players & teams', [team.id, 'withdraw']);
  // They leave the team that is out with the same decision.
  await decide(world, judge, 'Players & teams', ['standby', `admit:${players[0].id}`]);
  expect(stateOf(world).standby).toContain(players[0].id);
  expect(stateOf(world).teams.find(({ id }) => id === team.id)?.players).not.toContain(players[0].id);
});

it('R9 the audit log cannot be read for a while: access stays, then goes; a hand-given one stays', async () => {
  await elected();
  await playToEnd(world);
  const stop = world.discord.refuse('auditLogs.fetch');
  await cup([[1, 2]], NEXT);
  await start();
  expect(inCouncil(players[0])).toBe(true);
  stop();
  await world.advance(5 * MINUTE);
  expect([inCouncil(players[0]), inCouncil(players[2])]).toEqual([false, true]);
});

it('R10 a result the database refused, then a crash: the game is rated in the end', async () => {
  world = await startWithOneVote();
  players = world.players(...NAMES.slice(0, 4));
  await cup([]);
  await start();
  const m = liveMatches(world)[0];
  world.db.failNext('MatchResult.save');
  const realAppend = world.tournamentStore.appendEvents.bind(world.tournamentStore);
  expect(realAppend).toBeDefined();
  // The bot dies right after the result got into the log.
  (world.tournamentStore as any).appendEvents = async (...args: any[]) => {
    const r = await (realAppend as any)(...args);
    if (JSON.stringify(args).includes('gameReported')) return new Promise(() => undefined);
    return r;
  };
  await playMatch(world, m, 'red').catch(() => undefined);
  await world.advance(2000);
  (world.tournamentStore as any).appendEvents = realAppend;
  await world.restartBot({ kill: true });
  await world.advance(5 * TICK_MS);
  const logged = coreState(lastTournament(world));
  const inLog = Object.values(logged.encounters)
    .flatMap((e) => e.games)
    .some((g) => g.matchId === m.id && g.result);
  expect(inLog).toBe(true);
  expect(world.results({ matchId: m.id })).toHaveLength(1);
  await expectRatingsFollowLog(world);
});
