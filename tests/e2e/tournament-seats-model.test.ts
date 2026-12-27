/** Seats against a model, random events, restarts, kills and failures in between. SEEDS=200 for more. */
import { PermissionFlagsBits } from 'discord.js';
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
import { cycle } from './weekly_helpers';
import { createRng } from '../../src/tournament/rng';

let world: World;
afterEach(() => world?.dispose());
const N = Number(process.env.SEEDS ?? 20);
it.each(Array.from({ length: N }, (_, i) => i + 1))(
  'seed %i',
  async (seed) => {
    const rng = createRng(seed);
    const below = (n: number) => Math.floor(rng() * n);
    world = await World.start();
    const players = world.players('ann', 'bob', 'cat', 'dan', 'eve', 'fay');
    const judge = appoint(world, 'judge');
    const admin = world.admin();
    const hand = new Map<string, 'granted' | 'removed'>();
    let ranking: string[] = [];
    let out = new Set<string>();
    let current = '';
    const left = new Set<string>();
    const story: string[] = [];
    const name = (id: string) => world.playerById(id).name;
    const holders = () =>
      ranking
        .filter((p) => !out.has(p))
        .slice(0, 3)
        .filter((p) => !left.has(p));
    let week = 0;
    const election = async () => {
      week++;
      const day = new Date(Date.UTC(2026, 0, 10 + 7 * week)).toISOString().slice(0, 10);
      await createTournament(world, { name: `Cup ${week}`, team_size: 1, rated: false, start: `${day} 19:30` });
      const here = players.filter((p) => !left.has(p.id));
      await enrol(world, here);
      const id = activeTournament(world).record.id;
      const n = below(5);
      const cands = [...here].sort(() => rng() - 0.5).slice(0, n);
      for (const c of cands) await c.sendClick(statusMessage(world), `t:${id}:es`);
      if (cands.length)
        for (const v of here) await v.sendSelect(statusMessage(world), `t:${id}:ev`, [cands[below(cands.length)].id]);
      await startNow(world);
      await checkIn(world, here);
      await passStart(world);
      await world.advance(MINUTE);
      const r = lastTournament(world).meta.election?.result?.ranking ?? [];
      if (r.length > 0) {
        ranking = r.map((x) => x.playerId);
        out = new Set();
        current = id;
        for (const [p, h] of hand) if (h === 'removed') hand.delete(p);
      }
      story.push(`election ${week}: ${r.map((x) => name(x.playerId))}`);
      await playToEnd(world);
    };
    const channel = () => councilChannel(world);
    const check = async () => {
      await world.advance(11 * MINUTE);
      for (const p of players) {
        if (left.has(p.id)) continue;
        const h = hand.get(p.id);
        const want = h === 'granted' ? true : h === 'removed' ? false : holders().includes(p.id);
        if (p.canSee(channel()) !== want)
          throw new Error(`${p.name}: wanted ${want}\n${story.join('\n')}\n${JSON.stringify(cycle(world)!.seats)}`);
      }
    };
    await election();
    await check();
    for (let step = 0; step < 14; step++) {
      const p: ScriptedPlayer = players[below(players.length)];
      const what = below(12);
      if (what <= 1 && !left.has(p.id)) {
        const had = channel().permissionOverwrites.cache.has(p.id);
        if (had) {
          story.push(`admin removes ${p.name}`);
          world.discord.removeOverwriteManually(channel(), p.user, { by: admin.user } as never);
          if (holders().includes(p.id)) hand.set(p.id, 'removed');
          else hand.delete(p.id);
        }
      } else if (what <= 3 && !left.has(p.id)) {
        story.push(`admin grants ${p.name}`);
        world.discord.setOverwriteManually(channel(), p.user, { allow: PermissionFlagsBits.ViewChannel }, {
          by: admin.user,
        } as never);
        hand.set(p.id, 'granted');
      } else if (what <= 6 && current) {
        const h = holders();
        if (h.length) {
          const t = h[below(h.length)];
          story.push(`council out ${name(t)}`);
          const done = await confirmMenu(world, judge, await openMenu(world, judge, 'Council seats', `seat:${t}`));
          if (!done.content.startsWith('✅')) throw new Error(done.content);
          out.add(t);
        }
      } else if (what <= 8 && current) {
        const acts = ((cycle(world) as any).seatActions ?? []).filter(
          (a: any) => a.type === 'out' && !a.undoneBy && a.tournamentId === current,
        );
        if (acts.length) {
          const a = acts[below(acts.length)];
          story.push(`undo ${a.id} ${name(a.playerId)}`);
          const panel = await judge.slash('tournament_undo', { in: channel(), options: { event: a.id } });
          const done = await confirmMenu(world, judge, panel);
          if (!done.content.startsWith('✅')) throw new Error(done.content);
          out.delete(a.playerId);
        }
      } else if (what === 9) {
        story.push('restart');
        await world.restartBot(below(2) ? { kill: true } : {});
      } else if (what === 10) {
        const stop = world.discord.refuse(
          ['permissionOverwrites.edit', 'permissionOverwrites.delete', 'auditLogs.fetch', 'members.fetch'][below(4)],
        );
        story.push('failures');
        await world.advance(below(3) * MINUTE);
        stop();
      } else if (week < 3) await election();
      await world.advance([0, 1000, 20_000, 90_000, 6 * MINUTE][below(5)]);
      if (below(3) === 0) {
        story.push('check');
        await check();
      }
    }
    await check();
  },
  60000,
);
