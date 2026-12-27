/**
 * Random clicks in the three queues of gCTF at once, with a database and a Discord of random slowness: nobody is ever in
 * two matches, nobody is stuck at the end, and no queue holds enough players without a match. More nights: EVENINGS=200.
 */
import { DEFAULT_GAMEMODE_CONFIGS } from '../../src/bot';
import { GamemodeConfig } from '../../src/types';
import { ScriptedPlayer, World } from '../emulator';

const GCTF = DEFAULT_GAMEMODE_CONFIGS.find(({ id }) => id === 'gctf') as GamemodeConfig;
let world: World;
afterEach(() => world.dispose());
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}
function jitter(next: (n: number) => number, most: number): () => void {
  const off: Array<() => void> = [];
  for (const target of [world.db as any, world.discord as any]) {
    const key = target === (world.discord as any) ? 'rest' : 'run';
    const real = target[key];
    target[key] = async (...args: unknown[]) => {
      if (next(3) === 0) await new Promise((r) => setTimeout(r, next(most)));
      return real.apply(target, args);
    };
    off.push(() => delete target[key]);
  }
  return () => off.forEach((f) => f());
}
it.each(Array.from({ length: Number(process.env.EVENINGS ?? 15) }, (_, i) => i + 1))(
  'night %i',
  async (seed) => {
    const next = random(seed);
    world = await World.start({ gamemodes: [{ ...GCTF, tournament: undefined }] });
    const players = world.players(...Array.from({ length: 18 }, (_, i) => `p${i + 1}`));
    const queues = world.textChannels(/^gctf-[123]v[123]$/);
    expect(queues).toHaveLength(3);
    const calm = jitter(next, 1500);
    const live = () => world.matches().filter((m) => !['completed', 'cancelled', 'closed'].includes(m.state));
    const check = (when: string) => {
      const seen = new Map<string, string>();
      for (const m of live())
        for (const p of m.players) {
          if (seen.has(p) && seen.get(p) !== m.matchId)
            throw new Error(`${when}: ${world.playerById(p).name} is in two matches`);
          seen.set(p, m.matchId);
        }
    };
    const pending = new Set<Promise<unknown>>();
    for (let step = 0; step < 60; step++) {
      const acts = 1 + next(6);
      for (let i = 0; i < acts; i++) {
        const p: ScriptedPlayer = players[next(players.length)];
        const mine = live().find((m) => m.players.includes(p.id) && m.discordChannelId);
        const channel = mine && (world.channels().find((c) => c.id === mine.discordChannelId) as any);
        const labels = channel
          ? ['Ready Up!', 'Ready Up!', 'Red Wins', 'Red Wins', 'Cancel Match']
          : ['Join Queue', 'Join Queue', 'Join Queue', 'Leave Queue'];
        const label = labels[next(labels.length)];
        const where = channel ?? queues[next(3)];
        const act = p.clickIn(where, label).catch(() => null);
        pending.add(act);
        void act.finally(() => pending.delete(act));
      }
      await world.advance(next(4) === 0 ? 30_000 : next(2500));
      check(`step ${step}`);
    }
    calm();
    await world.drive(Promise.all([...pending]));
    // Everything that runs comes to an end: nobody readies up or votes any more, admins call it off.
    for (let i = 0; i < 5; i++) {
      for (const m of live())
        await world
          .admin()
          .slash('match_cancel', { in: queues[0], options: { match: m.matchId.slice(0, 8) } })
          .catch(() => null);
      await world.advance(4 * 60_000);
    }
    await world.advance(3 * 60 * 60_000);
    for (const m of live()) throw new Error(`still ${m.state}`);
    // Nobody is stuck, and no queue holds enough players without a match.
    for (const p of players) {
      const doc = world.playerDoc(p);
      expect([p.name, doc?.currentMatch ?? null]).toEqual([p.name, null]);
    }
    for (const [index, q] of queues.entries()) {
      const size = [2, 4, 6][index];
      const id = `gctf_${index + 1}v${index + 1}`;
      const inside = players.filter((p) => world.playerDoc(p)?.currentQueues?.includes(id)).length;
      expect(`${q.name}: ${inside < size}`).toBe(`${q.name}: true`);
    }
    expect(world.logs.error.filter((e) => !/Unknown Channel/.test(e))).toEqual([]);
  },
  120_000,
);
