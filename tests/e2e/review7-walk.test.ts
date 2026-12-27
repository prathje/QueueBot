/** Review 7: walks every surface with extreme data; everything shown goes through Walk.check and into samples/. */
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, consoleOf, decide } from './council_helpers';
import { findMatch, joinQueue, matchOf, startMatch } from './helpers';
import { NASTY, Walk } from './review7_walk';
import { say } from './review7_support';
import {
  checkIn,
  councilChannel,
  createTournament,
  enrol,
  HOUR,
  lastTournament,
  liveMatches,
  MINUTE,
  passStart,
  playMatch,
  startNow,
  statusMessage,
  weeklyChannel,
} from './tournament_helpers';
import { closePoll, pick, pollConsole, pollMessage, pollOf, weeklyGamemodes, advanceTo } from './weekly_helpers';

let world: World;
let walk: Walk;
afterEach(async () => {
  walk?.finish();
  await world?.dispose();
});

const nameOf = (i: number): string => (i < NASTY.length ? NASTY[i] : `${NASTY[i % NASTY.length]}${i}`.slice(0, 32));
const people = (count: number): ScriptedPlayer[] =>
  Array.from({ length: count }, (_, i) => world.player(`user${i}`, { globalName: nameOf(i) }));

/** Opens every option of every menu below a panel, two or three picks deep, without confirming anything. */
async function crawl(
  who: ScriptedPlayer,
  open: () => Promise<InteractionResult>,
  label: string,
  depth = 3,
): Promise<number> {
  let visited = 0;
  const shapes = new Set<string>();
  const go = async (path: string[]): Promise<void> => {
    let panel = await open();
    for (const value of path) {
      if (!panel.message) return;
      const menu = panel.message.selects[0];
      if (value.startsWith('b:')) {
        const b = panel.message.buttons.find(
          (x) => x.customId.replace(/\.\d+(?=\.|$)/g, '') === value.slice(2) || x.label === value.slice(2),
        );
        if (!b) return;
        panel = await who.sendClick(panel.message, b.customId);
      } else if (menu) panel = await who.sendSelect(panel.message, menu.customId, [value]);
    }
    visited++;
    if (visited > 260 || path.length >= depth || !panel.message) return;
    walk.surface = label;
    const values = panel.message.selects[0]?.options ?? [];
    for (const option of values) {
      const shape = `${path.length}:${path[0]?.replace(/[\d]+/g, '') ?? ''}:${option.value.replace(/[0-9a-f-]{8,}|\d+/g, '#')}:${option.label.replace(/\d+/g, '').slice(0, 18)}`;
      if (shapes.has(shape) && !/^page/.test(option.value)) continue;
      shapes.add(shape);
      await go([...path, option.value]);
    }
    for (const b of panel.message.buttons) {
      if (!/^Enter|^Confirm with|^Next|older|newer|page/i.test(b.label)) continue;
      const shape = `${path.length}:${path.join('/').replace(/\d+/g, '#')}:${b.label}`;
      if (shapes.has(shape)) continue;
      shapes.add(shape);
      await go([...path, `b:${b.label}`]);
    }
  };
  await go([]);
  return visited;
}

const finishChecks = (name: string) => {
  walk.finish();
  say(`${name}: messages`, walk.count);
  say(`${name}: code block widths`, [...walk.widths]);
  say(`${name}: problems`, `\n${walk.summary()}`);
  expect(Object.fromEntries([...walk.problems].map(([k, v]) => [k, v.size]))).toEqual({});
};

