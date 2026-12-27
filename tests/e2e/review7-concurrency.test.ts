import { World } from '../emulator';
import { appoint, consoleOf, openMenu } from './council_helpers';
import { findMatch, joinQueue, matchOf, MESSAGE_UPDATE_MS, readyUp, startMatch } from './helpers';
import { bad, crowd, slow, together, say as report } from './review7_support';
import {
  GRACE_MS,
  activeTournament,
  checkIn,
  createTournament,
  enrol,
  lastTournament,
  liveMatches,
  MINUTE,
  passStart,
  runTournament,
  startNow,
  statusMessage,
  START_NOW_MINUTES,
  TICK_MS,
  weeklyChannel,
  service,
} from './tournament_helpers';
import { cycle, pick, pollMessage, pollOf, weeklyGamemodes, passClose, POLL_CLOSE, advanceTo } from './weekly_helpers';

let world: World;
afterEach(async () => world?.dispose());

describe('defects', () => {
  test('C1a /queue_disable with a slow database is acknowledged in time', async () => {
    world = await World.start();
    const queue = world.channel('duel-2v2');
    await joinQueue(queue, crowd(world, 3));
    slow(world, 1100, /^Player\./);
    const { results } = await together(world, [() => world.admin().trySlash('queue_disable', { in: queue })]);
    report('C1a', { ack: results[0].acknowledged, text: results[0].text });
    expect(bad(results)).toEqual([]);
  });

  test('C1b /queue_unban with a slow database is acknowledged in time', async () => {
    world = await World.start();
    const match = await findMatch(world, 'duel-1v1', ['a', 'b']);
    await match.players[0].clickIn(match.channel, 'Ready Up!');
    await world.advance(4 * MINUTE);
    slow(world, 3100, /^Player\./);
    const { results } = await together(world, [
      () =>
        world
          .admin()
          .trySlash('queue_unban', { in: world.channel('duel-2v2'), options: { user: match.players[1].id } }),
    ]);
    report('C1b', {
      ack: results[0].acknowledged,
      blockedUntil: world.playerDoc(match.players[1])?.queueBlockedUntil ?? null,
    });
    expect(bad(results)).toEqual([]);
  });

  test('C2 nobody is in a queue that was disabled while they joined', async () => {
    world = await World.start();
    const queue = world.channel('duel-2v2');
    const [p] = crowd(world, 1);
    const gate = world.db.pause('Player.findOne');
    const join = p.clickIn(queue, 'Join Queue');
    await world.settle();
    await world.admin().slash('queue_disable', { in: queue });
    gate.release();
    const joined = await join;
    await world.advance(MESSAGE_UPDATE_MS);
    report('C2', { answer: joined.text, queues: world.playerDoc(p)?.currentQueues });
    expect(joined.text).not.toContain('You joined');
    expect(world.playerDoc(p)?.currentQueues ?? []).toEqual([]);
  });

  test('C3a a doubled "Back" in a council menu goes back one step', async () => {
    world = await World.start();
    const players = crowd(world, 8);
    await runTournament(world, players, { options: { team_size: 2 } });
    const member = appoint(world, 'council');
    const first = await openMenu(world, member, 'Players & teams');
    const team = first.message!.components.flatMap((r: any) => r.components).find((c: any) => c.options);
    const inTeam = await member.select(first.message!, team.options[0].label);
    const inPlayer = await member.select(inTeam.message!, /…$/);
    const before = inPlayer.text;
    const inTeamText = inTeam.text;
    const back = inPlayer.message!.buttons.find((c: any) => /Back/.test(c.label ?? ''))!.customId!;
    slow(world, 200, /load/);
    const { results } = await together(world, [
      () => member.sendClick(inPlayer.message!, back),
      () => member.sendClick(inPlayer.message!, back),
    ]);
    await world.advance(2000);
    const shown = results.map((r) => ({
      ack: r.acknowledged,
      by: r.interaction.acknowledgedBy,
      text: r.interaction.response?.text.slice(0, 90),
    }));
    report('C3a', {
      first: first.text.slice(0, 60),
      inTeamText,
      before: before.slice(0, 60),
      shown,
      now: inPlayer.message!.text.slice(0, 90),
    });
    expect(inPlayer.message!.text).not.toMatch(/which team/);
  });

  test('C4 a check-in clicked before the start counts although the storage is slow', async () => {
    world = await World.start();
    const players = crowd(world, 20);
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    await startNow(world);
    const start = activeTournament(world).meta.startAt;
    await world.advance(start - Date.now() - 2000);
    slow(world, 100, /updateMeta|load/);
    const clickedAt = Date.now();
    const { results, tookMs } = await together(
      world,
      players.map((p) => () => p.click(statusMessage(world), 'Check in')),
    );
    const refused = results.filter((r) => !/checked in/i.test(r.text) || /closed|over/i.test(r.text));
    report('C4', {
      secondsBeforeStart: (start - clickedAt) / 1000,
      tookMs,
      refused: refused.length,
      sample: refused[0]?.text,
    });
    expect(refused.map((r) => r.text)).toEqual([]);
  });

  test('C4b a poll vote clicked before the close counts although the storage is slow', async () => {
    world = await World.start({ gamemodes: weeklyGamemodes() });
    const players = crowd(world, 20);
    await advanceTo(world, pollOf(world).closesAt - 2000);
    slow(world, 120, /Gamemode/);
    const { results } = await together(
      world,
      players.map((p) => () => pick(world, p, 1)),
    );
    const refused = results.filter((r) => /closed|over/i.test(r.text));
    report('C4b', { refused: refused.length, of: 20, sample: refused[0]?.text });
    expect(refused.map((r) => r.text)).toEqual([]);
  });

  test('C5 buttons pressed during the shutdown get an answer', async () => {
    world = await World.start();
    const players = crowd(world, 4);
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    const message = statusMessage(world);
    const queue = world.channel('duel-2v2');
    // something keeps the shutdown busy for a while
    const gate = world.tournamentStore.pause('updateMeta');
    const hanging = players[0].tryClick(message, 'Enrol');
    await world.settle();
    const down = world.bot!.shutdown();
    await world.settle();
    const late = players[1].tryClick(message, 'Enrol', { force: true });
    const lateQueue = players[2].tryClickIn(queue, 'Join Queue', { force: true });
    await world.advance(500);
    gate.release();
    const results = await world.drive(Promise.all([hanging, late, lateQueue]));
    await world.drive(down);
    report(
      'C5',
      results.map((r) => ({ ack: r.acknowledged, thinking: r.thinking, text: r.text })),
    );
    expect(bad(results)).toEqual([]);
  });

  test('C6 "Show Rank" says that it failed when the database fails', async () => {
    world = await World.start();
    const match = await startMatch(world, 'duel-1v1', ['a', 'b']);
    for (const p of match.players) await p.tryClickIn(match.channel, 'Red Wins');
    await world.advance(15_000);
    const board = world.channel(/leaderboard/);
    const good = await match.red[0].clickIn(board, /rank/i);
    for (const op of ['aggregate', 'find', 'findOne']) world.db.failNext(`Rating.${op}`);
    const reply = await match.red[0].tryClickIn(board, /rank/i);
    report('C6', { good: good.text, whenFailing: reply.text });
    expect(good.text).not.toMatch(/haven't|not played/i);
    expect(reply.text).not.toMatch(/haven't played|not played/i);
  });

  test('C7 a queue message that somebody deleted comes back', async () => {
    world = await World.start();
    const queue = world.channel('duel-2v2');
    world.discord.deleteMessageManually(queue.history[queue.history.length - 1]);
    const [p] = crowd(world, 1);
    await world.admin().slash('queue_disable', { in: queue });
    await world.admin().slash('queue_enable', { in: queue });
    await world.advance(60 * MINUTE);
    const alive = queue.history.filter((m) => !m.deleted);
    report('C7', { messages: alive.length });
    expect(alive.length).toBeGreaterThan(0);
  });

  test('C8 a very long map pool does not stop matchmaking', async () => {
    world = await World.start();
    const queue = world.channel('duel-1v1');
    const answers: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await world
        .admin()
        .trySlash('queue_map_add', { in: queue, options: { map: `map${i}_`.padEnd(1500, 'x') } });
      answers.push(r.text.slice(0, 90));
    }
    const players = crowd(world, 2);
    const joins = [];
    for (const p of players) joins.push(await p.tryClickIn(queue, 'Join Queue'));
    await world.advance(5000);
    report('C8', {
      answers,
      joins: joins.map((j) => ({ t: j.text, f: j.followUps.map((m) => m.content) })),
      matches: world.matches().length,
    });
    expect(world.matches()).toHaveLength(1);
  });
});

describe('acknowledgement refused by Discord', () => {
  test('a click whose acknowledgement fails (10062) changes nothing and does not crash', async () => {
    world = await World.start();
    const [a, b] = crowd(world, 2);
    const queue = world.channel('duel-2v2');
    const stop = world.discord.refuse('interaction.deferReply');
    await createTournament(world, { name: 'x' }).catch(() => undefined);
    const r = await a.tryClickIn(queue, 'Join Queue');
    stop();
    await createTournament(world, { name: 'Test Cup' });
    const stop2 = world.discord.refuse('interaction.deferReply');
    const e = await b.tryClick(statusMessage(world), 'Enrol');
    stop2();
    report('ack refused', {
      queue: world.playerDoc(a)?.currentQueues,
      enrolments: Object.keys(activeTournament(world).meta.enrolments).length,
      errors: [r.errors.length, e.errors.length],
    });
    expect(r.errors.concat(e.errors)).toEqual([]);
  });

  test('buttons pressed after a crash, before the gamemodes are up, get an answer', async () => {
    world = await World.start();
    const [a] = crowd(world, 1);
    await world.killBot();
    const gate = world.db.pause('Match.find');
    const boot = world.boot();
    await world.settle();
    await world.settle();
    const r = await a.tryClickIn(world.channel('duel-2v2'), 'Join Queue', { force: true });
    const board = await a.tryClickIn(world.channel(/leaderboard/), /rank/i, { force: true });
    gate.release();
    await world.drive(boot);
    report(
      'during boot',
      [r, board].map((x) => ({ delivered: x.delivered, ack: x.acknowledged })),
    );
    expect([r, board].map((x) => x.acknowledged)).toEqual([true, true]);
  });

  test('two confirmations of the same council decision carry it out once', async () => {
    world = await World.start();
    await runTournament(world, crowd(world, 4), { options: { team_size: 1 } });
    const member = appoint(world, 'council');
    const panel = await member.click(consoleOf(world), 'Pause');
    const ok = panel.message!.buttons.find((b: any) => /Confirm$/.test(b.label))!;
    slow(world, 100);
    const { results } = await together(world, [
      () => member.sendClick(panel.message!, ok.customId!),
      () => member.sendClick(panel.message!, ok.customId!),
    ]);
    report(
      'double confirm',
      results.map((r) => r.text.slice(0, 80)),
    );
    expect(lastTournament(world).events.filter((e) => /pause/i.test(e.type))).toHaveLength(1);
  });
});

describe('probes: 50 players in the same instant, every storage call takes 30 ms', () => {
  const N = 50;
  test('Join Queue / Leave Queue, one player five times', async () => {
    world = await World.start();
    const queue = world.channel('duel-2v2');
    const players = crowd(world, N);
    slow(world, 30);
    const { results, tookMs } = await together(
      world,
      players.map((p) => () => p.clickIn(queue, 'Join Queue')),
      300_000,
    );
    await world.advance(10_000);
    report('P join', { tookMs, matches: world.matches().length, bad: bad(results).length });
    expect(bad(results)).toEqual([]);
    const inMatches = world.matches().flatMap((m) => m.players);
    expect(new Set(inMatches).size).toBe(inMatches.length);
    expect(world.matches()).toHaveLength(12);
    const rest = players.filter((p) => !inMatches.includes(p.id));
    const many = await together(
      world,
      [0, 1, 2, 3, 4].map((i) => () => rest[0].clickIn(queue, i % 2 ? 'Join Queue' : 'Leave Queue')),
    );
    report(
      'P five clicks',
      many.results.map((r) => r.text),
    );
    expect(bad(many.results)).toEqual([]);
  });

  test('ready-up at the same instant and at the timeout', async () => {
    world = await World.start();
    const match = await findMatch(world, 'duel-2v2', ['a', 'b', 'c', 'd']);
    slow(world, 30);
    const { results } = await together(
      world,
      match.players.flatMap((p) => [0, 1].map(() => () => p.clickIn(match.channel, 'Ready Up!'))),
    );
    await world.advance(2000);
    expect(bad(results)).toEqual([]);
    expect(match.doc().state).toBe('in_progress');
    const votes = await together(
      world,
      match.players.flatMap((p) => ['Red Wins', 'Blue Wins'].map((b) => () => p.clickIn(match.channel, b))),
    );
    report(
      'P votes',
      votes.results.map((r) => r.text),
    );
    expect(bad(votes.results)).toEqual([]);
    await world.advance(20_000);
    expect(world.results()).toHaveLength(1);
  });

  test('Enrol, Check in, during ticks', async () => {
    world = await World.start();
    const players = crowd(world, N);
    await createTournament(world, { name: 'Test Cup', team_size: 2 });
    slow(world, 30);
    const e = await together(
      world,
      players.map((p) => () => p.click(statusMessage(world), 'Enrol')),
      300_000,
    );
    report('P enrol', { tookMs: e.tookMs, bad: bad(e.results).length });
    expect(bad(e.results)).toEqual([]);
    expect(Object.keys(activeTournament(world).meta.enrolments)).toHaveLength(N);
    await world.drive(startNow(world), 60_000);
    await world.advance(2000);
    const c = await together(
      world,
      players.map((p) => () => p.click(statusMessage(world), 'Check in')),
      300_000,
    );
    report('P checkin', { tookMs: c.tookMs, bad: bad(c.results).length });
    expect(bad(c.results)).toEqual([]);
    expect(
      Object.values(activeTournament(world).meta.enrolments).filter((x: any) => x.checkedInAt != null),
    ).toHaveLength(N);
    await world.advance(START_NOW_MINUTES * MINUTE + GRACE_MS + 2 * TICK_MS);
    // while the matches are made
    const d = await together(
      world,
      players.map((p) => () => p.click(statusMessage(world), 'My match')),
      300_000,
    );
    report('P my match', { tookMs: d.tookMs, bad: bad(d.results).slice(0, 3), live: liveMatches(world).length });
    expect(bad(d.results)).toEqual([]);
    const drops = await together(
      world,
      players.map((p) => () => p.click(statusMessage(world), 'Withdraw')),
      300_000,
    );
    report('P withdraw question', { tookMs: drops.tookMs, bad: bad(drops.results).length });
    const yes = await together(
      world,
      drops.results.flatMap((r) => {
        const b = r.message!.buttons[0];
        return b ? [() => world.playerById(r.interaction.user.id).tryClick(r.message!, b.label as any)] : [];
      }),
      600_000,
    );
    report('P withdraw all', {
      tookMs: yes.tookMs,
      bad: bad(yes.results).length,
      texts: [...new Set(yes.results.map((r) => r.text.slice(0, 90)))].slice(0, 5),
    });
    expect(bad(yes.results)).toEqual([]);
  });

  test('poll votes', async () => {
    world = await World.start({ gamemodes: weeklyGamemodes() });
    const players = crowd(world, N);
    slow(world, 30);
    const { results, tookMs } = await together(
      world,
      players.map((p) => () => pick(world, p, 0, 1)),
      300_000,
    );
    report('P poll', { tookMs, bad: bad(results).length, first: results[0].text.slice(0, 200) });
    expect(bad(results)).toEqual([]);
  });

  test('clicks while the tick waits for Discord (creating match channels)', async () => {
    world = await World.start();
    const players = crowd(world, 8);
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    await startNow(world);
    await checkIn(world, players);
    const gate = world.discord.pause('channels.create');
    await world.advance(START_NOW_MINUTES * MINUTE + GRACE_MS + TICK_MS);
    const late = crowd(world, 1, 'late')[0];
    const click = late.tryClick(statusMessage(world), 'Enrol');
    const change = players[0].tryClick(statusMessage(world), 'Undo check-in');
    let answered = 0;
    void click.then(() => answered++);
    void change.then(() => answered++);
    await world.advance(60_000);
    report('P tick blocked for 60 s: answered', answered);
    gate.release();
    const results = await world.drive(Promise.all([click, change]));
    report(
      'P tick released',
      results.map((r) => ({ ack: r.acknowledged, t: r.text.slice(0, 120) })),
    );
    expect(bad(results)).toEqual([]);
  });
});
