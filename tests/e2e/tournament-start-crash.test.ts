/**
 * The bot dies at every write to the store, from a minute before check-in opens to the first matches: once with the write
 * stored and once without. The tournament starts all the same, once, and nobody is told anything twice.
 */
import { DEFAULT_GAMEMODE_CONFIGS } from '../../src/bot';
import { GamemodeConfig } from '../../src/types';
import { ScriptedPlayer, World } from '../emulator';
import { appoint } from './council_helpers';
import {
  CHECKIN_AT,
  coreState,
  createTournament,
  dmTexts,
  enrol,
  FIRST_MATCHES_AT,
  lastTournament,
  liveMatches,
  MINUTE,
  START_AT,
  statusMessage,
  TICK_MS,
  weeklyChannel,
  councilChannel,
} from './tournament_helpers';
import { advanceTo } from './weekly_helpers';

const GCTF = DEFAULT_GAMEMODE_CONFIGS.find(({ id }) => id === 'gctf') as GamemodeConfig;
let world: World;
afterEach(() => world.dispose());

/** `at`: the number of the write at which the process dies; `applied`: whether that write still arrived. */
async function run(at: number, applied: boolean): Promise<{ writes: number; crashed: boolean }> {
  world = await World.start({
    gamemodes: [{ ...GCTF, id: 'duel', pingRole: 'duel-lfg', tournament: { enabled: true, teamSizeMode: 'auto' } }],
  });
  const players = world.players(...Array.from({ length: 12 }, (_, i) => `n${String(i + 1).padStart(2, '0')}`));
  await createTournament(world, { name: 'Test Cup' });
  await enrol(world, players);
  appoint(world, 'judge');
  await advanceTo(world, CHECKIN_AT - MINUTE);
  let writes = 0;
  let dead = false;
  let crashed = false;
  const arm = () => {
    const store = world.tournamentStore as any;
    for (const op of ['updateMeta', 'appendEvents', 'saveGamemode', 'update', 'saveGamemodeData', 'updateGamemode']) {
      if (typeof store[op] !== 'function') continue;
      const real = store[op].bind(store);
      store[op] = async (...args: unknown[]) => {
        if (dead) return new Promise(() => undefined);
        writes++;
        if (writes !== at) return real(...args);
        dead = true;
        if (applied) await real(...args);
        return new Promise(() => undefined);
      };
    }
  };
  arm();
  const step = async (ms: number) => {
    await world.advance(ms);
    if (dead && !crashed) {
      crashed = true;
      await world.killBot();
      dead = false;
      await world.boot();
      arm();
      await world.advance(1000);
    }
  };
  const until = async (time: number) => {
    while (Date.now() < time) await step(Math.min(10_000, time - Date.now()));
  };
  const click = async (p: ScriptedPlayer) => {
    const reply = p.click(statusMessage(world), 'Check in').catch(() => null);
    let done = false;
    void reply.then(() => (done = true));
    for (let i = 0; i < 5 && !done; i++) await step(500);
    // Nobody got an answer: they press again.
    if (lastTournament(world).meta.enrolments[p.id].checkedInAt == null)
      await p.click(statusMessage(world), 'Check in');
  };
  await until(CHECKIN_AT + TICK_MS + 2000);
  for (const p of players.slice(0, 4)) await click(p);
  await until(START_AT + MINUTE);
  for (const p of players.slice(4, 9)) await click(p);
  await until(FIRST_MATCHES_AT + 3 * MINUTE);

  const stored = lastTournament(world);
  const state = coreState(stored);
  expect(stored.meta.phase).toBe('running');
  expect(state.teams.map((t) => t.players.length)).toEqual([2, 2, 2, 2]);
  expect(state.standby).toHaveLength(1);
  expect(state.noShows.map((n: any) => n.playerId).sort()).toEqual(
    players
      .slice(9)
      .map((p) => p.id)
      .sort(),
  );
  expect(liveMatches(world)).toHaveLength(2);
  // "starts in" is said 60 and 30 minutes before, "is starting" at the start and 2 minutes after it.
  const twice = (texts: string[]) =>
    texts.filter(
      (t, i) =>
        !t.startsWith('🎮') &&
        texts.slice(0, i).filter((o) => o === t).length >=
          (/starts <t|is starting/.test(t) && t.startsWith('⏰') ? 2 : 1),
    );
  const posts = (channel: { history: { content: string; embed?: unknown }[] }) =>
    channel.history.filter((m) => m.content).map((m) => m.content);
  const found = {
    weekly: twice(posts(weeklyChannel(world))),
    council: twice(posts(councilChannel(world))),
    dms: players.flatMap((p) => twice(dmTexts(p).map((t) => t.replace(/<#\d+>/g, '#')))),
  };
  expect(found).toEqual({ weekly: [], council: [], dms: [] });
  return { writes, crashed };
}

/** As many as there are, and some more. */
const WRITES = 50;

it('without a crash', async () => {
  const { writes } = await run(-1, true);
  expect(writes).toBeGreaterThan(10);
  expect(writes).toBeLessThanOrEqual(WRITES);
});

// Two of five writes, stored and lost in turn. CRASHES=all does every one of them both ways (about a minute and a half).
const all = Array.from({ length: WRITES }, (_, index) => index + 1).flatMap(
  (at): Array<[number, string]> => [
    [at, 'stored'],
    [at, 'lost'],
  ],
);
const crashes = process.env.CRASHES === 'all' ? all : all.filter((_, index) => index % 5 === 0);
it.each(crashes)(
  'dies at write %i, which is %s',
  async (at, what) => {
    await run(at, what === 'stored');
  },
  90_000,
);