test('queues, matches, leaderboard, commands', async () => {
  walk = new Walk(
    'a',
    'the "duel" test gamemode; players with extreme display names; maps with underscores; reasons of 900 characters',
  );
  world = await World.start({
    resultsWebhookUrl: 'http://results.example/hook',
    gamemodes: TEST_GAMEMODES.map((g) => ({
      ...g,
      queues: g.queues.map((q) => ({ ...q, mapPool: ['ctf_a_b', 'ctf_infiltrate', '*star*', 'dm1'] })),
    })),
  });
  const all = people(16);
  const admin = world.admin();
  const q = world.channel('duel-2v2');
  walk.surface = 'queue embed and answers';
  await joinQueue(q, all.slice(0, 3));
  await world.advance(2000);
  await all[0].tryClickIn(q, 'Join Queue');
  await all[1].tryClickIn(q, 'Leave Queue');
  await all[1].tryClickIn(q, 'Leave Queue');
  for (const label of ['ping_role_add', 'ping_role_remove']) {
    await all[0].tryClickIn(q, new RegExp(label));
    await all[0].tryClickIn(q, new RegExp(label));
  }
  await joinQueue(q, [all[1], all[3]]);
  await world.advance(2000);
  walk.surface = 'match, votes, result';
  const m = matchOf(world, all[0]);
  for (const p of m.players) await p.clickIn(m.channel, 'Ready Up!');
  await world.advance(2000);
  for (const p of m.players) {
    await p.tryClickIn(m.channel, 'Red Wins').catch(() => undefined);
    await p.tryClickIn(m.channel, /autojoin/).catch(() => undefined);
  }
  await world.advance(20_000);
  walk.surface = 'ready timeout and bans';
  await world.admin().slash('queue_set_map_selection', { in: q, options: { mode: 'ban' } });
  await joinQueue(q, all.slice(4, 8));
  const late = matchOf(world, all[4]);
  await all[4].clickIn(late.channel, 'Ready Up!');
  await world.advance(4 * MINUTE);
  await all[5].tryClickIn(q, 'Join Queue');
  walk.surface = 'map ban and map vote';
  for (const [mode, group] of [
    ['ban', all.slice(8, 12)],
    ['vote', all.slice(12, 16)],
  ] as const) {
    await world.admin().slash('queue_set_map_selection', { in: q, options: { mode } });
    await joinQueue(q, group);
    const match = matchOf(world, group[0]);
    for (const p of match.players) await p.clickIn(match.channel, 'Ready Up!');
    await world.advance(1500);
    for (let i = 0; i < 4; i++)
      for (const p of match.players)
        await p.tryClickIn(match.channel, /map_pick_.*_0$|map_pick_.*_1$/).catch(() => undefined);
    await world.advance(5 * MINUTE);
    walk.surface = `admin commands on a match (${mode})`;
    const command = mode === 'ban' ? 'match_force_result' : 'match_cancel';
    await admin
      .trySlash(command, {
        in: q,
        options: {
          match: match.id,
          ...(mode === 'ban' ? { team: 'red' } : {}),
          reason: '**loud** reason [x](http://y) '.repeat(30),
        } as any,
      })
      .catch((e) => walk.problem('threw', String(e)));
    await world.advance(20_000);
  }
  walk.surface = 'leaderboard';
  const two = world.channel('duel-1v1');
  for (let i = 0; i + 1 < all.length; i += 2) {
    await joinQueue(two, [all[i], all[i + 1]]);
    const match = matchOf(world, all[i]);
    for (const p of match.players) await p.clickIn(match.channel, 'Ready Up!');
    await world.advance(1500);
    for (const p of match.players) await p.tryClickIn(match.channel, 'Red Wins');
    await world.advance(15_000);
  }
  const board = world.channel(/leaderboard/);
  for (const button of [/show_rank/, /show_history/, /show_tierlist/]) {
    walk.surface = `leaderboard ${button.source}`;
    await all[0].tryClickIn(board, button);
    await world.player('newcomer').tryClickIn(board, button);
  }
  walk.surface = 'admin commands';
  for (const [name, options] of [
    ['queue_map_add', { map: 'ctf_new_map' }],
    ['queue_map_add', { map: 'ctf_new_map' }],
    ['queue_map_remove', { map: 'ctf_new_map' }],
    ['queue_map_remove', { map: 'nope' }],
    ['queue_set_algorithm', { algorithm: 'fair teams' }],
    ['queue_disable', {}],
    ['queue_enable', {}],
    ['queue_unban', { user: all[5].id }],
    ['queue_unban', { user: all[0].id }],
    ['export_matches', {}],
    ['export_players', {}],
    ['match_cancel', { match: 'deadbeef' }],
    ['match_cancel', { match: 'zz' }],
  ] as const)
    await admin.trySlash(name, { in: q, options: options as any });
  await admin.trySlash('queue_disable', { in: weeklyChannel(world) });
  walk.surface = 'results webhook';
  say('webhook sample', world.webhookPosts[0] ?? 'none');
  say('errors logged', world.logs.error.map((e) => e.split('\n').slice(0, 2).join(' ')).slice(0, 8));
  finishChecks('A');
});

