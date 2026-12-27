/**
 * Before the start: players sign up, check in, make and leave teams, while the council presses anything in the console and
 * undoes it, in a tournament whose team size is automatic. Whatever happens: no error, no team larger than the teams are,
 * nobody in a team who is not signed up, and the tournament is drawn with full teams of the size it says.
 */
import { DEFAULT_GAMEMODE_CONFIGS } from '../../src/bot';
import { settingsOf } from '../../src/tournament/service/render';
import { membersOf } from '../../src/tournament/service/teams';
import type { GamemodeConfig } from '../../src/types';
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, auditPosts, consoleOf, stateOf } from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import { createTournament, enrol, lastTournament, MINUTE, statusMessage, TICK_MS } from './tournament_helpers';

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
type Next = ReturnType<typeof random>;

async function wander(member: ScriptedPlayer, opened: InteractionResult, next: Next): Promise<string> {
  let panel = opened;
  const path: string[] = [];
  for (let step = 0; step < 7 && panel.message; step++) {
    const [menu] = panel.message.selects;
    const confirm = panel.message.buttons.find(({ label }) => label.startsWith('Confirm'));
    const enter = panel.message.buttons.find(({ label }) => label.startsWith('Enter'));
    if (menu && menu.options.length > 0) {
      const option = menu.options[next(menu.options.length)];
      path.push(option.value);
      panel = await member.select(panel.message, option.value);
    } else if (enter) {
      panel = await member.submit(await member.click(panel.message, enter.label), { value: String(1 + next(15)) });
    } else if (confirm) {
      const done = confirm.label.endsWith('…')
        ? await member.submit(await member.click(panel.message, confirm.label), { reason: 'because' })
        : await member.click(panel.message, confirm.label);
      return `${path.join(' > ')}: ${done.content.split('\n').slice(0, 2).join(' | ')}`;
    } else break;
  }
  return `${path.join(' > ')}: ${panel.content.split('\n')[0]}`;
}

async function teamMove(player: ScriptedPlayer, players: readonly ScriptedPlayer[], next: Next): Promise<string> {
  // A tournament of single players has no teams.
  if (!statusMessage(world).buttons.some(({ label }) => label === '👥 Team')) return 'nothing';
  const panel = await player.click(statusMessage(world), '👥 Team');
  const buttons = panel.message?.buttons.filter(({ disabled, label }) => !disabled && !/Refresh/.test(label)) ?? [];
  if (panel.message && next(2) === 0 && !buttons.some(({ label }) => label === 'Make a team')) {
    const mate = players[next(players.length)];
    return `invites ${mate.name}: ${(await player.selectUser(panel.message, mate)).content.split('\n')[0]}`;
  }
  if (!panel.message || buttons.length === 0) return 'nothing';
  const { label } = buttons[next(buttons.length)];
  const clicked = await player.click(panel.message, label);
  if (label !== 'Make a team') return `${label}: ${clicked.content.split('\n')[0]}`;
  return `${label}: ${(await player.submit(clicked, { name: `Team ${player.name}` })).content.split('\n')[0]}`;
}

/** The team sizes that were played: the evenings do come to an end. */
const drawnAs: number[] = [];
afterAll(() => {
  if (drawnAs.length === 0) throw new Error('No evening came to the draw');
});

