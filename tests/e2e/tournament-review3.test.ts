/** What an independent review of the council console, undo and the voice moves found, one test per finding. */
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { advance } from '../../src/tournament/commands';
import { replay } from '../../src/tournament/reducer';
import {
  appoint,
  auditPosts,
  confirmMenu,
  consoleOf,
  decide,
  expectRatingsFollowLog,
  lastPost,
  openMenu,
  postWith,
  ratingRows,
  stateOf,
  undo,
} from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  activeTournament,
  checkIn,
  CHECKIN_AT,
  CLOSE_MS,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  liveMatches,
  liveMatchOf,
  MINUTE,
  passStart,
  playMatch,
  playToEnd,
  readyMatch,
  roster,
  runTournament,
  START_AT,
  startNow,
  statusMessage,
  storedTournaments,
  TICK_MS,
  coreState,
  voteWinner,
  weeklyChannel,
  service,
} from './tournament_helpers';

const names = (n: number): string[] => Array.from({ length: n }, (_, i) => `p${i + 1}`);
const UNRATED = { options: { rated: false } };
const RATED_ONES = { options: { team_size: 1 } };
let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;

async function begin(count: number, start: Parameters<typeof runTournament>[2] = UNRATED, gamemodes?: any) {
  world = await World.start(gamemodes ? { gamemodes } : {});
  players = world.players(...names(count));
  judge = appoint(world, 'judge');
  deputy = appoint(world, 'deputy');
  await runTournament(world, players, start);
  await world.advance(TICK_MS);
}
async function signUp(count: number) {
  world = await World.start();
  players = world.players(...names(count));
  judge = appoint(world, 'judge');
  deputy = appoint(world, 'deputy');
  await createTournament(world, { name: 'Test Cup', rated: false });
  await enrol(world, players);
}
async function byId(id: string): Promise<InteractionResult> {
  const panel = await deputy.slash('tournament_undo', { in: councilChannel(world), options: { event: id } });
  const done = await confirmMenu(world, deputy, panel);
  if (!done.content.startsWith('✅')) throw new Error(done.content);
  return done;
}
const rows = (): string[] => ratingRows(world);
const expectConsistent = (stored = lastTournament(world)): Promise<void> => expectRatingsFollowLog(world, stored);
const flip = (w: string) => (w === 'A' ? 'B' : 'A');

afterEach(() => world.dispose());