async function teamUp(players: ScriptedPlayer[], names: string[]): Promise<void> {
  for (let i = 0; i < names.length; i++) {
    const [captain, mate] = [players[2 * i], players[2 * i + 1]];
    const panel = await captain.click(statusMessage(world), '👥 Team');
    const form = await captain.click(panel.message!, 'Make a team');
    let made = await captain.submit(form, { name: names[i].slice(0, form.modal!.inputs[0].maxLength) });
    if (!/is there/.test(made.text)) {
      say('team name refused', `${names[i]} -> ${made.text}`);
      const again = await captain.click((await captain.click(statusMessage(world), '👥 Team')).message!, 'Make a team');
      made = await captain.submit(again, {
        name: `${names[i].replace(/[@#<>\u202e]/g, '')} ${i}`.slice(0, again.modal!.inputs[0].maxLength),
      });
    }
    const mine = (await captain.click(statusMessage(world), '👥 Team')).message!;
    if (mine.userSelects.length === 0) {
      say('no team for', `${names[i]}: ${made.text} / ${mine.text}`);
      continue;
    }
    await captain.selectUser(mine, mate);
    await mate.tryClick((await mate.click(statusMessage(world), '👥 Team')).message!, /:tj?a?:|^Join/);
  }
}

async function council(prefix: string, member: ScriptedPlayer): Promise<void> {
  for (const button of consoleOf(world).buttons) {
    walk.surface = `${prefix} council ${button.label}`;
    const n = await crawl(member, () => member.sendClick(consoleOf(world), button.customId), walk.surface);
    say('crawled', { button: button.label, n });
  }
}

async function playerPanels(prefix: string, players: ScriptedPlayer[]): Promise<void> {
  for (const button of statusMessage(world).buttons) {
    if (/withdraw|enrol|check|undo/i.test(button.label)) continue;
    walk.surface = `${prefix} panel ${button.label}`;
    for (const p of players) {
      const panel = await p.sendClick(statusMessage(world), button.customId);
      for (const inner of panel.message?.buttons ?? [])
        if (/…$|make|rename|stand/i.test(inner.label) && !/leave|disband/i.test(inner.label))
          await p.sendClick(panel.message!, inner.customId);
    }
  }
}

async function commands(prefix: string, admin: ScriptedPlayer): Promise<void> {
  walk.surface = `${prefix} tournament_info`;
  await admin.trySlash('tournament_info', { in: councilChannel(world) });
  walk.surface = `${prefix} tournament_log`;
  const first = await admin.trySlash('tournament_log', { in: councilChannel(world) });
  for (let page = 2; page < 4; page++)
    await admin.trySlash('tournament_log', { in: councilChannel(world), options: { page } });
  void first;
  walk.surface = `${prefix} tournament_undo`;
  await admin.trySlash('tournament_undo', { in: councilChannel(world), options: { event: 'e1' } });
  await admin.trySlash('tournament_undo', { in: councilChannel(world), options: { event: '`x**' } });
  walk.surface = `${prefix} tournament_council`;
  const council = (subcommand: string, user?: ScriptedPlayer) =>
    admin.trySlash('tournament_council', {
      in: councilChannel(world),
      options: { subcommand, ...(user ? { user: user.id } : {}) },
    } as never);
  const members = NASTY.map((_, i) => world.playerById(world.players(`user${i}`)[0].id));
  for (const member of members) await council('add', member);
  await council('add', members[0]);
  await council('list');
  for (const member of members) await council('remove', member);
  await council('remove', members[0]);
  await council('list');
}

