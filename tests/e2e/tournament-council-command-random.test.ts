/**
 * /tournament_council against a model: random adds, removals, undos of either and of undos, seats taken and given back,
 * and restarts. Who sees the council channel follows from the decisions that stand; one is undone when an undo that
 * stands targets it. More evenings: EVENINGS=200.
 */
import { createRng } from '../../src/tournament/rng';
import { ScriptedPlayer, World } from '../emulator';
import { appoint, confirmMenu, openMenu } from './council_helpers';
import {
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  MINUTE,
  passStart,
  playToEnd,
  startNow,
  statusMessage,
} from './tournament_helpers';
import { cycle, startWithOneVote } from './weekly_helpers';

let world: World;
afterEach(() => world?.dispose());
it.each(Array.from({ length: Number(process.env.EVENINGS ?? 30) }, (_, i) => i + 1))(
  'evening %i',
  async (seed) => {
    const rng = createRng(seed);
    const below = (n: number) => Math.floor(rng() * n);
    world = await startWithOneVote();
    const players = world.players('ann', 'bob', 'cat', 'dan', 'eve', 'fay');
    const judge = appoint(world, 'judge');
    const admin = world.admin();
    await createTournament(world, { name: 'Cup', team_size: 1, rated: false });
    await enrol(world, players);
    const id = activeTournament(world).record.id;
    for (const c of players.slice(0, 4)) await c.sendClick(statusMessage(world), `t:${id}:es`);
    for (const [i, v] of players.entries()) await v.sendSelect(statusMessage(world), `t:${id}:ev`, [players[i % 4].id]);
    await startNow(world);
    await checkIn(world, players);
    await passStart(world);
    await playToEnd(world);
    const ranking = lastTournament(world).meta.election!.result!.ranking!.map((r) => r.playerId);
    expect(ranking).toHaveLength(4);
    const out = new Set<string>();
    const story: string[] = [];
    const actions = () => ((cycle(world) as any).accessActions ?? []) as any[];
    // The model: undone or not follows from the targets only.
    const log: Array<{ id: string; type: string; player: string; target?: string }> = [];
    const undone = (i: string): boolean => log.some((a) => a.type === 'undo' && a.target === i && !undone(a.id));
    const holders = () => ranking.filter((p) => !out.has(p)).slice(0, 3);
    const check = async () => {
      await world.advance(11 * MINUTE);
      for (const p of players) {
        const last = log.filter((a) => a.type !== 'undo' && a.player === p.id && !undone(a.id)).pop();
        const want = last ? last.type === 'add' : holders().includes(p.id);
        if (p.canSee(councilChannel(world)) !== want) throw new Error(`${p.name}: wanted ${want}\n${story.join('\n')}`);
      }
    };
    await check();
    for (let step = 0; step < 16; step++) {
      const p: ScriptedPlayer = players[below(players.length)];
      const what = below(10);
      if (what < 4) {
        const type = below(2) ? 'add' : 'remove';
        const before = actions().length;
        const reply = await admin.slash('tournament_council', {
          in: councilChannel(world),
          options: { subcommand: type, user: p.id },
        } as never);
        story.push(`${type} ${p.name}: ${reply.content.slice(0, 80)}`);
        if (actions().length > before) log.push({ id: actions().at(-1).id, type, player: p.id });
      } else if (what < 7) {
        const open = log.filter((a) => !undone(a.id));
        if (open.length === 0) continue;
        const a = open[below(open.length)];
        const panel = await admin.slash('tournament_undo', { in: councilChannel(world), options: { event: a.id } });
        const reply = await admin.click(panel.message!, 'Undo');
        story.push(`undo ${a.id}: ${reply.content.slice(0, 100)}`);
        log.push({ id: actions().at(-1).id, type: 'undo', player: a.player, target: a.id });
      } else if (what === 7) {
        const h = holders();
        if (h.length === 0) continue;
        const t = h[below(h.length)];
        const done = await confirmMenu(world, judge, await openMenu(world, judge, 'Council seats', `seat:${t}`));
        story.push(`seat out ${world.playerById(t).name}: ${done.content.slice(0, 90)}`);
        out.add(t);
      } else if (what === 8) {
        const acts = ((cycle(world) as any).seatActions ?? []).filter((a: any) => a.type === 'out' && !a.undoneBy);
        if (acts.length === 0) continue;
        const a = acts[below(acts.length)];
        const panel = await judge.slash('tournament_undo', { in: councilChannel(world), options: { event: a.id } });
        await confirmMenu(world, judge, panel);
        story.push(`seat back ${world.playerById(a.playerId).name}`);
        out.delete(a.playerId);
      } else {
        await world.restartBot(below(2) ? { kill: true } : {});
        story.push('restart');
      }
      if (below(3) === 0) await world.advance(2 * MINUTE);
      if (below(3) === 0) await check();
    }
    await check();
    expect(world.logs.error).toEqual([]);
  },
  90_000,
);