describe('ratings follow the log', () => {
  it('D1 undoing a forced game of a final whose teams are not the top two any more: the final stands', async () => {
    await begin(4, RATED_ONES);
    while (stateOf(world).final === null || liveMatches(world).length === 0) {
      for (const m of liveMatches(world)) await playMatch(world, m, 'red');
      await world.advance(CLOSE_MS + TICK_MS);
    }
    const final = stateOf(world).final!.encounterId;
    await decide(world, judge, 'Matches & results', [final, 'win:1:A']);
    await world.advance(CLOSE_MS);
    const post = postWith(world, 'was set by the council');
    await expectConsistent();
    for (const e of Object.values(stateOf(world).encounters)) {
      if (e.id === final || e.teamB === null) continue;
      await decide(world, judge, 'Matches & results', [e.id, `over:1:${flip(e.games[0].result!.winner)}`]);
      if (consoleOf(world).buttons.some((b) => b.label === 'Warnings')) break;
    }
    expect(consoleOf(world).buttons.some((b) => b.label === 'Warnings')).toBe(true);
    await undo(world, deputy, post);
    // It had a match, so no change in the main stage takes it back.
    expect(stateOf(world).final!.encounterId).toBe(final);
    // Nothing repairs it while the tournament goes on.
    for (let i = 0; i < 10; i++) await world.advance(1000);
    await expectConsistent();
  });

  it('D2 a result changed after the end, while the database fails once', async () => {
    await begin(4, RATED_ONES);
    await playToEnd(world);
    await world.advance(CLOSE_MS);
    const first = Object.values(stateOf(world).encounters)[0];
    world.db.failNext('MatchResult.updateOne');
    await decide(world, judge, 'Matches & results', [first.id, `over:1:${flip(first.games[0].result!.winner)}`]);
    await playToEnd(world);
    await world.advance(10 * TICK_MS);
    await world.restartBot();
    await world.advance(10 * TICK_MS);
    await expectConsistent();
  });

  async function twoTournaments() {
    await begin(4, RATED_ONES);
    await playToEnd(world);
    await world.advance(CLOSE_MS);
    const old = consoleOf(world);
    const id = lastTournament(world).record.id;
    await world.advance(MINUTE);
    await createTournament(world, { name: 'Next Cup' });
    await world.advance(TICK_MS);
    return { old, stored: () => storedTournaments(world).find((t) => t.record.id === id)! };
  }
  async function correct(old: any, stored: any) {
    const first = Object.values(coreState(stored()).encounters)[0];
    let panel = await judge.click(old, 'Matches & results');
    panel = await judge.select(panel.message!, first.id);
    panel = await judge.select(panel.message!, `over:1:${flip(first.games[0].result!.winner)}`);
    return confirmMenu(world, judge, panel);
  }

  it('OK a finished tournament is corrected while another one is active', async () => {
    const { old, stored } = await twoTournaments();
    expect((await correct(old, stored)).content).toMatch(/^✅/);
    await world.advance(TICK_MS);
    expect(stored().record.status).toBe('completed');
    expect(activeTournament(world).record.name).toBe('Next Cup');
    await expectConsistent(stored());
  });

  it('D3 the same, the database fails once: it is repaired by a tick or a restart', async () => {
    const { old, stored } = await twoTournaments();
    world.db.failNext('MatchResult.updateOne');
    expect((await correct(old, stored)).content).toMatch(/^✅/);
    await world.advance(10 * TICK_MS);
    await world.restartBot();
    await world.advance(10 * TICK_MS);
    await expectConsistent(stored());
  });

  it('D3c the same, the bot is killed between the log and the stored results', async () => {
    const { old, stored } = await twoTournaments();
    const first = Object.values(coreState(stored()).encounters)[0];
    let panel = await judge.click(old, 'Matches & results');
    panel = await judge.select(panel.message!, first.id);
    panel = await judge.select(panel.message!, `over:1:${flip(first.games[0].result!.winner)}`);
    const events = stored().events.length;
    const gate = world.db.pause('MatchResult.updateOne');
    void judge.tryClick(panel.message!, 'Confirm').catch(() => undefined);
    await gate.reached;
    expect(stored().events.length).toBe(events + 1);
    (world as any).processExit();
    // The write of the dead process never arrives; the database answers the new one.
    (world.db as any).gates.clear();
    await world.boot();
    await world.advance(10 * TICK_MS);
    await expectConsistent(stored());
  });

  it.each(['nothing', 'the database', 'the weekly channel', 'the bot dies'])(
    'the corrected ranking is posted exactly once, whatever fails first: %s',
    async (what) => {
      const { old, stored } = await twoTournaments();
      const corrections = () => weeklyChannel(world).history.filter((m) => m.content.includes('Corrected ranking of'));
      if (what === 'the database') world.db.failNext('MatchResult.updateOne');
      const stop =
        what === 'the weekly channel' || what === 'the bot dies'
          ? world.discord.refuse('channel.send', (channel) => channel.id === weeklyChannel(world).id)
          : () => undefined;
      expect((await correct(old, stored)).content).toMatch(/^✅/);
      if (what === 'the weekly channel' || what === 'the bot dies') expect(corrections()).toEqual([]);
      if (what === 'the bot dies') await world.restartBot({ kill: true });
      stop();
      await world.advance(10 * TICK_MS);
      await world.restartBot();
      await world.advance(10 * TICK_MS);
      expect(corrections().map((m) => m.content.split('\n')[0])).toEqual([
        expect.stringContaining('Corrected ranking of Test Cup'),
      ]);
      await expectConsistent(stored());
    },
  );

  it('D3d no other tournament is active, the audit post is refused once', async () => {
    await begin(4, RATED_ONES);
    await playToEnd(world);
    await world.advance(CLOSE_MS);
    const first = Object.values(stateOf(world).encounters)[0];
    const stop = world.discord.refuse('channel.send', (c) => c.id === councilChannel(world).id);
    await decide(world, judge, 'Matches & results', [first.id, `over:1:${flip(first.games[0].result!.winner)}`]);
    stop();
    await world.advance(10 * TICK_MS);
    expect(auditPosts(world).some((p) => p.content.includes('changed the result'))).toBe(true);
  });

  it('the audit post of a finished tournament appears while another one is active', async () => {
    const { old, stored } = await twoTournaments();
    await correct(old, stored);
    await world.advance(10 * TICK_MS);
    expect(auditPosts(world).some((p) => p.content.includes('changed the result'))).toBe(true);
  });

  it('D3b its audit post is refused by Discord once: posted later all the same', async () => {
    const { old, stored } = await twoTournaments();
    const stop = world.discord.refuse('channel.send', (c) => c.id === councilChannel(world).id);
    await correct(old, stored);
    stop();
    await world.advance(10 * TICK_MS);
    expect(auditPosts(world).some((p) => p.content.includes('changed the result'))).toBe(true);
  });
});

