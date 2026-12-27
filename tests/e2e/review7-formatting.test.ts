/** Review 7: single formatting defects, each through the real bot. */
import { ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { formatCurrentEncounters, formatFinal, formatRounds, formatStandings } from '../../src/tournament/format';
import { appoint, consoleOf, confirmMenu, openMenu } from './council_helpers';
import { findMatch, startMatch } from './helpers';
import { cells, sample, Walk } from './review7_walk';
import { say } from './review7_support';
import {
  coreState,
  councilChannel,
  lastTournament,
  liveMatches,
  MINUTE,
  playMatch,
  playToEnd,
  runTournament,
  statusMessage,
  weeklyChannel,
} from './tournament_helpers';

let world: World;
let walk: Walk | undefined;
afterEach(async () => {
  walk?.finish();
  walk = undefined;
  await world?.dispose();
});
const named = (count: number, name: (i: number) => string): ScriptedPlayer[] =>
  Array.from({ length: count }, (_, i) => world.player(`user${i}`, { globalName: name(i).slice(0, 32) }));
const REAL = [
  'Night Owl',
  'xX_Sniper_Xx',
  'Maximilian der Große',
  'Zoë',
  'TheLegend27',
  'grenadier.jumper',
  'Qwerty',
  'BobTheBuilderOfThings',
];

test('F1 the council can tell the map selections apart in the settings menu', async () => {
  world = await World.start();
  await runTournament(
    world,
    named(4, (i) => `p${i}`),
    { options: { team_size: 1 } },
  );
  const panel = await openMenu(
    world,
    appoint(world, 'council'),
    'Settings',
    'For the whole tournament',
    'map selection',
  );
  const labels = panel.message!.selects[0].options.map((o) => o.label);
  say('F1', labels);
  expect(labels).toEqual(['random', 'ban', 'vote']);
});

test('F2 a very long reason of /match_force_result still reaches the players', async () => {
  world = await World.start();
  const match = await startMatch(world, 'duel-1v1', ['a', 'b']);
  const reply = await world
    .admin()
    .slash('match_force_result', {
      in: world.channel('duel-1v1'),
      options: { match: match.id, team: 'red', reason: 'because '.repeat(260) },
    });
  const told = match.channel.history.some((m) => /result set by/i.test(m.content));
  say('F2', { reply: reply.text, told, errors: world.logs.error.map((e) => e.split('\n').slice(0, 2).join(' ')) });
  expect({ told }).toEqual({ told: true });
});

test('F3 the players can read the reason of /match_cancel', async () => {
  world = await World.start();
  const match = await startMatch(world, 'duel-1v1', ['a', 'b']);
  await world
    .admin()
    .slash('match_cancel', { in: world.channel('duel-1v1'), options: { match: match.id, reason: 'SERVER CRASHED' } });
  const channelThere = !match.channel.deleted;
  const dms = match.players[0].dms().map((d) => d.text);
  say('F3', { channelThere, lastDm: dms[dms.length - 1] });
  expect(channelThere || dms.some((d) => d.includes('SERVER CRASHED'))).toBe(true);
});

test('F4 every decision can be reached by paging through the log', async () => {
  world = await World.start();
  await runTournament(
    world,
    named(48, (i) => `*_*_*_~~|(${i}) the very long name`),
    { options: { team_size: 2 } },
  );
  const member = appoint(world, 'council');
  for (let i = 1; i <= 12; i++) {
    const list = await openMenu(world, member, 'Matches & results');
    const line = list.message!.selects[0].options.find((o) => o.label.startsWith(`R1 M${i}:`))!;
    const game = await member.sendSelect(list.message!, list.message!.selects[0].customId, [line.value]);
    const option = game.message!.selects[0].options.find((o) => /^Set the winner/.test(o.label))!;
    const ask = await member.sendSelect(game.message!, game.message!.selects[0].customId, [option.value]);
    await confirmMenu(world, member, ask, { reason: '*_~|[]()<>'.repeat(10) });
  }
  const ids = lastTournament(world)
    .events.filter((e) => e.type === 'gameOverridden' || (e.type === 'gameReported' && e.actor === member.id))
    .map((e) => e.id);
  const seen = new Set<string>();
  const shape: unknown[] = [];
  for (let page = 1; page <= 4; page++) {
    const r = await world.admin().slash('tournament_log', { in: councilChannel(world), options: { page } });
    const found = [...r.text.matchAll(/^`(e\d+)`/gm)].map((m) => m[1]);
    shape.push({ head: r.text.split('\n')[0].slice(-40), found: found.length, chars: r.text.length });
    found.forEach((id) => seen.add(id));
    if (page === 1) sample('e-log_with_long_names.txt', r.text);
  }
  const missing = ids.filter((id) => !seen.has(id));
  say('F4', { decided: ids.length, shape, missing });
  expect(ids.length).toBeGreaterThan(10);
  expect(missing).toEqual([]);
});

test('F5 the ranking of 17 teams says "1 more team"', async () => {
  world = await World.start({ tournamentImages: 'none' });
  walk = new Walk('e', '17 teams of one player, played to the end, realistic names, without pictures');
  walk.surface = '17 teams to the end';
  await runTournament(
    world,
    named(17, (i) => `${REAL[i % REAL.length]}${i}`),
    { options: { team_size: 1 } },
  );
  await playToEnd(world);
  await world.advance(5 * MINUTE);
  const post = weeklyChannel(world).history.find((m) => /is over/.test(m.content))!;
  say('F5', post.content.slice(-90));
  say('F5 widths', [...walk.widths]);
  say('F5 other', walk.summary());
  expect(post.content).not.toMatch(/\+1 more teams/);
}, 120_000);

test('F6 without pictures the standings name every team, or say how many are missing', async () => {
  world = await World.start({ tournamentImages: 'none' });
  await runTournament(
    world,
    named(30, (i) => `Player-${String(i).padStart(2, '0')}-xxxxxxxxxxx`),
    { options: { team_size: 1 } },
  );
  const text = statusMessage(world).text;
  const standings = /```\n #[\s\S]*?```/.exec(text)![0];
  const shown = (standings.match(/Player-\d\d/g) ?? []).length;
  say('F6', { shown, of: 30, note: /more team|missing/i.test(text) });
  expect(shown === 30 || /more team/i.test(text)).toBe(true);
});

test('F7 the columns of the tables line up with full-width names and emoji', async () => {
  world = await World.start();
  await runTournament(
    world,
    named(8, (i) => ['山田太郎', 'plain', '🔥🔥🔥', 'アリス', 'Zoë', 'bob', '한국어이름', 'ann'][i]),
    { options: { team_size: 1 } },
  );
  const [table] = formatStandings(coreState(lastTournament(world)));
  // The column of the points ends at the same cell in every row.
  const ends = table
    .split('\n')
    .slice(2, -1)
    .map((line) => {
      const m = /^(.{4}.*?\s{2,})(\d+(?:\.\d)?)\s/.exec(line)!;
      return cells(m[1] + m[2]);
    });
  say('F7', `\n${table}\n${JSON.stringify(ends)}`);
  expect(new Set(ends).size).toBe(1);
});

test('F8 names of teams are not markdown in the result of a match', async () => {
  world = await World.start();
  await runTournament(
    world,
    named(4, () => '[nitro](http://evil.example)'),
    { options: { team_size: 1 } },
  );
  const match = liveMatches(world)[0];
  await playMatch(world, match, 'red');
  await world.advance(MINUTE);
  const said = match.channel.history.find((m) => /Match completed/.test(m.content))!.content;
  const posted = world
    .channel('duel-results')
    .history.map((m) => m.text)
    .join('\n');
  say('F8', { said, posted: posted.slice(0, 300) });
  expect(`${said}\n${posted}`).not.toMatch(/(?<!\\)\[nitro\]\(http/);
});

test('F9 choosing the value a setting already has says so', async () => {
  world = await World.start();
  await runTournament(
    world,
    named(4, (i) => `p${i}`),
    { options: { team_size: 1 } },
  );
  const panel = await openMenu(
    world,
    appoint(world, 'council'),
    'Settings',
    'For the whole tournament',
    'move players in voice',
    'on',
  );
  say('F9', panel.text);
  expect(panel.text).not.toContain('has a value of its own, which wins');
});

test('F10 the export and history texts with a single match', async () => {
  world = await World.start();
  const match = await startMatch(world, 'duel-1v1', ['a', 'b']);
  for (const p of match.players) await p.tryClickIn(match.channel, 'Red Wins').catch(() => undefined);
  await world.advance(15_000);
  const board = world.channel(/leaderboard/);
  const texts = [
    (await world.admin().slash('export_matches', { in: board })).text,
    (await world.admin().slash('export_players', { in: board })).text,
    (await match.players[0].clickIn(board, /show_history/)).text,
    (await world.admin().slash('queue_map_remove', { in: world.channel('duel-1v1'), options: { map: 'nope' } })).text,
  ];
  sample('e-export_history_single_match.txt', texts.join('\n---\n'));
  say('F10', texts);
  expect(texts.join('\n')).not.toMatch(/\b1 matches\b|removed \*\*Duel/);
});

test('F11 /match_force_result escapes the reason like the tournament does', async () => {
  world = await World.start();
  const match = await startMatch(world, 'duel-1v1', ['a', 'b']);
  await world
    .admin()
    .slash('match_force_result', {
      in: world.channel('duel-1v1'),
      options: { match: match.id, team: 'red', reason: '```oops' },
    });
  const said = match.channel.history.find((m) => /result set by/i.test(m.content))!.content;
  say('F11', said);
  expect((said.match(/```/g) ?? []).length % 2).toBe(0);
});

test('widths of the tables on a phone', async () => {
  world = await World.start({ tournamentImages: 'none' });
  await runTournament(
    world,
    named(16, (i) => `${REAL[i % 8]}${i}`),
    { options: { team_size: 2 } },
  );
  const widest = (chunks: string[]) => Math.max(...chunks.join('\n').split('\n').map(cells));
  const measure = () => {
    const state = coreState(lastTournament(world));
    return {
      standings: widest(formatStandings(state)),
      rounds: widest(formatRounds(state)),
      final: state.final ? widest(formatFinal(state)) : null,
      current: widest(formatCurrentEncounters(state)),
    };
  };
  const sizes = [measure()];
  for (let i = 0; i < 60 && lastTournament(world).record.status === 'active'; i++) {
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    sizes.push(measure());
    await world.advance(3 * MINUTE);
  }
  sizes.push(measure());
  const state = coreState(lastTournament(world));
  const all = [...formatStandings(state), ...formatRounds(state), ...formatFinal(state)].join('\n');
  sample('e-tables_realistic_names.txt', all);
  say('widths', {
    max: sizes.reduce((a, b) => ({
      standings: Math.max(a.standings, b.standings),
      rounds: Math.max(a.rounds, b.rounds),
      final: Math.max(a.final ?? 0, b.final ?? 0),
      current: Math.max(a.current, b.current),
    })),
  });
  say('tables', `\n${all}`);
}, 120_000);
