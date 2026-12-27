/** Stage 3 review: attacks by somebody who is not in the council, and races. */
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import {
  appoint,
  auditPosts,
  comparable,
  confirmMenu,
  consoleOf,
  decide,
  dismiss,
  lastPost,
  openMenu,
  postWith,
  stateOf,
  undo,
} from './council_helpers';
import {
  CLOSE_MS,
  coreState,
  councilChannel,
  createTournament,
  lastTournament,
  liveMatches,
  liveMatchOf,
  MINUTE,
  playMatch,
  playToEnd,
  readyMatch,
  runTournament,
  service,
  statusMessage,
  storedTournaments,
  TICK_MS,
  voteWinner,
  weeklyChannel,
} from './tournament_helpers';

const names = (n: number): string[] => Array.from({ length: n }, (_, i) => `p${i + 1}`);
let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;
let mallory: ScriptedPlayer;

async function begin(count = 8, options: Record<string, unknown> = { rated: false }) {
  world = await World.start();
  players = world.players(...names(count));
  judge = appoint(world, 'judge');
  deputy = appoint(world, 'deputy');
  await runTournament(world, players, { options } as any);
  await world.advance(TICK_MS);
  mallory = players[0];
}
/** Everything the council decides: the log, the decisions kept in meta, and who is enrolled. */
const facts = (id = lastTournament(world).record.id) => {
  const t = storedTournaments(world).find((s) => s.record.id === id)!;
  const { startAt, council, enrolments } = t.meta as any;
  return JSON.stringify([t.record.status, t.events, startAt, council?.actions ?? [], enrolments]);
};
const tid = () => lastTournament(world).record.id;
async function untouched(work: () => Promise<InteractionResult[]>): Promise<InteractionResult[]> {
  const before = facts();
  const answers = await work();
  await world.advance(5000);
  expect(facts()).toBe(before);
  for (const a of answers) expect(a.content).not.toMatch(/^✅/);
  expect(world.logs.error).toEqual([]);
  return answers;
}
const tokenOf = (panel: InteractionResult): string => {
  const id = [...panel.message!.buttons.map((b) => b.customId), ...panel.message!.selects.map((s) => s.customId)][0];
  return id.split(':')[3];
};
const revOf = (panel: InteractionResult): string => panel.message!.buttons[0].customId.split(':')[5];

afterEach(() => world.dispose());