describe('undo restores what was there', () => {
  it('D4 a standby player who was banned is not brought back by undoing an earlier substitution', async () => {
    await begin(14, { options: { rated: false, team_size: 3 } });
    const team = stateOf(world).teams[0];
    const [out] = team.players;
    const [s1] = stateOf(world).standby;
    await decide(world, judge, 'Players & teams', [team.id, `p:${out}`, `sub:${s1}`]);
    const first = lastPost(world);
    await decide(world, judge, 'Players & teams', [team.id, `p:${s1}`, 'remove:banned']);
    await undo(world, deputy, first);
    const state = stateOf(world);
    expect([...state.standby, ...state.teams.flatMap((t) => t.players)]).not.toContain(s1);
  });

  it('D4b nor one who withdrew by themselves', async () => {
    await begin(14, { options: { rated: false, team_size: 3 } });
    const team = stateOf(world).teams[0];
    const [out] = team.players;
    const s1 = world.playerById(stateOf(world).standby[0]);
    await decide(world, judge, 'Players & teams', [team.id, `p:${out}`, `sub:${s1.id}`]);
    const first = lastPost(world);
    const asked = await s1.click(statusMessage(world), 'Withdraw');
    await s1.click(asked.message!, 'Yes, withdraw me');
    await world.advance(MESSAGE_UPDATE_MS);
    await undo(world, deputy, first);
    const state = stateOf(world);
    expect([...state.standby, ...state.teams.flatMap((t) => t.players)]).not.toContain(s1.id);
  });

  it('D5 two moves of the start, both undone, oldest first', async () => {
    await signUp(4);
    await decide(world, judge, 'Postpone the start', ['=+30']);
    await decide(world, judge, 'Postpone the start', ['=+30']);
    expect(activeTournament(world).meta.startAt).toBe(START_AT + 60 * MINUTE);
    await byId('m1');
    await byId('m2');
    expect(activeTournament(world).meta.startAt).toBe(START_AT);
  });

  it('D6 a removal and a re-admission, both undone, oldest first', async () => {
    await signUp(8);
    const before = roster(world);
    await decide(world, judge, 'Players & teams', [players[0].id, 'banned']);
    await decide(world, judge, 'Players & teams', [players[0].id]);
    await byId('m1');
    await byId('m2');
    expect(roster(world)).toEqual(before);
  });

  it('D7 /tournament_start_now undone: nobody is checked in for next week', async () => {
    await signUp(8);
    await startNow(world);
    await checkIn(world, players);
    await undo(world, deputy, postWith(world, 'moved the start'));
    expect(activeTournament(world).meta).toMatchObject({ startAt: START_AT, phase: 'registration' });
    await world.advance(CHECKIN_AT + MINUTE - Date.now());
    expect(activeTournament(world).meta.phase).toBe('checkin');
    expect(Object.values(activeTournament(world).meta.enrolments).filter((e) => e.checkedInAt != null)).toEqual([]);
  });

  it('D8 a player removed before the start can be brought in after it (the text points to Players & teams)', async () => {
    await signUp(9);
    await decide(world, judge, 'Players & teams', [players[8].id, 'banned']);
    const post = lastPost(world);
    await startNow(world);
    await checkIn(world, players.slice(0, 8));
    await passStart(world);
    const refused = await judge.click(post, 'Undo');
    expect(refused.content).toContain('Players & teams');
    const offered: string[] = [];
    const top = await openMenu(world, judge, 'Players & teams');
    for (const { value } of top.message!.selects[0].options) {
      const panel = await openMenu(world, judge, 'Players & teams', value);
      offered.push(...panel.message!.selects[0].options.map((o) => o.value));
    }
    expect(offered.some((value) => value.includes(players[8].id))).toBe(true);
  });

  it('D9 a decided game is not lost by a cancellation that is undone', async () => {
    await begin(8);
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const panel = await openMenu(world, judge, 'Cancel the tournament');
    const form = await judge.click(panel.message!, 'Confirm…');
    // The match has its result and is still telling its channel, as in any real cancel at the wrong moment.
    const gate = world.discord.pause('channel.send');
    const voters = match.players.map((p) => p.tryClickIn(match.channel, 'Red Wins'));
    await gate.reached;
    expect(match.doc().state === 'completed' || world.results({ matchId: match.id }).length === 1).toBe(true);
    const cancelling = judge.trySubmit(form, { reason: 'oops' });
    await world.settle();
    gate.release();
    await Promise.all([...voters, cancelling]);
    await world.advance(CLOSE_MS + 2 * TICK_MS);
    expect(lastTournament(world).record.status).toBe('cancelled');
    await undo(world, deputy, postWith(world, 'cancelled the tournament'));
    expect(stateOf(world).encounters[match.encounterId].games[0]?.result?.winner).toBe('A');
  });

  it('forfeit in round 1 undone while round 2 runs: nobody forfeits for being busy, and it is played', async () => {
    await begin(8);
    const [match, other] = liveMatches(world);
    await decide(world, judge, 'Matches & results', [match.encounterId, 'forfeit:A']);
    const post = lastPost(world);
    await playMatch(world, other, 'red');
    for (let i = 0; i < 30 && stateOf(world).rounds.length < 2; i++) await world.advance(TICK_MS);
    for (let i = 0; i < 30 && liveMatches(world).length === 0; i++) await world.advance(TICK_MS);
    for (const m of liveMatches(world)) await readyMatch(world, m);
    await undo(world, deputy, post);
    await world.advance(12 * MINUTE);
    expect(stateOf(world).noShows).toEqual([]);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    expect(stateOf(world).encounters[match.encounterId].forfeit).toBeNull();
  });
});

