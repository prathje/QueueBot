/**
 * Random decisions of the council before the start, moves of the start among them, all taken back in any order:
 * everything is as it was. More evenings: EVENINGS=200.
 */
import { DEFAULT_GAMEMODE_CONFIGS } from '../../src/bot';
import { settingsOf } from '../../src/tournament/service/render';
import { membersOf } from '../../src/tournament/service/teams';
import { GamemodeConfig } from '../../src/types';
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, confirmMenu, consoleOf } from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  checkIn,
  CHECKIN_AT,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  statusMessage,
  TICK_MS,
} from './tournament_helpers';
import { advanceTo } from './weekly_helpers';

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
const meta = () => lastTournament(world).meta;
const nameOf = (id: string) => world.playerById(id).name;
const open = (p: ScriptedPlayer): Promise<InteractionResult> => p.click(statusMessage(world), '👥 Team');
const teamUp = async (name: string, captain: ScriptedPlayer, ...mates: ScriptedPlayer[]) => {
  await captain.submit(await captain.click((await open(captain)).message!, 'Make a team'), { name });
  for (const mate of mates) {
    await captain.selectUser((await open(captain)).message!, mate);
    await mate.click((await open(mate)).message!, `Join ${name}`);
  }
};
function picture(withStart = true): unknown {
  const m = meta();
  const teams = Object.entries(m.premade?.teams ?? {})
    .map(([id, t]) => [
      t.name,
      nameOf(t.captain),
      membersOf(m, id)
        .map((e) => nameOf(e.playerId))
        .sort()
        .join(),
      Object.keys(t.invites).map(nameOf).sort().join(),
    ])
    .sort();
  return {
    size: settingsOf(lastTournament(world).record).teamSize,
    mode: m.size?.mode ?? 'fixed',
    ...(withStart ? { startAt: m.startAt, phase: m.phase, grace: m.graceMinutes } : {}),
    teams,
    players: Object.values(m.enrolments)
      .sort((a, b) => a.seq - b.seq)
      .map((e) => `${nameOf(e.playerId)} ${e.status} ${e.checkedInAt != null ? 'in' : ''}`),
  };
}
const EVENINGS = Array.from({ length: Number(process.env.EVENINGS ?? 20) }, (_, i) => i + 1);
it.each(EVENINGS)(
  'evening %i',
  async (seed) => {
    const next = random(seed);
    const size = 2 + next(2);
    world = await World.start({
      gamemodes: [
        {
          ...GCTF,
          id: 'duel',
          pingRole: 'duel-lfg',
          tournament: { enabled: true, settings: next(2) ? { base: { maxTeams: 4 } } : {} },
        },
      ],
    });
    const players = world.players(...Array.from({ length: 8 + next(7) }, (_, i) => `p${i + 1}`));
    const judge = appoint(world, 'judge');
    await createTournament(world, { name: 'Test Cup', team_size: size });
    await enrol(world, players);
    await teamUp('Ants', players[0], ...players.slice(1, size));
    await teamUp('Bees', players[3], ...(next(2) ? [players[4]] : []));
    await teamUp('Cats', players[6]);
    await players[6].selectUser((await open(players[6])).message!, players[7]);
    if (next(2)) {
      await advanceTo(world, CHECKIN_AT + TICK_MS);
      await checkIn(
        world,
        players.filter(() => next(3) > 0),
      );
    }
    await world.advance(MESSAGE_UPDATE_MS);
    const before = picture();
    const story: string[] = [];
    const decide = async (button: string, ...picks: string[]) => {
      let panel = await judge.click(consoleOf(world), button);
      for (const pick of picks) {
        if (!panel.message) break;
        if (pick.startsWith('=')) {
          const enter = panel.message.buttons.find(({ label }) => label.startsWith('Enter'));
          if (!enter) break;
          panel = await judge.submit(await judge.click(panel.message, enter.label), { value: pick.slice(1) });
        } else {
          const option = panel.message.selects[0]?.options.find(({ value }) => value === pick);
          if (!option) break;
          panel = await judge.select(panel.message, pick);
        }
      }
      if (!panel.message?.buttons.some(({ label }) => label.startsWith('Confirm')))
        return void story.push(`${button} ${picks}: -`);
      const done = await confirmMenu(
        world,
        judge,
        panel,
        panel.message.buttons.some(({ label }) => label === 'Confirm') ? undefined : { reason: 'x' },
      );
      story.push(`${button} ${picks}: ${done.content.split('\n')[0]}`);
    };
    const undo = async (id: string) => {
      const panel = await judge.slash('tournament_undo', { in: councilChannel(world), options: { event: id } });
      if (!panel.message?.buttons.some(({ label }) => label.startsWith('Confirm')))
        return void story.push(`undo ${id}: - ${panel.text}`);
      const done = await confirmMenu(world, judge, panel);
      story.push(`undo ${id}: ${done.content.split('\n').slice(0, 3).join(' | ')}`);
    };
    try {
      for (let step = 0; step < 7 + next(6); step++) {
        const p = players[next(players.length)];
        const what = next(12);
        if (what < 4) await decide('Team size', ['1', '2', '3', '2', '3', 'auto'][next(6)]);
        else if (what < 5) await decide('Players & teams', p.id, 'banned');
        else if (what < 6) await decide('Players & teams', `team:p${1 + next(3)}`);
        else if (what < 7) await decide('Players & teams', p.id, next(2) ? 'in' : 'out');
        else if (what < 8) await decide('Settings', 'grace', `=${next(16)}`);
        else if (what < 10) await decide('Move the start', `=${['+1440', '+60', '+10', '-10'][next(4)]}`);
        else {
          const actions = meta().council?.actions?.filter((a) => !a.undoneBy) ?? [];
          if (actions.length > 0) await undo(actions[next(actions.length)].id);
        }
        expect(world.logs.error).toEqual([]);
      }
      story.push('--- everything back');
      for (let i = 0; i < 40; i++) {
        const standing = meta().council?.actions?.filter((a) => a.type !== 'undo' && !a.undoneBy) ?? [];
        if (standing.length === 0) break;
        await undo(standing[next(standing.length)].id);
      }
      expect(meta().council?.actions?.filter((a) => a.type !== 'undo' && !a.undoneBy) ?? []).toEqual([]);
      expect(picture()).toEqual(before);
      expect(world.logs.error).toEqual([]);
    } catch (error) {
      (error as Error).message += `\n\nThe evening:\n${story.join('\n')}`;
      throw error;
    }
  },
  90_000,
);