for (const images of ['none', 'fake'] as const) {
  test(`a tournament of 32 teams of 2 with extreme names, images: ${images}`, async () => {
    const prefix = images === 'none' ? 'b-text' : 'c-images';
    walk = new Walk(
      prefix,
      '64 players with extreme display names, 16 premade teams with extreme names, tournament name of 80 characters, team size 2',
    );
    world = await World.start({ tournamentImages: images });
    const admin = world.admin();
    const all = people(66);
    const member = appoint(world, 'council');
    walk.surface = 'registration';
    await createTournament(world, {
      name: '**Grand** [Cup](http://x.y) `of` _the_ 山田 👨‍👩‍👧‍👦 '.padEnd(80, 'W').slice(0, 80),
      team_size: 2,
    });
    await enrol(world, all.slice(0, 63));
    await teamUp(all, NASTY);
    await world.advance(2 * MINUTE);
    await playerPanels('registration', [all[0], all[1], all[40], all[65]]);
    await council('registration', member);
    await commands('registration', admin);
    walk.surface = 'check-in';
    await startNow(world);
    await checkIn(world, all.slice(0, 63));
    await playerPanels('check-in', [all[0], all[40]]);
    walk.surface = 'round announcement and DMs';
    await passStart(world);
    say('live matches', liveMatches(world).length);
    await world.advance(10_000);
    const live = liveMatches(world);
    walk.surface = 'tournament match';
    await playMatch(world, live[0], 'red');
    await playMatch(world, live[1], 'blue');
    walk.surface = 'score form';
    for (const [who, a, b] of [
      [live[0].players.indexOf(live[0].red[0]), '9999', '7'],
      [1, '3', '10'],
      [0, 'x`*', '-1'],
      [2, '9998', '0'],
    ] as const) {
      const form = await live[0].players[who].tryClickIn(live[0].channel, 'Enter the score');
      if (form.modal) await live[0].players[who].trySubmit(form, { a, b });
    }
    await member.tryClickIn(live[0].channel, 'Enter the score');
    // The highest score there is, for the tables and pictures of everything that follows.
    expect(JSON.stringify(lastTournament(world).events)).toContain('"score":{"a":9999,"b":7}');
    await world.advance(5000);
    await playerPanels('running', [live[0].players[0], live[3].players[0], all[62], all[65]]);
    walk.surface = 'running withdraw question';
    await all[5].tryClick(statusMessage(world), 'Withdraw');
    await council('running', member);
    walk.surface = 'council decisions';
    for (let i = 0; i < 12; i++) {
      await decide(world, member, i % 2 ? 'Resume' : 'Pause', [], {
        reason: '**why** [l](http://x) `c` '.repeat(12).slice(0, 300),
        note: '**note** @everyone '.repeat(12).slice(0, 200),
      }).catch((e) => i < 2 && walk.problem('threw', String(e).slice(0, 200)));
    }
    await commands('running', admin);
    walk.surface = 'later rounds';
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(5 * MINUTE);
    for (let i = 0; i < 10 && liveMatches(world).length > 0; i++) {
      for (const match of liveMatches(world)) await playMatch(world, match, i % 2 ? 'red' : 'blue');
      await world.advance(5 * MINUTE);
    }
    walk.surface = 'final and completed';
    for (let i = 0; i < 10 && liveMatches(world).length > 0; i++) {
      for (const match of liveMatches(world)) await playMatch(world, match, 'red');
      await world.advance(5 * MINUTE);
    }
    say('errors logged', world.logs.error.map((e) => e.split('\n').slice(0, 2).join(' ')).slice(0, 8));
    finishChecks(prefix);
  }, 240_000);
}

test('weekly poll', async () => {
  walk = new Walk('d', 'the weekly cycle of the duel gamemode with 40 voters, minimum number of matches 0');
  world = await World.start({ gamemodes: weeklyGamemodes() });
  const all = people(40);
  walk.surface = 'poll';
  for (const [i, p] of all.entries()) await pick(world, p, i % 3);
  await pollMessage(world).selects.length;
  for (const b of pollMessage(world).buttons) await all[0].sendClick(pollMessage(world), b.customId);
  const member = appoint(world, 'council');
  walk.surface = 'poll console';
  for (const b of pollConsole(world).buttons) {
    const r = await member.sendClick(pollConsole(world), b.customId);
    if (r.modal) await member.submit(r, { matches: '5' });
  }
  walk.surface = 'poll closes, tournament appears';
  await advanceTo(world, pollOf(world).decidesAt + 3 * MINUTE);
  await world.advance(24 * HOUR);
  finishChecks('D');
});