describe('the console keeps working', () => {
  it('D10 a team from which the same player was removed twice can still be opened', async () => {
    await begin(9);
    const team = stateOf(world).teams[0];
    const [out] = team.players;
    await decide(world, judge, 'Players & teams', [team.id, `p:${out}`, 'remove:noshow']);
    await decide(world, judge, 'Players & teams', [team.id, `back:${out}`]);
    await decide(world, judge, 'Players & teams', [team.id, `p:${out}`, 'remove:noshow']);
    const panel = await judge.click(consoleOf(world), 'Players & teams');
    const opened = await judge.trySelect(panel.message!, team.id);
    expect(world.logs.error).toEqual([]);
    expect(opened.message?.selects[0]?.options.some((o) => ['withdraw', 'reinstate'].includes(o.value))).toBe(true);
  });

  it('H1 (hardening) one request to the council channel that never returns does not end the audit log', async () => {
    await begin(8);
    const channel: any = councilChannel(world);
    const real = channel.messages.fetch;
    let hung = 0;
    channel.messages.fetch = (...args: any[]) =>
      hung++ === 0 ? new Promise(() => undefined) : real.apply(channel.messages, args);
    await decide(world, judge, 'Pause');
    for (let i = 0; i < 20; i++) await world.advance(MINUTE);
    expect(hung).toBeGreaterThan(0);
    expect(auditPosts(world).some((p) => p.content.includes('paused the tournament'))).toBe(true);
  });

  it('D12 "start again" that loses the race against the last vote does not claim a new match', async () => {
    await begin(8);
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const panel = await openMenu(world, judge, 'Matches & results', match.encounterId, 'restart');
    // Somebody else holds the lock for a moment (a tick that waits for Discord) while the last vote comes in.
    let free!: () => void;
    const holding = (service(world) as any).lock.runExclusive(() => new Promise<void>((resolve) => (free = resolve)));
    const restarting = judge.tryClick(panel.message!, 'Confirm');
    await world.settle();
    await voteWinner(world, match, 'red');
    free();
    await holding;
    const answer = await restarting;
    await world.advance(CLOSE_MS + TICK_MS);
    expect(stateOf(world).encounters[match.encounterId].games[0]?.result?.winner).toBe('A');
    expect(answer.content).not.toMatch(/^✅/);
  });
});