describe('attacks', () => {
  it('A1 forged console buttons', async () => {
    await begin();
    await untouched(async () => {
      const out: InteractionResult[] = [];
      for (const root of [
        'games',
        'people',
        'settings',
        'pause',
        'resume',
        'postpone',
        'cancel',
        'warnings',
        'log',
        'undo',
      ])
        for (const id of [`c_${root}`, `c:${root}`, root, `cf:${root}`])
          out.push(await mallory.sendClick(statusMessage(world), `t:${tid()}:${id}`));
      for (const a of out) expect(a.message?.selects ?? []).toEqual([]);
      return out;
    });
  });
  it('A2 forged Undo with every event number and action id', async () => {
    await begin();
    await decide(world, judge, 'Pause');
    await untouched(async () => {
      const out: InteractionResult[] = [];
      for (const n of ['1', '2', '3', '4', '5', 'm1', 'e1', '-1', 'NaN', '__proto__'])
        out.push(await mallory.sendClick(statusMessage(world), `t:${tid()}:undo:${n}`));
      return out;
    });
  });
  it('A3 the confirm button of the open menu of a council member', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Pause');
    const confirm = panel.message!.button('Confirm').customId;
    await untouched(async () => [
      await mallory.sendClick(panel.message!, confirm),
      await mallory.sendClick(statusMessage(world), confirm),
    ]);
    expect((await judge.click(panel.message!, 'Confirm')).content).toMatch(/^✅/);
  });
  it('A4 the select menu of a council member', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Matches & results');
    const { customId, options } = panel.message!.selects[0];
    const [a] = await untouched(async () => [await mallory.sendSelect(panel.message!, customId, [options[0].value])]);
    expect(a.message?.selects ?? []).toEqual([]);
  });
  it('A5 the form of a council member', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Cancel the tournament');
    const form = await judge.click(panel.message!, 'Confirm…');
    await untouched(async () => [
      await mallory.sendModal(weeklyChannel(world), form.modal!.customId, { reason: 'x' }, panel.message!),
      await mallory.sendModal(weeklyChannel(world), form.modal!.customId, { reason: 'x', note: 'y' }),
    ]);
  });
  it('A6 a form that lacks its fields, or has others', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Cancel the tournament');
    const form = await judge.click(panel.message!, 'Confirm…');
    const before = facts();
    const a = await judge.sendModal(councilChannel(world), form.modal!.customId, { other: 'x' }, panel.message!);
    expect(a.content).not.toMatch(/^✅/);
    expect(facts()).toBe(before);
  });
  it('A6b a reason that is required but consists of invisible characters', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Cancel the tournament');
    const form = await judge.click(panel.message!, 'Confirm…');
    const b = await judge.submit(form, { reason: ' \u200b\u2063 ' });
    expect(b.content).not.toMatch(/^✅/);
  });
  it('A7 guessed menu tokens and malformed or huge ids', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Pause');
    const [token, rev] = [tokenOf(panel), revOf(panel)];
    await untouched(async () => {
      const out: InteractionResult[] = [];
      for (const id of [
        `t:${tid()}:cf:${token}:ok:${rev}`,
        `t:${tid()}:cf:${token}:ok`,
        `t:${tid()}:cf::ok:1`,
        `t:${tid()}:cf`,
        `t:${tid()}:cf:__proto__:ok:1`,
        `t:${tid()}:cf:constructor:ok:1`,
        `t:::`,
        't',
        't:',
        `t:${tid()}`,
        `t:__proto__:c_pause`,
        `t:${tid()}:${'x'.repeat(80)}`,
        `t:${tid()}:constructor`,
        `t:${tid()}:toString:x`,
      ])
        out.push(await mallory.sendClick(statusMessage(world), id));
      return out;
    });
  });
  it('A8 slash commands, also hidden ones sent by hand', async () => {
    await begin();
    await decide(world, judge, 'Pause');
    await untouched(async () => [
      await mallory.trySlash('tournament_log', { in: weeklyChannel(world), force: true }),
      await mallory.trySlash('tournament_undo', { in: weeklyChannel(world), options: { event: '1' }, force: true }),
      await mallory.trySlash('tournament_cancel', { in: weeklyChannel(world), force: true }),
      await mallory.trySlash('tournament_start_now', { in: weeklyChannel(world), force: true }),
      await mallory.trySlash('tournament_info', { in: weeklyChannel(world), force: true }),
    ]);
  });
  it('A9 values that were not offered, sent by somebody in the council', async () => {
    await begin();
    const top = await openMenu(world, judge, 'Players & teams');
    const menuId = top.message!.selects[0].customId;
    await untouched(async () => {
      const out: InteractionResult[] = [];
      for (const v of ['T99', '__proto__', '', 'page:9999', 'page:-1', `p:${mallory.id}`])
        out.push(await judge.sendSelect(top.message!, menuId, [v]));
      out.push(await judge.sendSelect(top.message!, menuId, []));
      return out;
    });
  });
  for (const what of ['the menu', 'the form', 'the Undo button', 'the confirm step of an undo', 'the slash command'])
    it(`A10 a member who was removed uses ${what}`, async () => {
      await begin();
      await decide(world, judge, 'Pause');
      const post = lastPost(world);
      const menu = await openMenu(world, deputy, 'Matches & results');
      const cancel = await openMenu(world, deputy, 'Cancel the tournament');
      const form = await deputy.click(cancel.message!, 'Confirm…');
      const undoing = await deputy.click(post, 'Undo');
      dismiss(world, deputy);
      await untouched(async () => [
        what === 'the menu'
          ? await deputy.trySelect(menu.message!, menu.message!.selects[0].options[0].value, { force: true })
          : what === 'the form'
            ? await deputy.trySubmit(form, { reason: 'bye' })
            : what === 'the Undo button'
              ? await deputy.tryClick(post, 'Undo', { force: true })
              : what === 'the slash command'
                ? await deputy.trySlash('tournament_undo', {
                    in: weeklyChannel(world),
                    options: { event: '2' },
                    force: true,
                  })
                : await deputy.tryClick(undoing.message!, 'Confirm', { force: true }),
      ]);
    });
  it('A11 a member removed while their decision waits for the lock', async () => {
    await begin();
    const panel = await openMenu(world, deputy, 'Pause');
    let free!: () => void;
    const holding = (service(world) as any).lock.runExclusive(() => new Promise<void>((r) => (free = r)));
    const click = deputy.tryClick(panel.message!, 'Confirm');
    await world.settle();
    dismiss(world, deputy);
    free();
    await holding;
    const answer = await click;
    // Clicked while still in the council: either outcome is defensible, but the answer has to match the log.
    expect(answer.content.startsWith('✅')).toBe(stateOf(world).paused !== null);
  });
  it('A12 a menu opened before a restart', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Pause');
    await world.restartBot({ kill: true });
    await world.advance(TICK_MS);
    const before = stateOf(world).paused;
    const a = await judge.tryClick(panel.message!, 'Confirm');
    const b = await mallory.tryClick(panel.message!, 'Confirm', { force: true });
    expect([a.content, b.content].some((c) => c.startsWith('✅'))).toBe(false);
    expect(stateOf(world).paused).toBe(before);
  });
  it('A13 components of an earlier tournament do nothing to the running one', async () => {
    await begin();
    const old = consoleOf(world);
    const pause = old.button('Pause').customId;
    await decide(world, judge, 'Cancel the tournament', [], { reason: 'x' });
    await world.advance(CLOSE_MS);
    await createTournament(world, { name: 'Next Cup' });
    await untouched(async () => [
      await judge.sendClick(old, pause),
      await mallory.sendClick(old, pause),
      await mallory.sendClick(statusMessage(world), pause),
    ]);
  });
  it('A14 a menu token used with the id of another tournament', async () => {
    await begin();
    const first = tid();
    await decide(world, judge, 'Cancel the tournament', [], { reason: 'x' });
    await createTournament(world, { name: 'Next Cup' });
    await world.advance(TICK_MS);
    const panel = await openMenu(world, judge, 'Postpone the start');
    const id = panel.message!.buttons[0].customId;
    const before = facts(first);
    await judge.sendClick(panel.message!, id.replace(tid(), first));
    expect(facts(first)).toBe(before);
  });
  it('A15 an admin of nothing: sees the channel only through a role that is taken away again', async () => {
    await begin();
    const outsider = world.player('outsider');
    await untouched(async () => [
      await outsider.sendClick(statusMessage(world), `t:${tid()}:c_pause`),
      await outsider.sendClick(statusMessage(world), `t:${tid()}:withdraw`),
    ]);
  });
  it('A16 hostile text in reason and public note is neutral in public, and pings nobody', async () => {
    await begin();
    const evil = '@everyone <@&1> **x** `y` \u202e\u200b [a](http://evil.example) ||z||';
    await decide(world, judge, 'Pause', [], { reason: evil, note: evil });
    await world.advance(MINUTE);
    const texts = weeklyChannel(world)
      .history.map((m) => `${m.content} ${JSON.stringify(m.embed ?? '')}`)
      .join('\n');
    expect(texts).not.toContain('\u202e');
    expect(texts).not.toContain('](http');
    expect(lastPost(world).content).not.toMatch(/[^\\]\*\*x\*\*/);
  });
  it('A17 withdrawing or answering for somebody else', async () => {
    await begin();
    const asked = await players[1].click(statusMessage(world), 'Withdraw');
    const yes = asked.message!.button('Yes, withdraw me').customId;
    await mallory.sendClick(asked.message!, yes);
    await world.advance(5000);
    expect(stateOf(world).teams.some((t) => t.players.includes(players[1].id))).toBe(true);
  });
  it('A18 a player votes in a match that is not theirs, or that the council decided', async () => {
    await begin();
    const mine = liveMatchOf(world, mallory);
    const other = liveMatches(world).find((m) => m.id !== mine.id)!;
    await readyMatch(world, other);
    const vote = other.channel.messageWithButton('Red Wins')!;
    for (let i = 0; i < 4; i++) await mallory.tryClick(vote, 'Red Wins', { force: true });
    await world.advance(5000);
    expect(stateOf(world).encounters[other.encounterId].games[0]?.result ?? null).toBeNull();
  });
  it('A19 200 forged clicks do not lock out the council', async () => {
    await begin();
    for (let i = 0; i < 200; i++) await mallory.sendClick(statusMessage(world), `t:${tid()}:undo:${i}`);
    await decide(world, judge, 'Pause');
    expect(stateOf(world).paused).not.toBeNull();
  });
});