const EVENINGS = Array.from({ length: Number(process.env.EVENINGS ?? 10) }, (_, index) => index + 1);
it.each(EVENINGS)(
  'evening %i',
  async (seed) => {
    const next = random(seed);
    const tournament = { enabled: true, teamSizeMode: 'auto' as const };
    world = await World.start({ gamemodes: [{ ...GCTF, id: 'duel', pingRole: 'duel-lfg', tournament }] });
    const players = world.players(...Array.from({ length: 10 + next(7) }, (_, index) => `p${index + 1}`));
    const council = [appoint(world, 'judge'), appoint(world, 'deputy'), world.admin()];
    await createTournament(world, { name: 'Test Cup' });
    await enrol(world, players);
    const story: string[] = [];
    const meta = () => lastTournament(world).meta;
    const waiting = (): boolean =>
      lastTournament(world).record.status === 'active' && ['registration', 'checkin'].includes(meta().phase);
    try {
      for (let step = 0; step < 45 && waiting(); step++) {
        const player = players[next(players.length)];
        const member = council[next(council.length)];
        const what = next(12);
        const act = async (): Promise<string> => {
          if (what < 3) return `${player.name} ${await teamMove(player, players, next)}`;
          if (what < 6) {
            const offered = statusMessage(world).buttons.filter(({ label }) => /Enrol|Check in|Withdraw/.test(label));
            const { label } = offered[next(offered.length)];
            const asked = await player.click(statusMessage(world), label);
            const sure = asked.message?.buttons[0];
            if (label === 'Withdraw' && sure) await player.click(asked.message!, sure.label);
            return `${player.name} ${label}`;
          }
          if (what < 8) {
            const posts = auditPosts(world).filter(({ buttons }) => buttons.some(({ label }) => label === 'Undo'));
            if (posts.length === 0) return 'nothing to undo';
            const post = posts[next(posts.length)];
            return `undo "${post.content.slice(0, 90)}" -> ${await wander(member, await member.click(post, 'Undo'), next)}`;
          }
          if (what < 11) {
            const buttons = consoleOf(world).buttons.filter(({ label }) => !/^Log$|Cancel the/.test(label));
            const sizes = buttons.filter(({ label }) => label === 'Team size');
            const { label } = next(3) === 0 && sizes.length > 0 ? sizes[0] : buttons[next(buttons.length)];
            return `${label} ${await wander(member, await member.click(consoleOf(world), label), next)}`;
          }
          if (next(4) === 0) await world.restartBot({ kill: next(2) === 0 });
          await world.advance((1 + next(3)) * MINUTE);
          return 'time passes';
        };
        story.push(await world.drive(act()));
        await world.advance(MESSAGE_UPDATE_MS);
        expect(world.logs.error).toEqual([]);
        if (!waiting()) break;
        const { teamSize } = settingsOf(lastTournament(world).record);
        for (const id of Object.keys(meta().premade?.teams ?? {})) {
          const members = membersOf(meta(), id);
          expect(members.length).toBeGreaterThan(0);
          expect(members.length).toBeLessThanOrEqual(teamSize);
          for (const { status } of members) expect(['enrolled', 'waitlisted']).toContain(status);
        }
      }
      // Everybody who still can checks in, and time passes until the teams are drawn, or the evening is called off.
      for (let wait = 0; wait < 40 && waiting(); wait++) {
        const untilCheckin = meta().startAt - meta().checkinMinutes * MINUTE - Date.now();
        await world.advance(untilCheckin > 0 ? untilCheckin + TICK_MS : MINUTE);
        if (!waiting()) break;
        for (const player of players) {
          const button = statusMessage(world).buttons.find(({ label }) => /Check in/.test(label));
          if (button && meta().phase === 'checkin') await player.click(statusMessage(world), button.label);
        }
      }
      await world.advance(MINUTE);
      expect(world.logs.error).toEqual([]);
      const { record } = lastTournament(world);
      if (record.status === 'cancelled') {
        // Only for the one reason there is: too few players are there.
        const here = Object.values(meta().enrolments).filter(
          ({ status, checkedInAt }) => status !== 'withdrawn' && checkedInAt,
        );
        expect(here.length).toBeLessThan(settingsOf(record).minTeams * settingsOf(record).teamSize);
        return;
      }
      expect(meta().phase).toBe('running');
      const { teamSize } = settingsOf(record);
      expect(stateOf(world).settings.base?.teamSize ?? 2).toBe(teamSize);
      const drawn = lastTournament(world).events.find(({ type }) => type === 'teamsFinalised');
      if (drawn?.type !== 'teamsFinalised') throw new Error('No teams');
      expect(drawn.teams.map(({ players: ids }) => ids.length)).toEqual(drawn.teams.map(() => teamSize));
      drawnAs.push(teamSize);
    } catch (error) {
      (error as Error).message += `\n\nThe evening:\n${story.join('\n')}`;
      throw error;
    }
  },
  90_000,
);