describe('what the players see', () => {
  it('D13 the "Reason (for the council)" of a forced result is not posted to the players, nor does it ping', async () => {
    await begin(8);
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    await decide(world, judge, 'Matches & results', [match.encounterId, 'win:1:A'], {
      reason: 'p3 reported p1 for cheating @everyone',
    });
    expect(match.channel.history.map((m) => m.content).join('\n')).not.toContain('reported p1');
  });
});

describe('voice', () => {
  const BEST_OF_3 = [{ ...TEST_GAMEMODES[0], tournament: { settings: { base: { bestOf: 3 } } } }];
  const bot = () => world.discord.guild.voiceMoves.filter((m) => m.by === 'bot').length;
  const where = () => world.discord.guild.voiceStates.cache.get(players[0].id)?.channelId ?? null;

  it('D14 autoMoveVoice off means no moves, also out of channels kept between two games', async () => {
    await begin(8, UNRATED, BEST_OF_3);
    await players[0].joinVoice(world.voiceChannel('Weekly Lounge'));
    await world.settle();
    const match = liveMatchOf(world, players[0]);
    const team = where();
    expect(team).not.toBe(world.voiceChannel('Weekly Lounge').id);
    await readyMatch(world, match);
    // Game 2 cannot be set up for now: the match category is gone and Discord refuses a new one.
    const stop = world.discord.refuse('channels.create');
    await voteWinner(world, match, 'red');
    const runner: any = (service(world) as any).runner ?? (service(world) as any).getRunner?.();
    world.discord.deleteChannelManually((match.channel as any).parent);
    for (let i = 0; i < 60 && runner.keptVoice.size === 0; i++) await world.advance(500);
    expect(runner.keptVoice.size).toBe(1);
    expect(where()).toBe(team);
    await decide(world, judge, 'Settings', ['base', 'autoMoveVoice', 'off']);
    const before = bot();
    await world.advance(3 * MINUTE);
    stop();
    expect(bot()).toBe(before);
  });

  it('D15 game 2 fails to be created once: its players are not left behind in the old voice channel', async () => {
    await begin(8, UNRATED, BEST_OF_3);
    await players[0].joinVoice(world.voiceChannel('Weekly Lounge'));
    await world.settle();
    const match = liveMatchOf(world, players[0]);
    await readyMatch(world, match);
    await voteWinner(world, match, 'red');
    const stop = world.discord.refuse('channels.create');
    await world.advance(CLOSE_MS + 5000);
    stop();
    for (let i = 0; i < 10; i++) await world.advance(TICK_MS);
    const next = liveMatchOf(world, players[0]);
    expect(next.id).not.toBe(match.id);
    const doc: any = next.doc();
    expect([doc.discordVoiceChannel1Id, doc.discordVoiceChannel2Id]).toContain(where());
  });
});