describe('races and failures', () => {
  it('R1 two members confirm opposite results at the same time: one counts, the other hears of it', async () => {
    await begin();
    const id = liveMatches(world)[0].encounterId;
    const a = await openMenu(world, judge, 'Matches & results', id, 'win:1:A');
    const b = await openMenu(world, deputy, 'Matches & results', id, 'win:1:B');
    const answers = await Promise.all([judge.click(a.message!, 'Confirm'), deputy.click(b.message!, 'Confirm')]);
    expect(answers.filter((x) => x.content.startsWith('✅'))).toHaveLength(1);
    await world.advance(CLOSE_MS + TICK_MS);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });
  it('R2 two members undo the same decision at the same time', async () => {
    await begin();
    await decide(world, judge, 'Pause');
    const post = lastPost(world);
    const [a, b] = [await judge.click(post, 'Undo'), await deputy.click(post, 'Undo')];
    const answers = await Promise.all([judge.click(a.message!, 'Confirm'), deputy.click(b.message!, 'Confirm')]);
    expect(answers.filter((x) => x.content.startsWith('✅'))).toHaveLength(1);
    expect(stateOf(world).paused).toBeNull();
  });
  it('R3 undo, undo of the undo, and of that, across a kill each time', async () => {
    await begin();
    await decide(world, judge, 'Matches & results', [liveMatches(world)[0].encounterId, 'forfeit:A']);
    const done = JSON.stringify(comparable(stateOf(world)));
    for (let i = 0; i < 4; i++) {
      await world.restartBot({ kill: true });
      await world.advance(MINUTE);
      await undo(world, i % 2 ? judge : deputy, lastPost(world));
      const forfeited = Object.values(stateOf(world).encounters).some((e) => e.forfeit !== null);
      expect(forfeited).toBe(i % 2 === 1);
    }
    expect(JSON.stringify(comparable(stateOf(world)))).toBe(done);
  });
  it('R4 the council channel refuses everything for a while: the event goes on, the posts follow', async () => {
    await begin();
    const id = councilChannel(world).id;
    const lift = [
      world.discord.refuse('channel.send', (c) => c.id === id),
      world.discord.refuse('message.edit', (m) => m.channel?.id === id),
      world.discord.refuse('messages.fetch', (c) => c.id === id),
    ];
    await decide(world, judge, 'Matches & results', [liveMatches(world)[0].encounterId, 'win:1:A']);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
    lift.forEach((stop) => stop());
    await world.advance(10 * TICK_MS);
    expect(auditPosts(world).some((p) => /set by the council|result/i.test(p.content))).toBe(true);
  });
  it('R5 the lounge and match voice refuse every move: played to the end', async () => {
    await begin();
    world.discord.refuse('voice.setChannel');
    for (const p of players) await p.joinVoice(world.voiceChannel('Weekly Lounge'));
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });
  it('R6 a forced result and the last vote at once: exactly one result, ratings from scratch', async () => {
    await begin(8, {});
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const panel = await openMenu(world, judge, 'Matches & results', match.encounterId, 'win:1:B');
    await Promise.all([voteWinner(world, match, 'red'), judge.tryClick(panel.message!, 'Confirm')]);
    await world.advance(CLOSE_MS + TICK_MS);
    const logged = stateOf(world).encounters[match.encounterId].games.filter((g) => g.result);
    expect(logged).toHaveLength(1);
    const [row] = world.results({ matchId: match.id });
    expect(row.winningTeam).toBe(logged[0].result!.winner === 'A' ? 1 : 2);
  });
  it('R7 out-of-order undos of random decisions, with restarts and kills: ratings and results follow the log', async () => {
    const problems: string[] = [];
    let undone = 0;
    for (let seed = 1; seed <= 25; seed++) {
      let x = seed * 7919;
      const rnd = (n: number) => ((x = (x * 1103515245 + 12345) % 2147483648), Math.floor((x / 2147483648) * n));
      if (seed > 1) await world.dispose();
      await begin(8, {});
      try {
        for (let step = 0; step < 20; step++) {
          const kind = rnd(6);
          if (kind <= 1) for (const m of liveMatches(world)) await playMatch(world, m, rnd(2) ? 'red' : 'blue');
          else if (kind === 2) {
            const undoable = auditPosts(world).filter((p) => p.buttons.some((b) => b.label === 'Undo' && !b.disabled));
            if (undoable.length > 0) {
              const asked = await deputy.tryClick(undoable[rnd(undoable.length)], 'Undo');
              if (asked.message?.buttons.some((b) => b.label === 'Confirm'))
                if ((await confirmMenu(world, deputy, asked)).content.startsWith('✅')) undone++;
            }
          } else if (kind === 3) {
            const done = Object.values(stateOf(world).encounters).filter((e) => e.games.some((g) => g.result));
            if (done.length > 0) {
              const e = done[rnd(done.length)];
              const panel = await openMenu(world, judge, 'Matches & results', e.id);
              const o = panel.message?.selects[0]?.options.filter((v) => /^(over|win|forfeit)/.test(v.value)) ?? [];
              if (o.length > 0) {
                const next = await judge.select(panel.message!, o[rnd(o.length)].value);
                if (next.message?.buttons.some((b) => b.label === 'Confirm')) await confirmMenu(world, judge, next);
              }
            }
          } else if (kind === 4) await world.restartBot({ kill: rnd(2) === 0 });
          await world.advance(CLOSE_MS + TICK_MS);
        }
        await playToEnd(world);
        await world.advance(10 * TICK_MS);
        const t = lastTournament(world);
        const logged = Object.values(coreState(t).encounters)
          .flatMap((e) =>
            e.games.filter((g) => g.matchId && g.result).map((g) => `${g.matchId}:${g.result!.winner === 'A' ? 1 : 2}`),
          )
          .sort();
        const counted = world
          .results({ tournamentId: t.record.id })
          .filter((r) => r.acceptance === 'accepted')
          .map((r) => `${r.matchId}:${r.winningTeam}`)
          .sort();
        if (JSON.stringify(logged) !== JSON.stringify(counted))
          problems.push(`seed ${seed}: results differ from the log`);
        const rows = () =>
          world
            .ratings()
            .map((r) => `${r.player} ${r.matchId} ${r.after.mu}`)
            .sort()
            .join();
        const now = rows();
        await world.drive((world.bot as any).gamemodes.get('duel').recomputeRatings());
        if (now !== rows()) problems.push(`seed ${seed}: ratings are not a recomputation`);
      } catch (error) {
        problems.push(`seed ${seed}: ${(error as Error).message.slice(0, 300)}`);
      }
    }
    expect(problems).toEqual([]);
    expect(undone).toBeGreaterThan(10);
  }, 300000);
  it('R8 a cancellation overtakes a decided match; undone, the game counts for the tournament and the ratings', async () => {
    await begin(8, {});
    const [match] = liveMatches(world);
    await readyMatch(world, match);
    const panel = await openMenu(world, judge, 'Cancel the tournament');
    const form = await judge.click(panel.message!, 'Confirm…');
    let free!: () => void;
    const holding = (service(world) as any).lock.runExclusive(() => new Promise<void>((r) => (free = r)));
    const cancelling = judge.trySubmit(form, { reason: 'oops' });
    await world.settle();
    await voteWinner(world, match, 'red');
    expect(world.results({ matchId: match.id })).toHaveLength(1);
    free();
    await holding;
    expect((await cancelling).content).toMatch(/^✅/);
    await world.advance(CLOSE_MS + 2 * TICK_MS);
    await undo(world, deputy, postWith(world, 'cancelled the tournament'));
    await world.advance(2 * TICK_MS);
    expect(stateOf(world).encounters[match.encounterId].games[0]?.result?.winner).toBe('A');
    expect(world.results({ matchId: match.id })[0].acceptance).toBe('accepted');
  });
});