it('gap: Swiss, an override changes a pairing that is still to come', async () => {
  await begin(12, { options: { rated: false, team_size: 1 } });
  for (const m of liveMatches(world)) await playMatch(world, m, 'red');
  await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
  expect(stateOf(world).rounds).toHaveLength(2);
  await decide(world, judge, 'Matches & results', ['R1 M1', 'over:1:B']);
  await decide(world, judge, 'Matches & results', ['R1 M2', 'over:1:B']);
  for (let i = 0; i < 60 && stateOf(world).rounds.length < 3; i++) {
    for (const m of liveMatches(world)) await playMatch(world, m, 'red');
    await world.advance(TICK_MS);
  }
  const { record, events } = lastTournament(world);
  const third = events.findIndex((e) => e.type === 'roundPaired' && e.round === 3);
  const pairs = (log: typeof events) => {
    const result = advance(replay(record.config, log), { now: 0, actor: 'system', role: 'system' });
    const e = result.ok ? result.events[0] : null;
    return e?.type === 'roundPaired' ? e.encounters.map((x) => [x.teamA, x.teamB]) : [];
  };
  const actual = events[third];
  const upTo = events.slice(0, third);
  expect(actual.type === 'roundPaired' && actual.encounters.map((x) => [x.teamA, x.teamB])).toEqual(pairs(upTo));
  expect(pairs(upTo.filter((e) => e.type !== 'gameOverridden'))).not.toEqual(pairs(upTo));
});

describe('what the bot records by itself can be undone like any decision', () => {
  it('a no-show, when the council decides about late players', async () => {
    const [duel, ...rest] = TEST_GAMEMODES;
    const waits = { ...duel, tournament: { settings: { base: { extra: { onReadyTimeout: 'council' as const } } } } };
    await begin(8, UNRATED, [waits, ...rest]);
    const [match, other] = liveMatches(world);
    await readyMatch(world, other);
    const late = match.red;
    for (const player of match.blue) await player.clickIn(match.channel, 'Ready Up!');
    await world.advance(6 * MINUTE);
    expect(
      stateOf(world)
        .noShows.map((noShow) => noShow.playerId)
        .sort(),
    ).toEqual(late.map((player) => player.id).sort());
    // One decision for both of them.
    await undo(world, deputy, postWith(world, `<#${match.channel.id}>`));
    expect(stateOf(world).noShows).toEqual([]);
    // Taken back stays taken back: no later tick records it again.
    await world.advance(5 * TICK_MS);
    expect(stateOf(world).noShows).toEqual([]);
    expect(match.doc().state).toBe('ready_up');
  });

  it('results found after a crash: each is a decision of its own', async () => {
    await begin(8, {});
    const [first, second] = liveMatches(world);
    for (const match of [first, second]) await readyMatch(world, match);
    world.tournamentStore.pause('appendEvents');
    for (const match of [first, second]) {
      void world
        .admin()
        .trySlash('match_force_result', {
          in: councilChannel(world),
          options: { match: match.id.slice(0, 8), team: 'red', reason: 'agreed' },
        })
        .catch(() => undefined);
      await world.settle();
    }
    expect(world.results().length).toBe(2);
    await world.restartBot({ kill: true });
    await world.advance(2 * TICK_MS);
    const resultOf = (encounterId: string) => stateOf(world).encounters[encounterId].games[0]?.result?.winner;
    expect([first, second].map((match) => resultOf(match.encounterId))).toEqual(['A', 'A']);
    const event = stateOf(world).events.find(
      (candidate) => candidate.type === 'gameReported' && candidate.encounterId === first.encounterId,
    )!;
    await byId(event.id);
    expect([first, second].map((match) => resultOf(match.encounterId))).toEqual([undefined, 'A']);
    await expectConsistent();
  });
});
